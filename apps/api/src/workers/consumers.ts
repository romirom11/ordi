/**
 * Event consumers (PRD §3.3 subscribers): notifications, SSE, git status
 * automations, outbound webhooks, Slack, agent runs, agent automations, suggestions. All idempotent – dedup is handled by the relay via
 * processed_events, and each handler is safe to re-run.
 */
import { getDb, schema, eq, and, desc, isNull, inArray } from '@ordi/db';
import { ulid } from 'ulid';
import { AUTOMATION_CHANGES, contentItemPath, docToText, quotePath, INTERNAL_EVENT_TYPES, type DomainEvent, type NotificationType } from '@ordi/shared';
import { broadcaster } from '../core/events';
import { eventAudience } from '../core/event-audience';
import { enqueueEmail, type QueuedEmailInput } from './email-delivery';
import { appLink, asLocale, loadBranding, renderEmail, tr, type Branding, type EmailLocale } from '../lib/email-templates';
import { hmacSha256, decrypt } from '../lib/crypto';
import { postSlackMessage } from '../domains/integrations/oauth';
import { writeActivity } from '../core/activity';
import { logger } from '../lib/logger';
import { env } from '../env';
import { salesWork, summarizeSalesWork } from '../domains/crm/work';
import { queueRun, activeRunForTask, isFollowUp, passToFollowUp } from '../domains/agents/runs';
import { agentProfilesAmong } from '../domains/agents/profiles';
import { userCanOpenPage, userCanOpenProject } from '../core/access';
import { considerWaitingBuilds, noteFailedBuild } from '../domains/reviews/builds';
import { considerFollowUp, considerWaiting } from '../domains/reviews/follow-ups';
import { considerPullRequest } from '../domains/reviews/service';
import { startFromEvent } from '../domains/automations/service';
import { userCanSeeContentItem } from '../domains/content/access';
import { itemLabel } from '../domains/content/items';
import { contentDigestFor } from '../domains/content/digest';
import { lateReminderFor, publishFailureFor, publishReminderFor } from '../domains/content/publishing';
import { compareReceived } from '../domains/scope/comparison';
import { noticeEvent } from '../domains/suggestions/engine';

export interface Consumer {
  name: string;
  handle: (ev: DomainEvent) => Promise<void>;
}

interface NotifyOptions {
  /**
   * Whoever caused the event. They already know what they did, so they are
   * dropped from the audience – assigning a task to yourself or moving your
   * own task used to notify you about your own click.
   */
  actorId?: string | null;
  /**
   * The project the news is about. Recipients who cannot open it now – moved
   * out, removed, a private project – are skipped: a task title and status
   * must not reach someone the project is closed to.
   */
  projectId?: string | null;
  /**
   * The knowledge-base page the news is about. Recipients who cannot open it
   * now – outside its space, or kept out of a draft or a private page – are
   * skipped: being @-mentioned on a page does not open it, and the email and
   * the bell row carry its title.
   */
  pageId?: string | null;
  /**
   * The publication the news is about. Recipients who cannot see it now are
   * skipped: a guest of its project sees publications only from review on,
   * so a mention or a return on a draft must not reach them.
   */
  contentItemId?: string | null;
  /**
   * The owner of the person's own agent that caused the event. Its routine
   * work (comments, status moves) is theirs already and would bury them;
   * only a question put to them – an @-mention – reaches them.
   */
  quietFor?: string | null;
}

/**
 * Types that reach a personal agent's owner even though the agent caused
 * them: a question put to them – an @-mention on a task or a knowledge-base
 * page, or a task left waiting on them (ask_for_input).
 */
const REACHES_OWNER = new Set(['comment.mentioned', 'page.mentioned', 'task.input_requested', 'content.mentioned']);

async function notify(
  eventId: string,
  userIds: (string | null | undefined)[],
  type: NotificationType,
  entityRef: string | null,
  payload: Record<string, unknown>,
  options: NotifyOptions = {},
): Promise<void> {
  const unique = [...new Set(userIds)].filter((id): id is string => Boolean(id) && id !== options.actorId
    && !(options.quietFor && id === options.quietFor && !REACHES_OWNER.has(type)));
  if (!unique.length) return;
  const { db } = getDb();
  let branding: Branding | null = null;

  for (const userId of unique) {
    const [user] = await db.select().from(schema.users).where(eq(schema.users.id, userId));
    // A deactivated account has no one reading it, and an agent has no bell:
    // both only added rows nobody would ever open.
    if (!user || !user.isActive || user.actorType !== 'user') continue;
    if (options.projectId && !(await userCanOpenProject(userId, options.projectId))) continue;
    if (options.pageId && !(await userCanOpenPage(userId, options.pageId))) continue;
    if (options.contentItemId && !(await userCanSeeContentItem(userId, options.contentItemId))) continue;
    const prefs = (user?.emailNotificationPrefs as Record<string, boolean>) ?? {};
    const dedupeKey = `${eventId}:notifications:${userId}:${type}`;
    let email: QueuedEmailInput | null = null;

    if (prefs[type] !== false && prefs.__all !== false) {
      branding ??= await loadBranding();
      const locale = asLocale(user.locale);
      const vars = {
        ref: (payload.ref as string) ?? entityRef ?? '',
        title: (payload.title as string) ?? '',
        status: (payload.statusName as string) ?? '',
        actor: (payload.actorName as string) ?? clientActor(locale, payload.clientLink as { name: string | null } | undefined) ?? tr(locale, 'notify.someone'),
        decision: (payload.decision as string) ?? '',
        total: Number(payload.total ?? 0),
        overdue: Number(payload.overdue ?? 0),
        dueToday: Number(payload.dueToday ?? 0),
        upcoming: Number(payload.upcoming ?? 0),
        waitingReply: Number(payload.waitingReply ?? 0),
        notApproved: Number(payload.notApproved ?? 0),
        date: (payload.date as string) ?? '',
        count: Number(payload.count ?? 0),
        nurtureDue: Number(payload.nurtureDue ?? 0),
        noNextAction: Number(payload.noNextAction ?? 0),
        outcome: (payload.outcome as string) ?? '',
        summary: (payload.summary as string) ?? '',
        question: String(payload.question ?? '').slice(0, 500),
        label: (payload.label as string) ?? '',
        expiresAt: (payload.expiresAt as string) ?? '',
        workspace: branding.workspaceName,
      };
      // The same news, and the same setting, as of any quote; only the words differ.
      const known = payload.kind === 'change_order' ? type.replace(/^quote\./, 'change.')
        : type === 'content.publish_due' && payload.late ? (payload.count ? 'content.publish_late_many' : 'content.publish_late')
          : templateFor(type, payload);
      const link = notificationLink(type, payload);
      const { html, text } = renderEmail({
        locale,
        branding,
        heading: tr(locale, `notify.${known}.heading`, vars),
        paragraphs: [tr(locale, `notify.${known}.body`, vars)],
        cta: link ? { label: tr(locale, 'notify.cta'), url: link } : undefined,
      });
      email = {
        idempotencyKey: `${eventId}:email:${userId}:${type}`,
        to: user.email,
        subject: tr(locale, `notify.${known}.subject`, vars),
        body: text,
        html,
      };
    }

    const [inserted] = await db.transaction(async (tx) => {
      const rows = await tx.insert(schema.notifications).values({
        id: ulid(), userId, type, dedupeKey, entityRef, payload,
      }).onConflictDoNothing({ target: schema.notifications.dedupeKey })
        .returning({ id: schema.notifications.id });
      if (email) await enqueueEmail(email, tx);
      return rows;
    });

    /**
     * Tell that one person about the row that now exists, rather than letting
     * every client guess from the business event whether it was addressed to
     * them. A task event streams to the whole project, so the guess turned one
     * person's assignment into a notification for everyone; and the guess ran
     * before this consumer had written anything, so the bell refreshed too
     * early and looked empty. A replay that deduped inserts nothing and stays
     * silent.
     */
    if (inserted) {
      broadcaster.broadcast({
        event: 'notification.created',
        data: { id: inserted.id, type, entityRef, payload },
        userScope: [userId],
      });
    }
  }
}

/** A client who answered through a link, by the name they typed: it proves the link, not the person. */
function clientActor(locale: EmailLocale, client: { name: string | null } | undefined): string | undefined {
  if (!client) return undefined;
  return client.name ? tr(locale, 'notify.clientNamed', { name: client.name }) : tr(locale, 'notify.client');
}

/**
 * Notification types with copy of their own. A type that is not here falls
 * back to `generic`, which says "there is an update" and nothing more.
 */
const NOTIFY_KEYS = new Set([
  'task.assigned', 'comment.mentioned', 'comment.created', 'task.status_changed', 'task.input_requested',
  'invoice.paid', 'payment.recorded', 'quote.accepted', 'quote.declined',
  'leave.requested', 'leave.decided',
  'sales.work_digest', 'agent.run_finished', 'agent.needs_input', 'content.returned', 'content.digest', 'content.publish_due', 'content.publish_failed',
]);

/**
 * Types that borrow another type's copy. The stored type is what happened – it
 * is what the bell labels the row and what the deep link is built from – while
 * the email reads the same as its next of kin.
 */
const NOTIFY_TEMPLATE_ALIASES: Record<string, string> = {
  'page.mentioned': 'comment.mentioned',
  'content.mentioned': 'comment.mentioned',
  'git.pr_merged': 'task.status_changed',
};

function templateFor(type: string, payload: Record<string, unknown>): string {
  if (type === 'automation.changed') return `${type}.${AUTOMATION_CHANGES.find((c) => c === payload.change) ?? 'changed'}`;
  const alias = NOTIFY_TEMPLATE_ALIASES[type];
  if (alias) return alias;
  return NOTIFY_KEYS.has(type) ? type : 'generic';
}

/**
 * In-app path a notification opens. Mirrored by notifLink() in
 * apps/web/src/lib/notifications.ts: the email button and the bell row must
 * land the reader in the same place.
 */
export function notificationPath(type: string, payload: Record<string, unknown>): string | null {
  const projectId = payload.projectId as string | undefined;
  const taskId = (payload.taskId as string | undefined) ?? (payload.id as string | undefined);
  const pageId = payload.pageId as string | undefined;
  const spaceId = payload.spaceId as string | undefined;
  // A KB mention lands on the page, not on an unrelated task list.
  if (pageId && spaceId) return `/kb/${spaceId}/${pageId}`;
  // The digest opens tomorrow's day in the plan's list.
  if (type === 'content.digest') return payload.date ? `/content?mode=list&date=${payload.date as string}` : '/content?mode=list';
  // Time to publish: the queue, at that publication. One that failed opens on its card, as the rest do.
  if (type === 'content.publish_due') return payload.itemId ? `/content/publish?item=${payload.itemId as string}` : '/content/publish';
  if (type.startsWith('content.')) return payload.itemId ? contentItemPath(payload.itemId as string) : '/content';
  if (type.startsWith('task.') || type.startsWith('comment.') || type.startsWith('git.')
    || type === 'agent.run_finished' || type === 'agent.needs_input') {
    return projectId && taskId ? `/projects/${projectId}/tasks/${taskId}` : '/my-tasks';
  }
  if (type === 'invoice.paid' || type === 'payment.recorded') {
    return payload.invoiceId ? `/finance/invoices/${payload.invoiceId as string}` : '/finance';
  }
  if (type.startsWith('quote.')) return payload.quoteId ? quotePath(payload.quoteId as string) : '/finance';
  if (type.startsWith('leave.')) return '/people';
  if (type === 'sales.work_digest') return '/crm/work';
  if (type.startsWith('agent.credential_')) return '/settings/agents';
  if (type === 'messenger.linked') return '/profile';
  if (type === 'automation.changed') return payload.automationId ? `/automations?automation=${payload.automationId as string}` : '/automations';
  return null;
}

function notificationLink(type: string, payload: Record<string, unknown>): string | null {
  const path = notificationPath(type, payload);
  return path ? appLink(path) : null;
}

async function liveSalesDigest(userId: string, localDate: string): Promise<Record<string, unknown> | null> {
  const { db } = getDb();
  const [user] = await db.select().from(schema.users).where(eq(schema.users.id, userId));
  if (!user?.isActive) return null;
  const permissions = await db.select({ permission: schema.rolePermissions.permission })
    .from(schema.rolePermissions)
    .where(eq(schema.rolePermissions.roleId, user.roleId));
  const permissionSet = new Set(permissions.map((row) => row.permission));
  if (!permissionSet.has('crm.read')) return null;

  const work = await salesWork({
    userId,
    timezone: user.timezone,
    access: { permissions: permissionSet },
  }, { scope: 'mine', limit: 1 });
  const summary = summarizeSalesWork(work);
  return summary.total ? { userId, localDate, ...summary } : null;
}

/** Who looks after the client a document belongs to. */
async function companyOwnerId(companyId: string): Promise<string | null> {
  const { db } = getDb();
  const [company] = await db.select({ ownerId: schema.companies.ownerId })
    .from(schema.companies).where(eq(schema.companies.id, companyId));
  return company?.ownerId ?? null;
}

/**
 * The people a task's updates concern: whoever raised it, whoever is assigned
 * to it and – for events on the comment thread – whoever has already answered
 * on it. Read from current state rather than from the event, because the
 * things that move a task furthest (a webhook, an automation, an agent) know
 * the task and not its people.
 */
async function taskAudience(taskId: string, opts: { commenters?: boolean } = {}): Promise<string[]> {
  const { db } = getDb();
  const [task] = await db.select({ reporterId: schema.tasks.reporterId })
    .from(schema.tasks).where(eq(schema.tasks.id, taskId));
  const assignees = await db.select({ userId: schema.taskAssignees.userId })
    .from(schema.taskAssignees).where(eq(schema.taskAssignees.taskId, taskId));
  const audience = [task?.reporterId, ...assignees.map((a) => a.userId)];
  if (opts.commenters) {
    const commenters = await db.selectDistinct({ authorId: schema.comments.authorId })
      .from(schema.comments)
      .where(and(eq(schema.comments.taskId, taskId), isNull(schema.comments.deletedAt)));
    audience.push(...commenters.map((c) => c.authorId));
  }
  return audience.filter((id): id is string => Boolean(id));
}

/**
 * Fill the template vars an event's payload does not carry. Task events emit
 * lean payloads (ref/ids only), but the email says “{ref} «{title}» → {status}”
 * – without this the reader gets empty quotes and a subject that trails off.
 * Current DB state is the right answer here: the notification describes the
 * task as it stands when the worker runs.
 */
async function enrichNotifyPayload(ev: DomainEvent): Promise<Record<string, unknown>> {
  const { db } = getDb();
  const p = { ...(ev.payload as Record<string, unknown>) };
  const taskId = (p.taskId as string | undefined)
    ?? (ev.aggregateType === 'task' ? ev.aggregateId : undefined);
  if (taskId && ev.aggregateType === 'agent_run') {
    const [task] = await db.select({ number: schema.tasks.number, createdBy: schema.tasks.createdBy, reporterId: schema.tasks.reporterId, projectId: schema.tasks.projectId })
      .from(schema.tasks).where(eq(schema.tasks.id, taskId));
    if (task) {
      const [project] = await db.select({ key: schema.projects.key }).from(schema.projects).where(eq(schema.projects.id, task.projectId));
      if (!p.ref && project) p.ref = `${project.key}-${task.number}`;
      if (!p.createdBy) p.createdBy = task.createdBy;
      if (!('reporterId' in p)) p.reporterId = task.reporterId;
    }
    if (ev.actorId) {
      const [agent] = await db.select({ name: schema.users.name }).from(schema.users).where(eq(schema.users.id, ev.actorId));
      if (agent?.name) p.actorName = agent.name;
    }
  }
  if (taskId && (!p.title || !p.statusName)) {
    const [task] = await db.select({ title: schema.tasks.title, statusId: schema.tasks.statusId })
      .from(schema.tasks).where(eq(schema.tasks.id, taskId));
    if (task) {
      if (!p.title) p.title = task.title;
      if (!p.statusName && task.statusId) {
        const [st] = await db.select({ name: schema.taskStatuses.name })
          .from(schema.taskStatuses).where(eq(schema.taskStatuses.id, task.statusId));
        if (st?.name) p.statusName = st.name;
      }
    }
  }
  // A KB mention reuses the comment.mentioned template – give it the page title.
  if (!p.title && p.pageId) {
    const [page] = await db.select({ title: schema.kbPages.title })
      .from(schema.kbPages).where(eq(schema.kbPages.id, p.pageId as string));
    if (page?.title) p.title = page.title;
  }
  /**
   * Finance events name the document, never the people: without this an
   * invoice or quote notification had no recipient at all, and its email said
   * “Invoice  was paid” with a link to the finance index rather than the
   * document. Whoever raised it and whoever owns the client both want to know.
   */
  if (ev.type === 'invoice.paid' || ev.type === 'payment.recorded') {
    const invoiceId = (p.invoiceId as string | undefined)
      ?? (ev.aggregateType === 'invoice' ? ev.aggregateId : undefined);
    if (invoiceId) {
      p.invoiceId = invoiceId;
      const [inv] = await db.select({ number: schema.invoices.number, createdBy: schema.invoices.createdBy, companyId: schema.invoices.companyId })
        .from(schema.invoices).where(eq(schema.invoices.id, invoiceId));
      if (inv) {
        if (!p.ref) p.ref = inv.number;
        if (!p.createdBy) p.createdBy = inv.createdBy;
        if (!p.ownerId) p.ownerId = await companyOwnerId(inv.companyId);
      }
    }
  }
  if (ev.type === 'quote.accepted' || ev.type === 'quote.declined') {
    p.quoteId = ev.aggregateId;
    const [quote] = await db.select({ kind: schema.quotes.kind, number: schema.quotes.number, createdBy: schema.quotes.createdBy, companyId: schema.quotes.companyId })
      .from(schema.quotes).where(eq(schema.quotes.id, ev.aggregateId));
    if (quote) {
      if (quote.kind === 'change_order') p.kind = quote.kind;
      if (!p.ref) p.ref = quote.number;
      if (!p.createdBy) p.createdBy = quote.createdBy;
      if (!p.ownerId) p.ownerId = await companyOwnerId(quote.companyId);
    }
  }
  // A publication's news names its brand and topic, read now.
  if (ev.aggregateType === 'content_item') {
    const label = await itemLabel(ev.aggregateId);
    if (label) {
      if (!p.ref) p.ref = label.ref;
      if (!p.title) p.title = label.title;
    }
    // The start of what to correct, for the bell. Read here: the event itself carries no text.
    if (ev.type === 'content.returned' && p.commentId) {
      const [comment] = await db.select({ body: schema.contentItemComments.body })
        .from(schema.contentItemComments).where(eq(schema.contentItemComments.id, p.commentId as string));
      // By characters: half an emoji is no valid JSON for the database.
      if (comment) p.comment = [...docToText(comment.body).replace(/\s+/g, ' ').trim()].slice(0, 160).join('');
    }
  }
  // People and agents alike: "someone commented" says nothing about who.
  if (!p.actorName && ev.actorId && (ev.actorType === 'user' || ev.actorType === 'agent')) {
    const [actor] = await db.select({ name: schema.users.name })
      .from(schema.users).where(eq(schema.users.id, ev.actorId));
    if (actor?.name) p.actorName = actor.name;
  }
  return p;
}

/**
 * The person who set the task: its reporter. Events written before tasks had
 * one carry only createdBy, which is what the reporter was backfilled from.
 */
const reporterOf = (p: { reporterId?: string | null; createdBy?: string | null }): string | null | undefined =>
  ('reporterId' in p ? p.reporterId : p.createdBy);

const notifications: Consumer = {
  name: 'notifications',
  async handle(ev) {
    const p = (await enrichNotifyPayload(ev)) as any;
    // Nobody hears about their own action, and nobody about a project closed
    // to them; every case below passes this on.
    // Only news about a project's work is gated by the project: an invoice or a
    // leave request may name a project its finance or HR audience cannot open.
    const aboutProjectWork = /^(task|comment|agent|git|content)\./.test(ev.type);
    let quietFor: string | null = null;
    if (ev.actorType === 'agent' && ev.actorId) {
      const [ext] = await getDb().db.select({ kind: schema.externalAgents.kind, ownerUserId: schema.externalAgents.ownerUserId })
        .from(schema.externalAgents).where(eq(schema.externalAgents.userId, ev.actorId));
      if (ext?.kind === 'personal') quietFor = ext.ownerUserId;
    }
    const self = { actorId: ev.actorId, projectId: aboutProjectWork ? (p.projectId as string | undefined) ?? null : null, quietFor };
    switch (ev.type) {
      case 'task.assigned':
        await notify(ev.id, p.assigneeIds ?? [], 'task.assigned', p.ref ?? null, p, self);
        break;
      case 'comment.mentioned':
        await notify(ev.id, p.mentions ?? [], 'comment.mentioned', p.ref ?? null, p, self);
        break;
      // The one person a question waits on. The asker hears nothing back:
      // an agent reads the answers with list_answered.
      case 'task.input_requested': {
        // Read at delivery: a question answered, withdrawn or carried off by a
        // move before the worker got here is not news, and a moved task is
        // gated by the project it is in now, not the one it was asked in.
        // Not a question somebody opened: an agent's pull request waits on a
        // person's decision, and the agent may not comment (reviews/follow-ups.ts).
        if (p.pullRequestId) {
          await notify(ev.id, p.addresseeIds ?? [], 'task.input_requested', p.ref ?? null, p, self);
          break;
        }
        if (!p.questionId) break;
        const [q] = await getDb().db.select({ status: schema.taskQuestions.status, taskId: schema.taskQuestions.taskId, projectId: schema.tasks.projectId })
          .from(schema.taskQuestions)
          .innerJoin(schema.tasks, and(eq(schema.tasks.id, schema.taskQuestions.taskId), isNull(schema.tasks.deletedAt)))
          .where(eq(schema.taskQuestions.id, p.questionId));
        if (!q || q.status !== 'open') break;
        await notify(ev.id, [p.addresseeId], 'task.input_requested', p.ref ?? null, { ...p, taskId: q.taskId, projectId: q.projectId }, { ...self, projectId: q.projectId });
        break;
      }
      case 'comment.created': {
        if (!p.taskId) break;
        // An ordi agent's comments are announced by its run events instead
        // (agent.needs_input, agent.run_finished): one run must not fill the
        // bell twice with the same news. An external agent has no runs, so
        // its comments are the only news there is and go out like a person's.
        if (ev.actorType === 'agent' && ev.actorId && (await agentProfilesAmong([ev.actorId])).size) break;
        // Everyone with a stake in the thread, not only the @-mentioned: the
        // author of a task heard nothing when someone answered on it, which is
        // the whole point of having raised it. The mentioned people are served
        // by comment.mentioned and would otherwise get the comment twice.
        const mentioned = new Set<string>(p.mentions ?? []);
        const audience = (await taskAudience(p.taskId, { commenters: true }))
          .filter((userId) => !mentioned.has(userId));
        await notify(ev.id, audience, 'comment.created', p.ref ?? null, p, self);
        break;
      }
      case 'task.status_changed':
        await notify(ev.id, [...(p.assigneeIds ?? []), reporterOf(p)], 'task.status_changed', p.ref ?? null, p, self);
        break;
      case 'page.mentioned':
        // Read at delivery, not when the mention was written: the page may
        // have been made private, or the person moved out of its space, since.
        // No page id, nobody to check against – and so nobody told.
        if (!p.pageId) break;
        await notify(ev.id, p.mentions ?? [], 'page.mentioned', p.ref ?? null, p, { ...self, pageId: p.pageId });
        break;
      case 'payment.recorded':
        await notify(ev.id, [p.createdBy, p.ownerId], 'payment.recorded', p.ref ?? null, p, self);
        break;
      case 'invoice.paid':
        await notify(ev.id, [p.createdBy, p.ownerId], 'invoice.paid', p.ref ?? null, p, self);
        break;
      case 'quote.accepted':
        await notify(ev.id, [p.ownerId, p.createdBy], 'quote.accepted', p.ref ?? null, p, self);
        break;
      // A declined quote is news too: the acceptance was notified and the
      // refusal went nowhere, so a quote could go quiet without anyone knowing.
      case 'quote.declined':
        await notify(ev.id, [p.ownerId, p.createdBy], 'quote.declined', p.ref ?? null, p, self);
        break;
      case 'leave.requested':
        await notify(ev.id, [p.approverId], 'leave.requested', ev.aggregateId, p, self);
        break;
      case 'leave.decided':
        await notify(ev.id, [p.employeeUserId], 'leave.decided', ev.aggregateId, p, self);
        break;
      case 'git.pr_merged':
        // The webhook knows the task, not its people – ask the task itself.
        await notify(ev.id, await taskAudience(p.taskId ?? ev.aggregateId), 'git.pr_merged', p.ref ?? null, p, self);
        break;
      case 'agent.run_finished': {
        // The person who assigned or commented hears how the run ended;
        // the task's reporter, if someone else, gets it too.
        if (p.status === 'succeeded' || p.status === 'failed') {
          await notify(ev.id, [p.requestedBy, reporterOf(p)], 'agent.run_finished', p.ref ?? null, { ...p, outcome: p.status }, self);
        }
        break;
      }
      // A client or an agent changed what ordi does by itself in this person's name, or in the team's. Their own token
      // and their own agent are no exception: nobody but them can tell whether they meant it.
      case 'automation.changed': {
        const [automation] = await getDb().db.select({ name: schema.agentAutomations.name, ownerId: schema.agentAutomations.ownerId })
          .from(schema.agentAutomations).where(eq(schema.agentAutomations.id, ev.aggregateId));
        if (automation) {
          await notify(ev.id, [automation.ownerId], 'automation.changed', automation.name,
            { automationId: ev.aggregateId, change: p.change, via: p.via, actorName: p.via, title: automation.name });
        }
        break;
      }
      case 'agent.needs_input':
        await notify(ev.id, [p.requestedBy, reporterOf(p)], 'agent.needs_input', p.ref ?? null, p, self);
        break;
      // Whoever wrote and whoever owns a returned publication: it is theirs to fix.
      case 'content.returned':
        await notify(ev.id, [p.assigneeId, p.createdBy, p.linkBy], 'content.returned', p.ref ?? null, p, { ...self, contentItemId: ev.aggregateId });
        break;
      case 'content.mentioned':
        await notify(ev.id, p.mentions ?? [], 'content.mentioned', p.ref ?? null, p, { ...self, contentItemId: ev.aggregateId });
        break;
      case 'sales.work_digest_due': {
        const digest = await liveSalesDigest(p.userId, p.localDate);
        if (digest) await notify(ev.id, [p.userId], 'sales.work_digest', null, digest, self);
        break;
      }
      // Tomorrow's publications, read as they stand now and with the person's access now (content/digest.ts).
      case 'content.digest_due': {
        const digest = await contentDigestFor(p.userId, p.date, p.timeZone);
        if (digest) await notify(ev.id, [p.userId], 'content.digest', null, { ...digest }, self);
        break;
      }
      // ordi could not send it, or cannot tell (content/deliveries.ts): somebody has to look.
      case 'content.publish_failed': {
        const failed = await publishFailureFor(ev.aggregateId, p.startedBy ?? null);
        if (failed) await notify(ev.id, [failed.userId], 'content.publish_failed', failed.payload.ref, failed.payload, { ...self, contentItemId: ev.aggregateId });
        break;
      }
      // Time to publish by hand: read again, since it may have gone out or been withdrawn meanwhile (content/publishing.ts).
      case 'content.publish_due': {
        if (p.late) {
          const late = await lateReminderFor(p.userId, p.late);
          if (late) await notify(ev.id, [p.userId], 'content.publish_due', late.ref, late.payload, { ...self, projectId: late.first.projectId, contentItemId: late.first.itemId });
          break;
        }
        const due = await publishReminderFor(ev.aggregateId, p.publishAt, { claim: p.claim });
        if (due) await notify(ev.id, [due.userId], 'content.publish_due', due.payload.ref, due.payload, { ...self, contentItemId: ev.aggregateId });
        break;
      }
      default:
        break;
    }
  },
};

const sse: Consumer = {
  name: 'sse',
  async handle(ev) {
    const audience = await eventAudience(ev);
    if (!audience) return;
    broadcaster.broadcast({
      event: ev.type,
      // actorId travels with the payload so clients can skip pings for their own actions.
      data: { aggregateType: ev.aggregateType, aggregateId: ev.aggregateId, actorId: ev.actorId, ...(ev.payload as object) },
      ...audience,
    });
  },
};

/** Git status automations (PRD §13.1): pr_opened/merged/branch_created → status. */
const automations: Consumer = {
  name: 'automations',
  async handle(ev) {
    if (!ev.type.startsWith('git.')) return;
    const p = ev.payload as any;
    if (!p.taskId || !p.projectId) return;
    const trigger = ev.type.replace('git.', ''); // pr_opened | pr_merged | pr_closed | branch_created
    const { db } = getDb();
    // Only a status of the task's own project: a rule pointing elsewhere is
    // skipped, and so is an event about a task that has since moved (the old
    // row is deleted, the new one lives in another project).
    const [rule] = await db.select({ targetStatusId: schema.gitAutomationRules.targetStatusId }).from(schema.gitAutomationRules)
      .innerJoin(schema.taskStatuses, and(
        eq(schema.taskStatuses.id, schema.gitAutomationRules.targetStatusId),
        eq(schema.taskStatuses.projectId, schema.gitAutomationRules.projectId),
      ))
      .where(and(eq(schema.gitAutomationRules.projectId, p.projectId), eq(schema.gitAutomationRules.trigger, trigger)));
    if (!rule) return;
    const [task] = await db.select().from(schema.tasks)
      .where(and(eq(schema.tasks.id, p.taskId), eq(schema.tasks.projectId, p.projectId), isNull(schema.tasks.deletedAt)));
    if (!task || task.statusId === rule.targetStatusId) return;
    await db.update(schema.tasks).set({ statusId: rule.targetStatusId }).where(eq(schema.tasks.id, p.taskId));
    await writeActivity(db, {
      entityType: 'task', entityId: p.taskId, action: 'status_changed',
      before: { statusId: task.statusId }, after: { statusId: rule.targetStatusId },
      actorType: 'integration',
    });
  },
};

const webhooks: Consumer = {
  name: 'webhooks',
  async handle(ev) {
    if (INTERNAL_EVENT_TYPES.includes(ev.type)) return;
    const { db } = getDb();
    const subs = await db.select().from(schema.webhookSubscriptions).where(eq(schema.webhookSubscriptions.active, true));
    const matching = subs.filter((s) => (s.eventTypes as string[]).includes(ev.type));
    for (const sub of matching) {
      const body = JSON.stringify({ type: ev.type, aggregateType: ev.aggregateType, aggregateId: ev.aggregateId, payload: ev.payload, occurredAt: ev.occurredAt });
      const signature = hmacSha256(sub.secret, body);
      const deliveryId = ulid();
      try {
        const res = await fetch(sub.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Ordi-Signature': signature, 'X-Ordi-Event': ev.type },
          body,
          signal: AbortSignal.timeout(10_000),
        });
        await db.insert(schema.webhookDeliveries).values({
          id: deliveryId, subscriptionId: sub.id, eventId: ev.id, attempt: 1,
          status: res.ok ? 'delivered' : 'failed', responseCode: res.status,
        });
        if (!res.ok) throw new Error(`webhook ${sub.url} responded ${res.status}`);
      } catch (e) {
        await db.insert(schema.webhookDeliveries).values({
          id: deliveryId, subscriptionId: sub.id, eventId: ev.id, attempt: 1,
          status: 'failed', responseBody: e instanceof Error ? e.message : String(e),
        }).catch(() => {});
        throw e; // relay retries with backoff
      }
    }
  },
};

/**
 * Slack notifications. For a subset of business events, post a human message to
 * Slack. Resolution order (Linear-style, webhooks kept as legacy fallback):
 *   1. project settings.slackChannelId + workspace bot token → chat.postMessage
 *   2. project settings.slackWebhookUrl (legacy incoming webhook)
 *   3. workspace_settings.integrations.slackWebhookUrl (legacy) – not for a
 *      private project, whose task titles, refs and status changes are for its
 *      members: it posts only to a channel or webhook set on the project
 *   4. skip silently
 * An event about a task or comment that is gone, deleted or moved away, or a
 * project that no longer exists, posts nothing rather than fall back to the
 * shared channel. Delivery failures rethrow so the relay's retry/DLQ
 * machinery applies.
 *
 * Deals and invoices are workspace news and keep the workspace webhook – unless
 * one is tied to a private project. Then it follows that project's rule: its
 * own target, or nothing. See financeTarget for an invoice that spans several
 * projects.
 */
const SLACK_EVENTS = new Set([
  'task.created', 'task.status_changed', 'comment.mentioned',
  'deal.won', 'deal.lost', 'invoice.paid', 'project.completed',
]);

/**
 * What the Slack consumer reads through: one read-only, repeatable-read
 * transaction per event, so a record, the projects it draws on and their
 * visibility come from one snapshot – never a mix of states that did not
 * exist together.
 */
type SlackReader = Parameters<Parameters<ReturnType<typeof getDb>['db']['transaction']>[0]>[0];

type SlackTarget =
  | { kind: 'bot'; channel: string; token: string }
  | { kind: 'webhook'; url: string }
  | null;

async function workspaceBotToken(db: SlackReader): Promise<string | null> {
  const [conn] = await db.select().from(schema.slackConnections)
    .orderBy(desc(schema.slackConnections.createdAt)).limit(1);
  if (!conn) return null;
  try { return decrypt(conn.botToken as string); } catch { return null; }
}

/** Where a message about a project's work goes, and where a deal or an invoice goes. */
type SlackScope =
  /** No project: the workspace webhook. */
  | { kind: 'workspace' }
  /** A project's own work (tasks, comments, the project itself). */
  | { kind: 'project'; projectId: string }
  /**
   * A deal or an invoice and the projects it draws on – null when those can
   * no longer be told. With none of them private it is workspace news, as
   * before; see financeTarget.
   */
  | { kind: 'finance'; projectIds: string[] | null };

type ProjectSlackSettings = { slackChannelId?: string | null; slackWebhookUrl?: string | null } | null;

/** The channel (with a usable bot token) or webhook set on the project itself, if any. */
async function projectOwnTarget(db: SlackReader, settings: ProjectSlackSettings): Promise<SlackTarget> {
  const s = settings ?? {};
  if (s.slackChannelId) {
    const token = await workspaceBotToken(db);
    if (token) return { kind: 'bot', channel: s.slackChannelId, token };
  }
  if (s.slackWebhookUrl) return { kind: 'webhook', url: s.slackWebhookUrl };
  return null;
}

async function workspaceWebhook(db: SlackReader): Promise<SlackTarget> {
  const [ws] = await db.select().from(schema.workspaceSettings).where(eq(schema.workspaceSettings.id, 'workspace'));
  const url = (ws?.integrations as { slackWebhookUrl?: string | null } | undefined)?.slackWebhookUrl;
  return url ? { kind: 'webhook', url } : null;
}

/**
 * A project's event goes to its own target; failing that, a project open to
 * the workspace uses the shared channel and a private one posts nothing. A
 * project that no longer exists gets nothing.
 */
async function projectTarget(db: SlackReader, projectId: string): Promise<SlackTarget> {
  const [project] = await db.select({ settings: schema.projects.settings, visibility: schema.projects.visibility })
    .from(schema.projects).where(and(eq(schema.projects.id, projectId), isNull(schema.projects.deletedAt)));
  if (!project) return null;
  const own = await projectOwnTarget(db, project.settings as ProjectSlackSettings);
  if (own) return own;
  // A private project's work stays among its members: no own target, no
  // post. Only a project open to the workspace may use the shared channel.
  if (project.visibility !== 'workspace') return null;
  return workspaceWebhook(db);
}

/**
 * A deal or an invoice, read with the projects it draws on as they are at
 * delivery:
 *   - none of them private (or none at all): the workspace webhook, as before;
 *   - exactly one private: that project's own target, or nothing – it never
 *     reaches the shared channel, whichever public projects are also on it;
 *   - several private: nothing. Each is entitled only to its own channel, and
 *     one private project's channel must not learn of another's billing.
 * A private project that has since been deleted has no target: nothing.
 * `projectIds` null: where the record came from can no longer be told, so it
 * cannot be shown to be public – nothing.
 */
async function financeTarget(db: SlackReader, projectIds: string[] | null): Promise<SlackTarget> {
  if (projectIds === null) return null;
  const ids = [...new Set(projectIds)];
  if (!ids.length) return workspaceWebhook(db);
  const rows = await db.select({
    id: schema.projects.id, settings: schema.projects.settings, visibility: schema.projects.visibility, deletedAt: schema.projects.deletedAt,
  }).from(schema.projects).where(inArray(schema.projects.id, ids));
  // A project we cannot read cannot be shown to be public.
  if (rows.length !== ids.length) return null;
  const closed = rows.filter((r) => r.visibility !== 'workspace');
  if (!closed.length) return workspaceWebhook(db);
  if (closed.length > 1) return null;
  const only = closed[0]!;
  if (only.deletedAt) return null;
  return projectOwnTarget(db, only.settings as ProjectSlackSettings);
}

function resolveSlackTarget(db: SlackReader, scope: SlackScope): Promise<SlackTarget> {
  switch (scope.kind) {
    case 'workspace': return workspaceWebhook(db);
    case 'project': return projectTarget(db, scope.projectId);
    case 'finance': return financeTarget(db, scope.projectIds);
  }
}

/**
 * Every project an invoice bills: the one it is filed under, the project of
 * the quote it came from, the projects its time was billed from (recorded when
 * it was made), and the present projects of the time entries still on its
 * lines – an entry follows its task when that moves.
 *
 * An invoice from time with no source recorded and no entries left on its
 * lines (only possible for one the migration could not trace, its entries
 * unlinked before it ran) has lost where it came from: null, and nothing is
 * posted – whatever project it is filed under now, since that can be edited –
 * rather than guess that it was all public.
 */
async function invoiceProjectIds(
  db: SlackReader,
  invoice: { id: string; projectId: string | null; quoteId: string | null; source: string },
): Promise<string[] | null> {
  const [recorded, entries] = await Promise.all([
    db.select({ projectId: schema.invoiceSourceProjects.projectId }).from(schema.invoiceSourceProjects)
      .where(eq(schema.invoiceSourceProjects.invoiceId, invoice.id)),
    db.selectDistinct({ projectId: schema.timeEntries.projectId }).from(schema.timeEntries)
      .innerJoin(schema.invoiceItems, eq(schema.invoiceItems.id, schema.timeEntries.invoiceItemId))
      .where(eq(schema.invoiceItems.invoiceId, invoice.id)),
  ]);
  const ids = [...recorded, ...entries].map((r) => r.projectId);
  if (invoice.source === 'time' && !ids.length) return null;
  if (invoice.projectId) ids.push(invoice.projectId);
  if (invoice.quoteId) {
    const [quote] = await db.select({ projectId: schema.quotes.projectId }).from(schema.quotes).where(eq(schema.quotes.id, invoice.quoteId));
    if (quote?.projectId) ids.push(quote.projectId);
  }
  return ids;
}

/**
 * A task as it is now, with its current ref – or null when it, or its
 * project, is gone, deleted or moved away. Slack reads the row, not the event payload: the task's
 * present project decides who may read about it.
 */
async function liveTask(db: SlackReader, taskId: string): Promise<{ title: string; statusId: string | null; projectId: string; ref: string } | null> {
  const [row] = await db.select({
    title: schema.tasks.title, statusId: schema.tasks.statusId, projectId: schema.tasks.projectId,
    number: schema.tasks.number, key: schema.projects.key, deletedAt: schema.tasks.deletedAt,
  }).from(schema.tasks).innerJoin(schema.projects, and(eq(schema.projects.id, schema.tasks.projectId), isNull(schema.projects.deletedAt)))
    .where(eq(schema.tasks.id, taskId));
  if (!row || row.deletedAt) return null;
  return { title: row.title, statusId: row.statusId, projectId: row.projectId, ref: `${row.key}-${row.number}` };
}

/**
 * Build the Slack message + what decides where it goes. null: nothing to post.
 * Deals and invoices are read as they are now, not from the payload: their
 * project – and whether it is private – may have changed since the event.
 */
async function buildSlackMessage(db: SlackReader, ev: DomainEvent): Promise<{ text: string; scope: SlackScope } | null> {
  const p = ev.payload as any;
  const app = env.appUrl.replace(/\/$/, '');
  switch (ev.type) {
    case 'task.created':
    case 'task.status_changed': {
      const taskId = ev.aggregateId;
      // Gone or moved by now (a move leaves the old row behind, deleted, and
      // announces the copy in its new project): nothing to post.
      const task = await liveTask(db, taskId);
      if (!task) return null;
      const link = `${app}/projects/${task.projectId}/tasks/${taskId}`;
      if (ev.type === 'task.created') {
        // A CSV import creates tasks by the dozen; one message each would bury the channel.
        if (p.source === 'import') return null;
        return { text: `:sparkles: New task *${task.ref}* – ${task.title}\n${link}`, scope: { kind: 'project', projectId: task.projectId } };
      }
      let statusName = '';
      if (task.statusId) {
        const [st] = await db.select({ name: schema.taskStatuses.name })
          .from(schema.taskStatuses).where(eq(schema.taskStatuses.id, task.statusId));
        statusName = st?.name ?? '';
      }
      return { text: `:arrows_counterclockwise: Task *${task.ref}* → *${statusName}* – ${task.title}\n${link}`, scope: { kind: 'project', projectId: task.projectId } };
    }
    case 'comment.mentioned': {
      // aggregateId is the comment id. A comment follows its task on a move,
      // so the task it sits on now decides both the target and the ref shown
      // – the payload's ref may name the project it was moved out of.
      const [comment] = await db.select({ taskId: schema.comments.taskId, deletedAt: schema.comments.deletedAt })
        .from(schema.comments).where(eq(schema.comments.id, ev.aggregateId));
      if (!comment || comment.deletedAt) return null;
      const task = await liveTask(db, comment.taskId);
      if (!task) return null;
      return {
        text: `:speech_balloon: You were mentioned in *${task.ref}*\n${app}/projects/${task.projectId}/tasks/${comment.taskId}`,
        scope: { kind: 'project', projectId: task.projectId },
      };
    }
    case 'deal.won':
    case 'deal.lost': {
      // Gone by now: whether it was tied to a private project is unknown, so
      // nothing is posted.
      const [deal] = await db.select({
        title: schema.deals.title, amount: schema.deals.amount, currency: schema.deals.currency,
        lostReason: schema.deals.lostReason, projectId: schema.deals.projectId,
      }).from(schema.deals).where(and(eq(schema.deals.id, ev.aggregateId), isNull(schema.deals.deletedAt)));
      if (!deal) return null;
      const scope: SlackScope = { kind: 'finance', projectIds: deal.projectId ? [deal.projectId] : [] };
      if (ev.type === 'deal.won') {
        const amount = deal.amount ? ` (${deal.currency ?? ''} ${deal.amount})` : '';
        return { text: `:tada: Deal won: *${deal.title}*${amount}\n${app}/deals`, scope };
      }
      // The reason on the deal now: a reopened deal has none, and the one
      // queued with the event may be about a project the deal has left.
      const reason = deal.lostReason ? ` – ${deal.lostReason}` : '';
      return { text: `:disappointed: Deal lost: *${deal.title}*${reason}\n${app}/deals`, scope };
    }
    case 'invoice.paid': {
      const [invoice] = await db.select({
        id: schema.invoices.id, number: schema.invoices.number, projectId: schema.invoices.projectId,
        quoteId: schema.invoices.quoteId, source: schema.invoices.source,
      }).from(schema.invoices).where(and(eq(schema.invoices.id, ev.aggregateId), isNull(schema.invoices.deletedAt)));
      if (!invoice) return null;
      const projectIds = await invoiceProjectIds(db, invoice);
      return {
        text: `:moneybag: Invoice *${invoice.number}* was paid\n${app}/finance/invoices/${ev.aggregateId}`,
        scope: { kind: 'finance', projectIds },
      };
    }
    case 'project.completed': {
      const projectId = ev.aggregateId;
      const [project] = await db.select({ name: schema.projects.name })
        .from(schema.projects).where(eq(schema.projects.id, projectId));
      return { text: `:checkered_flag: Project *${p.key ?? project?.name ?? projectId}* completed\n${app}/projects/${projectId}`, scope: { kind: 'project', projectId } };
    }
    default:
      return null;
  }
}

const slack: Consumer = {
  name: 'slack',
  async handle(ev) {
    if (!SLACK_EVENTS.has(ev.type)) return;
    // Read in one snapshot; post after it, outside the transaction.
    const planned = await getDb().db.transaction(async (tx) => {
      const msg = await buildSlackMessage(tx, ev);
      if (!msg) return null;
      const target = await resolveSlackTarget(tx, msg.scope);
      return target ? { msg, target } : null;
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
    if (!planned) return; // nothing to post, or not configured – skip
    const { msg, target } = planned;
    if (target.kind === 'bot') {
      await postSlackMessage(target.token, target.channel, msg.text); // throws → relay retries / DLQs
      return;
    }
    const res = await fetch(target.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: msg.text }),
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) {
      const detail = `slack webhook responded ${res.status}`;
      logger.error({ event: ev.type, status: res.status }, detail);
      throw new Error(detail); // relay retries / DLQs
    }
  },
};

/**
 * Agent dispatch (plan 2026-09-05-001, R12, R30): an assignment to an agent
 * queues a run; a human comment or @-mention on a task an agent is assigned
 * to queues a follow-up. Queueing is idempotent per task (one active run).
 */
/** Done or cancelled: nothing for an agent to do, whoever assigns or comments. */
async function taskIsClosed(taskId: string): Promise<boolean> {
  const { db } = getDb();
  const [row] = await db.select({ category: schema.taskStatuses.category })
    .from(schema.tasks).leftJoin(schema.taskStatuses, eq(schema.taskStatuses.id, schema.tasks.statusId))
    .where(eq(schema.tasks.id, taskId));
  return !row || row.category === 'done' || row.category === 'canceled';
}

const agents: Consumer = {
  name: 'agents',
  async handle(ev) {
    const p = ev.payload as any;
    if (ev.type === 'task.assigned') {
      if (ev.actorType === 'agent') return;
      const profiles = await agentProfilesAmong((p.assigneeIds as string[]) ?? []);
      if (!profiles.size || await taskIsClosed(p.taskId)) return;
      for (const [agentUserId, profile] of profiles) {
        if (!profile.enabled) continue;
        await queueRun({
          agentUserId, taskId: p.taskId, projectId: p.projectId, trigger: 'assigned',
          requestedBy: ev.actorId ?? null, actorType: ev.actorType ?? 'system', originRunId: ev.originRunId ?? null,
        });
      }
      return;
    }
    if (ev.type === 'comment.created') {
      if (ev.actorType === 'agent' || !p.taskId) return;
      const { db } = getDb();
      const assignees = await db.select({ userId: schema.taskAssignees.userId }).from(schema.taskAssignees).where(eq(schema.taskAssignees.taskId, p.taskId));
      // A mentioned agent starts only if the commenter may assign it (R49):
      // addComment lists those in agentMentions. A comment.created written
      // before that list existed starts the task's agents only.
      const mentioned = new Set<string>((p.agentMentions as string[] | undefined) ?? []);
      const candidates = [...new Set([...assignees.map((a) => a.userId), ...mentioned])];
      const profiles = await agentProfilesAmong(candidates);
      // A closed task is not reopened by a comment: the agent would drag it back to review.
      if (!profiles.size || await taskIsClosed(p.taskId)) return;
      for (const [agentUserId, profile] of profiles) {
        if (!profile.enabled) continue;
        const commentId = String(p.commentId ?? ev.aggregateId);
        // A run in flight picks the comment up as a follow-up when it ends.
        const active = await activeRunForTask(p.taskId, agentUserId);
        if (active && (!isFollowUp(active) || await passToFollowUp(p.taskId, agentUserId, commentId))) continue;
        const [last] = await db.select({ sessionId: schema.agentRuns.sessionId, branch: schema.agentRuns.branch })
          .from(schema.agentRuns)
          .where(and(eq(schema.agentRuns.taskId, p.taskId), eq(schema.agentRuns.agentUserId, agentUserId)))
          .orderBy(desc(schema.agentRuns.createdAt)).limit(1);
        // Without a session to resume there is nothing to follow up on: the
        // run gets the full brief, with the comment among the others.
        const queued = await queueRun({
          agentUserId, taskId: p.taskId, projectId: p.projectId, trigger: last?.sessionId ? 'comment' : 'assigned',
          requestedBy: ev.actorId ?? null, commentId, sessionId: last?.sessionId ?? null,
          branch: last?.branch ?? null, actorType: ev.actorType ?? 'user', originRunId: ev.originRunId ?? null,
        });
        if (!queued) await passToFollowUp(p.taskId, agentUserId, commentId);
      }
    }
  },
};

/**
 * Agent automations that start on an event (plan 2026-11-28-001, U7, KTD5):
 * the event's live-stream audience decides who it may start for, the same
 * rule the `sse` consumer broadcasts by (KTD6). Retry and dedupe come from
 * the relay; each (automation, event) is handled once besides.
 */
const agentAutomations: Consumer = {
  name: 'agent_automations',
  async handle(ev) {
    if (ev.originRunId) return;
    await startFromEvent(ev, await eventAudience(ev));
  },
};

/** Suggestions look at what an event touched a moment later, once for a burst (plan 2026-12-24-003, KTD3). */
const suggestions: Consumer = {
  name: 'suggestions',
  async handle(ev) { noticeEvent(ev); },
};

/** A client's request came in: it is compared with the project's scope (plan 2026-12-24-005, R17). */
const scopeCheck: Consumer = {
  name: 'scope_check',
  async handle(ev) { if (ev.type === 'client_request.received') await compareReceived(ev.aggregateId); },
};

/**
 * Reviews by an agent (plan 2026-12-24-001, R10): the pull request opened,
 * reopened, left draft or has a new head, or a review of it just ended and
 * the head may have moved meanwhile. An agent's own push is reviewed like a
 * person's, so the event's origin does not matter here. Throws when the
 * forge does not answer, and the relay tries again.
 *
 * The end of a review also sends what it found to the agent that wrote the
 * pull request, and the end of that agent's run what waited for it (R28, R31).
 *
 * Failed checks are only noted here: they are looked at some minutes later
 * (R32). A draft whose checks failed before it was ready counts from then.
 */
const REVIEW_EVENTS = new Set<string>(['pull_request.opened', 'pull_request.updated', 'pull_request.ready_for_review', 'pull_request.reviewed']);
const reviews: Consumer = {
  name: 'reviews',
  async handle(ev) {
    if (ev.type === 'agent.run_finished' || ev.type === 'agent.needs_input') {
      const p = ev.payload as { taskId?: string; agentUserId?: string };
      if (p.taskId && p.agentUserId) {
        await considerWaiting(p.taskId, p.agentUserId);
        await considerWaitingBuilds(p.taskId, p.agentUserId);
      }
      return;
    }
    const forProject = String((ev.payload as { projectId?: unknown }).projectId ?? '');
    if (ev.type === 'pull_request.ci_failed' || ev.type === 'pull_request.ready_for_review') await noteFailedBuild(ev.aggregateId, forProject);
    if (!REVIEW_EVENTS.has(ev.type)) return;
    if (ev.type === 'pull_request.reviewed') await considerFollowUp(ev.aggregateId, String((ev.payload as { reviewId?: unknown }).reviewId ?? ''));
    // Each project of the repository has its own copy of the news; the reviewing one acts on it.
    const addressed = ev.type === 'pull_request.reviewed' ? undefined : forProject;
    await considerPullRequest(ev.aggregateId, addressed);
  },
};

/**
 * `notifications` runs before `sse`, so the rows an event produces are
 * committed before that event reaches any client: whatever a client refreshes
 * on the event, it reads a bell that is already up to date. The other way
 * round the bell refetched too early and kept showing nothing until its next
 * poll a minute later.
 */
export const consumers: Consumer[] = [notifications, sse, automations, webhooks, slack, agents, agentAutomations, reviews, scopeCheck, suggestions];

export function logConsumers(): void {
  logger.info({ consumers: consumers.map((c) => c.name) }, 'event consumers registered');
}
