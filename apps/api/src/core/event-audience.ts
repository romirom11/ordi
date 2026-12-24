/**
 * Who may hear an event (PRD §3.4, plan 2026-11-28-001 KTD6, R35). One rule
 * for two listeners: the live stream sends an event to the connections that
 * may hear it, and an automation starts on an event only when the identity
 * it runs as would hear it there. Private projects, finance, people and
 * drafts stay as closed to an automation as to the person or agent it runs as.
 *
 * - eventAudience: the scope fields an event is broadcast with, by family.
 * - audienceGate: the checks a listener passes before project and space
 *   membership, which each listener reads its own way (the stream from its
 *   connection's snapshot, the automations consumer fresh).
 * - actorWouldHear: the whole decision for one actor, read fresh.
 */
import { getDb, schema, eq } from '@ordi/db';
import { canSeePage, INTERNAL_EVENT_TYPES, type DomainEvent } from '@ordi/shared';
import type { Actor } from '../context';
import type { SSEMessage } from './events';
import { accessibleProjectIds, spaceAccessSets } from './access';
import { isWritePermission } from './rbac';

export type EventAudience = Omit<SSEMessage, 'event' | 'data'>;

/**
 * Who may hear an event on the live stream, or null when nobody should. Each
 * family is held to the rule its read routes apply, and an event that matches
 * no rule is not broadcast: the payloads name invoices, deals, leave and
 * private projects, and the stream used to send anything unscoped to everyone.
 */
export async function eventAudience(ev: DomainEvent): Promise<EventAudience | null> {
  const p = ev.payload as any;
  const t = ev.type;
  // A job for the notifications consumer, which tells the person through
  // notification.created; no client listens for the job itself.
  if (INTERNAL_EVENT_TYPES.includes(t)) return null;
  // Before projectId: an invoice or a quote can name a project, and its
  // members are not, by that, readers of finance.
  if (t.startsWith('deal.')) return { permissionScope: ['deals.read'] };
  // A lead is read with the CRM (crm/routes.ts).
  if (t.startsWith('lead.')) return { permissionScope: ['crm.read'] };
  if (t.startsWith('invoice.') || t.startsWith('payment.') || t.startsWith('quote.')) return { permissionScope: ['finance.read'] };
  if (t.startsWith('applicant.')) return { permissionScope: ['people.recruit'] };
  if (t.startsWith('employee.')) {
    return { permissionScope: ['people.read', 'people.write'], involvedUsers: p.userId ? [p.userId] : [] };
  }
  if (t.startsWith('leave.')) {
    return { permissionScope: ['people.read'], involvedUsers: [p.employeeUserId, p.approverId].filter(Boolean) };
  }
  // A project event's project is its aggregate: project.created and
  // project.completed carry no projectId, and a private project's key went
  // workspace-wide.
  if (ev.aggregateType === 'project') return { projectScope: [ev.aggregateId] };
  // Someone else's time (who, how long, billable) is for time.read_all, as the
  // entry routes have it: seeing the project does not show it.
  if (t.startsWith('time.')) {
    return { projectScope: p.projectId ? [p.projectId] : undefined, permissionScope: ['time.read_all'], involvedUsers: p.userId ? [p.userId] : [] };
  }
  // A publication's news goes to the people who work on its brand's project.
  // A guest of the project sees publications only from review on, which the
  // stream cannot tell apart, so guests read them when they ask (content/items).
  if (t.startsWith('content.')) return p.projectId ? { projectScope: [p.projectId], permissionScope: ['projects.read'] } : null;
  // What a client asked for and how it compares with the scope is the team's: no guest hears of it.
  if (t.startsWith('client_request.')) return p.projectId ? { projectScope: [p.projectId], permissionScope: ['projects.read'] } : null;
  if (p.projectId) return { projectScope: [p.projectId] };
  if (t.startsWith('page.')) {
    const pageId = p.pageId ?? ev.aggregateId;
    const { db } = getDb();
    const [page] = await db.select({
      spaceId: schema.kbPages.spaceId, published: schema.kbPages.published,
      visibility: schema.kbPages.visibility, createdBy: schema.kbPages.createdBy, deletedAt: schema.kbPages.deletedAt,
    }).from(schema.kbPages).where(eq(schema.kbPages.id, pageId));
    // Deleted before the outbox got to it: as gone as the KB routes have it.
    if (!page || page.deletedAt) return null;
    return { spaceScope: [page.spaceId], page: { published: page.published, visibility: page.visibility, createdBy: page.createdBy } };
  }
  // KB events carry a spaceId – a private space's page titles must not stream workspace-wide.
  if (p.spaceId) return { spaceScope: [p.spaceId] };
  // Says only "some role changed": every client re-reads its own permissions.
  if (t === 'role.updated') return { workspaceWide: true };
  return null;
}

/**
 * What a person's own agent hears: the work it does – tasks, their comments
 * and cycles, knowledge-base pages, runs – and only news that names the
 * project or space it is about. Anything else (an invoice paid, a project
 * created, a time entry logged) is not its business, whatever its owner sees.
 */
const PERSONAL_AGENT_NEWS = /^(?:task|comment|cycle|page)\.|^agent\.run_/;

type Listener = Pick<Actor, 'userId' | 'tokenScopes' | 'agentKind' | 'readOnly' | 'access'>;

/**
 * Whether `actor` passes the checks before membership: false (it does not
 * hear the message), true (it does), or the project or space scope it must
 * be able to open – with, for a page, the page's own visibility after that.
 */
export type AudienceGate = boolean | { projectScope: string[] } | { spaceScope: string[]; page?: SSEMessage['page'] };

export function audienceGate(msg: Omit<SSEMessage, 'data'>, actor: Listener): AudienceGate {
  if (msg.userScope?.length && !msg.userScope.includes(actor.userId)) return false;
  if (msg.sessionOnly && actor.tokenScopes !== null) return false;
  // Everyone else hears what they did before; a personal agent, PERSONAL_AGENT_NEWS.
  if (actor.agentKind === 'personal' && !msg.userScope?.includes(actor.userId)
    && !(PERSONAL_AGENT_NEWS.test(msg.event) && !!(msg.projectScope?.length || msg.spaceScope?.length))) return false;
  // Workspace news outside projects goes to those who may read it – by the
  // actor's permissions now – and to the people it is about.
  if (msg.permissionScope?.length) {
    const holds = msg.permissionScope.some((p) => actor.access.permissions.has(p) && !(actor.readOnly && isWritePermission(p)))
      || !!msg.involvedUsers?.includes(actor.userId);
    if (!holds) return false;
  }
  if (msg.projectScope?.length) return { projectScope: msg.projectScope };
  if (msg.spaceScope?.length) return { spaceScope: msg.spaceScope, page: msg.page };
  // Nothing scoped it: deliver only what was meant for everyone. A page
  // event with no space is never "everyone".
  if (msg.page) return false;
  return !!(msg.userScope?.length || msg.permissionScope?.length || msg.workspaceWide);
}

/** A page inside a visible space: drafts for its editors, a private page for its author too. */
export function pageVisible(page: SSEMessage['page'], userId: string, editorOfSpace: boolean): boolean {
  return !page || canSeePage(page, userId, editorOfSpace);
}

/** Whether `actor` would hear an event with this audience on the live stream, by its access now. */
export async function actorWouldHear(actor: Actor, event: string, audience: EventAudience): Promise<boolean> {
  const gate = audienceGate({ event, ...audience }, actor);
  if (typeof gate === 'boolean') return gate;
  if ('projectScope' in gate) {
    const ids = new Set(await accessibleProjectIds(actor, { fresh: true }));
    return gate.projectScope.some((p) => ids.has(p));
  }
  const sets = await spaceAccessSets(actor, { fresh: true });
  const visible = gate.spaceScope.some((s) => sets.viewer.includes(s));
  return visible && pageVisible(gate.page, actor.userId, gate.spaceScope.some((s) => sets.editor.includes(s)));
}
