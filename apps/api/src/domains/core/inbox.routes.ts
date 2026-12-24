/**
 * The Inbox ("Вхідні"): everything waiting on the signed-in person, in one
 * place. Its sections, each read from data the product already keeps:
 *
 * - waitingOnYou – open task questions addressed to them (task_questions);
 * - agentStopped – agent runs whose latest attempt failed or is parked for a
 *   quota, on tasks they are assigned to or reported, or by agents they own;
 * - mentions – their recent @-mention notifications, on tasks and KB pages;
 * - approvals – leave requests waiting on their decision, the same set the
 *   People page lists under "approvals" (approver = them, still pending);
 * - proposals – agents' irreversible actions waiting for their approval
 *   (domains/agents/proposals.ts), each summary resolved for them;
 * - automationReports – what their automations' runs reported (plan
 *   2026-11-28-001, R37): every run under the "always" notify policy, under
 *   "when_found" all but one that found nothing, under "needs_attention" only
 *   one that needs a person. A run that failed, asked or proposed something
 *   shows under each;
 * - accountNotes – news about their own account they have not read: a
 *   messenger was linked to it (plan 2026-12-24-006, R10).
 *
 * Suggestions (plan 2026-12-24-003) are the Inbox's too, but read on their own
 * (GET /suggestions); here only the badge counts the ones not seen yet. So
 * are the publications a person reviews or publishes (content plan): the
 * page reads them from the content plan's own lists, and the badge counts
 * them by the same rules (contentWaiting).
 *
 * Every row is checked against what the person can open *now*: a project
 * they were removed from, a private one, a deleted task or a page closed to
 * them drops out, however the row was addressed when it was written.
 */
import { Hono } from 'hono';
import { getDb, schema, eq, and, inArray, isNull, gt, desc, sql } from '@ordi/db';
import type { AppEnv, Actor } from '../../context';
import { requireAuth, currentActor } from '../../core/auth';
import { accessibleProjectIds } from '../../core/access';
import { moduleEnabled } from '../../core/modules';
import { err } from '../../lib/errors';
import { employeeOfUser, listLeaveRequests } from '../people/service';
import { visibleToCaller } from './notifications.routes';
import { countPendingProposalsFor, pendingProposalsFor } from '../agents/proposals';
import { countUnseenSuggestions } from '../suggestions/service';
import { visibleBrandRoles } from '../content/access';
import { countInReview } from '../content/items';
import { countToPublish } from '../content/publishing';

const { taskQuestions, tasks, projects, users, agentRuns, taskAssignees, externalAgents, notifications, agentAutomations, agentProposals } = schema;

/** How far back the Inbox looks for mentions: they are news, not open work. */
const RECENT_DAYS = 30;
/** Rows per section. Open work (questions, approvals) is counted in full. */
const LIMIT = 100;

function recent(): Date {
  return new Date(Date.now() - RECENT_DAYS * 86_400_000);
}

function assertPerson(actor: Actor): void {
  // An agent is never asked anything, has no mentions to read and approves
  // nothing: the Inbox is a person's. Agents read answers with list_answered.
  if (actor.actorType !== 'user') throw err.forbidden('The Inbox belongs to a person, not an agent');
}

async function waitingOnYou(actor: Actor, projectIds: string[]) {
  if (!projectIds.length) return [];
  const { db } = getDb();
  const rows = await db.select({
    id: taskQuestions.id, question: taskQuestions.question, askedAt: taskQuestions.askedAt,
    askedById: taskQuestions.askedBy, askedByName: users.name, askedByType: users.actorType,
    taskId: tasks.id, projectId: tasks.projectId, number: tasks.number, title: tasks.title, key: projects.key,
  })
    .from(taskQuestions)
    .innerJoin(tasks, eq(tasks.id, taskQuestions.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .leftJoin(users, eq(users.id, taskQuestions.askedBy))
    .where(and(
      eq(taskQuestions.addresseeId, actor.userId),
      eq(taskQuestions.status, 'open'),
      isNull(tasks.deletedAt),
      inArray(tasks.projectId, projectIds),
    ))
    .orderBy(desc(taskQuestions.askedAt))
    .limit(LIMIT);
  return rows.map((r) => ({
    id: r.id, question: r.question, askedAt: r.askedAt,
    askedBy: { id: r.askedById, name: r.askedByName ?? '', actorType: r.askedByType ?? 'user' },
    task: { id: r.taskId, projectId: r.projectId, ref: `${r.key}-${r.number}`, title: r.title },
  }));
}

async function agentStopped(actor: Actor, projectIds: string[]) {
  if (!projectIds.length) return [];
  const { db } = getDb();
  const me = actor.userId;
  const inProjects = sql.join(projectIds.map((id) => sql`${id}`), sql`, `);
  // The latest run per task and agent, however old: a failure a retry has
  // since fixed is not news any more, and one still parked or failed is open
  // work whenever it started.
  const rows = await db.execute(sql`
    select r.id, r.status, r.error, r.task_id, r.project_id, r.agent_user_id, r.updated_at, r.next_attempt_at,
      t.number, t.title, p.key, a.name as agent_name
    from (
      select distinct on (task_id, agent_user_id) *
      from ${agentRuns}
      where project_id in (${inProjects})
      order by task_id, agent_user_id, created_at desc, id desc
    ) r
    join ${tasks} t on t.id = r.task_id and t.deleted_at is null
    join ${projects} p on p.id = t.project_id
    join ${users} a on a.id = r.agent_user_id
    where r.status in ('failed', 'waiting_quota')
      and (
        t.reporter_id = ${me}
        or exists (select 1 from ${taskAssignees} ta where ta.task_id = t.id and ta.user_id = ${me})
        or exists (select 1 from ${externalAgents} ea where ea.user_id = r.agent_user_id and ea.owner_user_id = ${me})
      )
    order by r.updated_at desc
    limit ${LIMIT}`) as unknown as {
      id: string; status: string; error: string | null; task_id: string; project_id: string; agent_user_id: string;
      updated_at: string | Date; next_attempt_at: string | Date | null; number: number; title: string; key: string; agent_name: string;
    }[];
  return rows.map((r) => ({
    id: r.id,
    status: r.status as 'failed' | 'waiting_quota',
    error: r.error,
    at: r.updated_at,
    retryAt: r.next_attempt_at,
    agent: { id: r.agent_user_id, name: r.agent_name },
    task: { id: r.task_id, projectId: r.project_id, ref: `${r.key}-${r.number}`, title: r.title },
  }));
}

/**
 * Recent @-mentions from the person's bell. What the bell may show is one
 * rule, visibleToCaller (notifications.routes.ts): the project or page as the
 * caller can open it now, for this request's own access. On top of it the
 * Inbox keeps only what still points at something: a task mention needs its
 * task live and in a project the caller can open (where it is now, not where
 * it was when the bell row was written), a mention in a deleted comment
 * points at nothing, and page mentions need the KB module on. All in SQL, so
 * the limit counts only rows that are shown.
 */
async function mentions(actor: Actor, projectIds: string[]) {
  const { db } = getDb();
  const n = notifications;
  const pageId = sql`${n.payload}->>'pageId'`;
  const taskId = sql`${n.payload}->>'taskId'`;
  const commentId = sql`${n.payload}->>'commentId'`;
  const kbOn = await moduleEnabled('kb');
  const taskOk = projectIds.length
    ? sql`exists (select 1 from ${tasks} t where t.id = ${taskId} and t.deleted_at is null
        and t.project_id = any(${sql.param(projectIds)}::text[]))`
    : sql`false`;
  const rows = await db.select().from(n)
    .where(and(
      eq(n.userId, actor.userId),
      inArray(n.type, ['comment.mentioned', 'page.mentioned']),
      gt(n.createdAt, recent()),
      await visibleToCaller(actor),
      kbOn ? sql`(${pageId} is not null or ${taskOk})` : sql`(${pageId} is null and ${taskOk})`,
      sql`(${commentId} is null
        or exists (select 1 from ${schema.comments} c where c.id = ${commentId} and c.deleted_at is null)
        or exists (select 1 from ${schema.kbPageComments} pc where pc.id = ${commentId} and pc.deleted_at is null))`,
    ))
    .orderBy(desc(n.createdAt))
    .limit(LIMIT);
  const str = (v: unknown) => (typeof v === 'string' ? v : null);
  return rows.map((r) => {
    const p = r.payload as Record<string, unknown>;
    return {
      id: r.id,
      type: r.type,
      at: r.createdAt,
      readAt: r.readAt,
      ref: r.entityRef ?? str(p.ref),
      title: str(p.title),
      actorName: str(p.actorName),
      payload: { taskId: str(p.taskId), projectId: str(p.projectId), pageId: str(p.pageId), spaceId: str(p.spaceId) },
    };
  });
}

/**
 * Leave waiting on this person's decision: requests addressed to them that
 * they can still decide – the rule decideLeave applies: the employee's
 * current manager, or someone with people.approve_leave. A manager the
 * employee has since moved away from no longer sees their dates.
 */
async function approvals(actor: Actor) {
  if (!(await moduleEnabled('people'))) return [];
  const rows = await listLeaveRequests({ approverId: actor.userId, status: 'pending' });
  if (!rows.length) return [];
  let decidable = rows;
  if (!actor.access.permissions.has('people.approve_leave')) {
    const { db } = getDb();
    const employeeIds = [...new Set(rows.map((r) => r.employeeId))];
    const lines = await db.select({ id: schema.employees.id, managerUserId: sql<string | null>`m.user_id` })
      .from(schema.employees)
      .leftJoin(sql`employees m`, sql`m.id = ${schema.employees.managerId}`)
      .where(inArray(schema.employees.id, employeeIds));
    const managedByMe = new Set(lines.filter((l) => l.managerUserId === actor.userId).map((l) => l.id));
    decidable = rows.filter((r) => managedByMe.has(r.employeeId));
  }
  return decidable.map((r) => ({
    kind: 'leave' as const,
    id: r.id,
    at: r.createdAt,
    employeeName: r.employeeName,
    leaveTypeName: r.leaveTypeName,
    fromDate: r.fromDate,
    toDate: r.toDate,
    halfDay: r.halfDay,
  }));
}

/**
 * The reports of the person's automations (R37), newest first: news, like
 * mentions, linking to the run's log on the automation's page. An
 * automation is its owner's, so only its owner reads them here, and only
 * from a signed-in session: an automation is managed from one alone, and a
 * narrower token of theirs reads none of it. A team automation's reach the
 * owner only while they still manage agents.
 */
async function automationReports(actor: Actor) {
  if (actor.tokenScopes !== null) return [];
  const { db } = getDb();
  const team = actor.access.permissions.has('agents.manage') ? sql`true` : sql`${agentAutomations.runAs} = 'me'`;
  const attention = sql`(${agentAutomations.notify} = 'always'
    or (${agentAutomations.notify} = 'when_found' and not ${agentRuns.nothingToReport})
    or ${agentRuns.status} in ('failed', 'needs_input')
    or exists (select 1 from ${agentProposals} pr where pr.run_id = ${agentRuns.id}))`;
  const rows = await db.select({
    id: agentRuns.id, status: agentRuns.status, summary: agentRuns.summary, error: agentRuns.error, at: agentRuns.finishedAt,
    trigger: agentRuns.trigger, automationId: agentAutomations.id, name: agentAutomations.name,
  })
    .from(agentRuns)
    .innerJoin(agentAutomations, eq(agentAutomations.id, agentRuns.automationId))
    .where(and(
      eq(agentAutomations.ownerId, actor.userId),
      inArray(agentRuns.status, ['succeeded', 'failed', 'needs_input']),
      gt(agentRuns.finishedAt, recent()),
      team,
      attention,
    ))
    .orderBy(desc(agentRuns.finishedAt))
    .limit(LIMIT);
  return rows.map((r) => ({
    id: r.id, status: r.status as 'succeeded' | 'failed' | 'needs_input', summary: r.summary, error: r.error, at: r.at, trigger: r.trigger,
    automation: { id: r.automationId, name: r.name },
  }));
}

/** What happened to the person's own account and they have not seen: gone once read, here or in the bell. */
async function accountNotes(actor: Actor) {
  if (actor.tokenScopes !== null) return [];
  const { db } = getDb();
  const rows = await db.select().from(notifications)
    .where(and(eq(notifications.userId, actor.userId), eq(notifications.type, 'messenger.linked'), isNull(notifications.readAt), gt(notifications.createdAt, recent())))
    .orderBy(desc(notifications.createdAt)).limit(LIMIT);
  return rows.map((r) => {
    const p = r.payload as { provider?: string; name?: string; username?: string | null };
    return { id: r.id, type: r.type, at: r.createdAt, provider: p.provider ?? '', account: p.username ? `@${p.username}` : p.name ?? '' };
  });
}

export async function inbox(actor: Actor) {
  const projectIds = await accessibleProjectIds(actor);
  const [w, s, m, a, waitingTotal, p, proposalsTotal, r, notes] = await Promise.all([
    waitingOnYou(actor, projectIds),
    agentStopped(actor, projectIds),
    mentions(actor, projectIds),
    approvals(actor),
    countWaiting(actor, projectIds),
    pendingProposalsFor(actor, LIMIT),
    countPendingProposalsFor(actor),
    automationReports(actor),
    accountNotes(actor),
  ]);
  // Approvals are decided on the approver's own employee card (its leave
  // card lists them with Approve / Reject); without one, on People → Leave.
  const me = a.length ? await employeeOfUser(actor.userId) : null;
  // The list shows the newest LIMIT; the header counts them all.
  return { waitingOnYou: w, agentStopped: s, mentions: m, approvals: a, proposals: p, automationReports: r, accountNotes: notes, approverEmployeeId: me?.id ?? null, totals: { waitingOnYou: waitingTotal, proposals: proposalsTotal } };
}

/** Open questions waiting on the person, in projects they can open now. */
async function countWaiting(actor: Actor, projectIds: string[]): Promise<number> {
  const { db } = getDb();
  const [q] = projectIds.length
    ? await db.select({ n: sql<number>`count(*)::int` }).from(taskQuestions)
      .innerJoin(tasks, eq(tasks.id, taskQuestions.taskId))
      .where(and(
        eq(taskQuestions.addresseeId, actor.userId), eq(taskQuestions.status, 'open'),
        isNull(tasks.deletedAt), inArray(tasks.projectId, projectIds),
      ))
    : [{ n: 0 }];
  return Number(q?.n ?? 0);
}

/**
 * The publications waiting on the person, as the page's two sections from
 * the content plan count them: in review that they may approve, and approved
 * ones whose time has come that they publish by hand. Nothing with the
 * Content module off, as its own routes then answer nothing.
 */
async function contentWaiting(actor: Actor): Promise<{ review: number; toPublish: number }> {
  if (!(await moduleEnabled('content'))) return { review: 0, toPublish: 0 };
  // Read once for both: which brands the person sees, and their role on each one's project.
  const brands = await visibleBrandRoles(actor);
  if (!brands.length) return { review: 0, toPublish: 0 };
  const [review, toPublish] = await Promise.all([countInReview(actor, brands), countToPublish(actor, brands)]);
  return { review, toPublish };
}

/**
 * The nav badge: what needs the person to act – questions, approvals, agents'
 * proposals, publications to approve and to publish – and today's suggestions
 * until they are seen.
 */
export async function inboxCount(actor: Actor) {
  const projectIds = await accessibleProjectIds(actor);
  const [waiting, approvalsCount, proposalsCount, suggestions, content] = await Promise.all([
    countWaiting(actor, projectIds),
    approvals(actor).then((a) => a.length),
    countPendingProposalsFor(actor),
    countUnseenSuggestions(actor),
    contentWaiting(actor),
  ]);
  return {
    waitingOnYou: waiting, approvals: approvalsCount, proposals: proposalsCount, suggestions, ...content,
    total: waiting + approvalsCount + proposalsCount + suggestions + content.review + content.toPublish,
  };
}

export function inboxRoutes() {
  const app = new Hono<AppEnv>();
  app.use('*', requireAuth);
  app.get('/', async (c) => {
    const actor = currentActor(c);
    assertPerson(actor);
    return c.json(await inbox(actor));
  });
  app.get('/count', async (c) => {
    const actor = currentActor(c);
    assertPerson(actor);
    return c.json(await inboxCount(actor));
  });
  return app;
}
