/**
 * Typed event catalog (PRD §3.3). Every event carries type, aggregate_type,
 * aggregate_id, payload, occurred_at. Delivery is at-least-once; handlers are
 * idempotent (dedup via processed_events).
 */
import { z } from 'zod';

export const EVENT_TYPES = [
  'deal.stage_changed',
  'deal.won',
  'deal.lost',
  'lead.created',
  'project.created',
  'project.completed',
  'task.created',
  'task.updated',
  'task.status_changed',
  'task.assigned',
  'task.input_requested',
  'task.input_answered',
  'task.input_withdrawn',
  'comment.mentioned',
  'comment.created',
  // What a client asked for (plan 2026-12-24-005, U3): came in, to be compared with the scope; its verdict or status changed. Ids only.
  'client_request.received',
  'client_request.updated',
  'cycle.completed',
  'page.published',
  'page.updated',
  'page.mentioned',
  'time.entry_created',
  'quote.accepted',
  'quote.declined',
  'invoice.created',
  'invoice.sent',
  // Its fields, its payments or its credit notes changed, or it was canceled or deleted: `change` says which.
  'invoice.updated',
  'invoice.viewed',
  'invoice.overdue',
  'invoice.paid',
  'payment.recorded',
  'git.branch_created',
  'git.pr_opened',
  'git.pr_merged',
  'git.pr_closed',
  // A pull request itself, whether or not it names a task (plan 2026-12-24-001): one event per project of its repository.
  'pull_request.opened',
  'pull_request.updated',
  'pull_request.merged',
  'pull_request.closed',
  'pull_request.ci_failed',
  // For ordi itself, not automations: a draft became ready (a review may start), a review ended, and what is known of a failed build changed (pages refresh).
  'pull_request.ready_for_review',
  'pull_request.reviewed',
  'pull_request.build_read',
  'employee.onboarded',
  'employee.exited',
  'leave.requested',
  'leave.decided',
  'applicant.hired',
  'role.updated',
  'sales.work_digest_due',
  'agent.run_queued',
  'agent.run_started',
  'agent.run_finished',
  'agent.needs_input',
  // Content planning (plan 2026-11-30-001, KD11): the first four start automations (U8).
  'content.submitted',
  'content.approved',
  'content.returned',
  'content.published',
  'content.mentioned',
  // ordi could not send an approved publication, or does not know whether it did (plan 2026-12-24-004, U5).
  'content.publish_failed',
  // A job for the notifications consumer: one person's digest of tomorrow's publications (R23).
  'content.digest_due',
  // Another: an approved publication's time has come, and a person publishes it (plan 2026-12-24-004, R10).
  'content.publish_due',
  // Another: a client or an agent made, changed or switched on an automation without anybody approving it; its owner is told.
  'automation.changed',
] as const;

export type EventType = (typeof EVENT_TYPES)[number];

/**
 * Jobs for the notifications consumer, one person's each. The person hears
 * through a notification; the job itself is not streamed and is not offered
 * to, or sent to, outgoing webhooks.
 */
export const INTERNAL_EVENT_TYPES: readonly EventType[] = ['sales.work_digest_due', 'content.digest_due', 'content.publish_due', 'automation.changed'];

/** What a person hears of in the bell. The web's label for each is `notif.<type>` (apps/web/src/lib/notifications.ts). */
export const NOTIFICATION_TYPES = [
  'task.assigned', 'task.status_changed', 'task.input_requested',
  'comment.mentioned', 'comment.created', 'page.mentioned',
  'invoice.paid', 'invoice.auto_send_failed', 'payment.recorded', 'quote.accepted', 'quote.declined',
  'leave.requested', 'leave.decided', 'git.pr_merged', 'sales.work_digest',
  'content.returned', 'content.mentioned', 'content.digest', 'content.publish_due', 'content.publish_failed',
  'agent.run_finished', 'agent.needs_input', 'agent.credential_expiring', 'agent.credential_expired',
  'secret.access_overridden', 'secret.expiring', 'secret.expired', 'automation.changed', 'messenger.linked',
] as const;

export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

export const AGGREGATE_TYPES = [
  'deal',
  'lead',
  'project',
  'task',
  'cycle',
  'page',
  'time_entry',
  'quote',
  'invoice',
  'payment',
  'employee',
  'leave_request',
  'applicant',
  'role',
  'comment',
  'user',
  'agent_run',
  'content_item',
  'pull_request',
  'client_request',
  'automation',
] as const;

export type AggregateType = (typeof AGGREGATE_TYPES)[number];

export interface DomainEvent<T = Record<string, unknown>> {
  id: string;
  type: EventType;
  aggregateType: AggregateType;
  aggregateId: string;
  payload: T;
  occurredAt: string;
  actorId?: string | null;
  actorType?: 'user' | 'agent' | 'system' | 'integration';
  /**
   * The agent run whose request wrote the event (R41), or null: a person, a
   * connected client or ordi itself. Events a run wrote start no automation
   * (R44), so no automation starts itself or another one.
   */
  originRunId?: string | null;
}

export const eventEnvelopeSchema = z.object({
  id: z.string(),
  type: z.enum(EVENT_TYPES),
  aggregateType: z.enum(AGGREGATE_TYPES),
  aggregateId: z.string(),
  payload: z.record(z.unknown()),
  occurredAt: z.string(),
  actorId: z.string().nullable().optional(),
  actorType: z.enum(['user', 'agent', 'system', 'integration']).optional(),
});

/* ─────────────────────── Events that start automations ─────────────────────── */

/**
 * What a filter on a field picks from: a project, a company, a deal stage,
 * a brand, a repository bound to a project.
 * The form offers that list; the dispatcher compares the ids.
 */
export type EventFilterKind = 'project' | 'company' | 'deal_stage' | 'brand' | 'repository';

export interface EventFieldDeclaration {
  /** The payload key, also the placeholder `{{event.<key>}}`. */
  key: string;
  /** Set: an automation may require the field to equal one value (R31). */
  filter?: EventFilterKind;
}

export interface EventTriggerDeclaration {
  /** The event in English words, after "When": "a task is created". The web has its own, translated. */
  words: string;
  /** The payload fields an automation may filter on and fill into its instruction (R31-R32). */
  fields: readonly EventFieldDeclaration[];
  /**
   * The MCP tool the run reads the record with, by its id field, when the
   * payload names the record and nothing of what it says: a publication's
   * text is read under the run's own access, never handed over in the event.
   */
  readWith?: { tool: string; idField: string };
}

/**
 * A publication's event fields: the item, its brand (a filter) and the status
 * it moved to. Each of the four events moves it to one status (returned: back
 * to draft), so the status is a field to read, not a filter to pick.
 */
const CONTENT_EVENT_FIELDS = [{ key: 'itemId' }, { key: 'brandId', filter: 'brand' }, { key: 'status' }] as const;
/**
 * A pull request's event fields (plan 2026-12-24-001, R3): ids, the number,
 * the commit and an address ordi built itself. Its title, branch and author
 * are written by whoever opened it, so they are never fields. `ref` and
 * `taskId` are a task of the event's project the pull request names, or empty.
 */
const PULL_REQUEST_EVENT_FIELDS = [
  { key: 'number' }, { key: 'projectId', filter: 'project' }, { key: 'repositoryId', filter: 'repository' },
  { key: 'ref' }, { key: 'taskId' }, { key: 'url' }, { key: 'headSha' }, { key: 'pullRequestId' },
] as const;
const CONTENT_READ_WITH = { tool: 'get_content', idField: 'itemId' } as const;

/**
 * The events an automation can start on, and what of each it may read (plan
 * 2026-11-28-001, R31-R32, KTD7). The automations form, the validator and
 * the dispatcher all read this one table. Only ids, refs and numbers are
 * declared: no free text a workspace member wrote is filled into an
 * instruction.
 */
export const EVENT_TRIGGERS = {
  'task.created': { words: 'a task is created', fields: [{ key: 'ref' }, { key: 'taskId' }, { key: 'projectId', filter: 'project' }] },
  'task.updated': { words: 'a task is edited', fields: [{ key: 'ref' }, { key: 'taskId' }, { key: 'projectId', filter: 'project' }] },
  'task.status_changed': { words: 'a task changes status', fields: [{ key: 'ref' }, { key: 'taskId' }, { key: 'projectId', filter: 'project' }] },
  'task.assigned': { words: 'a task is assigned', fields: [{ key: 'ref' }, { key: 'taskId' }, { key: 'projectId', filter: 'project' }] },
  'comment.created': { words: 'someone comments on a task', fields: [{ key: 'ref' }, { key: 'taskId' }, { key: 'commentId' }, { key: 'projectId', filter: 'project' }] },
  'project.created': { words: 'a project is created', fields: [{ key: 'key' }, { key: 'companyId', filter: 'company' }] },
  'lead.created': { words: 'a lead is created', fields: [{ key: 'companyId', filter: 'company' }] },
  'deal.stage_changed': { words: 'a deal moves to another stage', fields: [{ key: 'stageId', filter: 'deal_stage' }, { key: 'companyId', filter: 'company' }] },
  'deal.won': { words: 'a deal is won', fields: [{ key: 'companyId', filter: 'company' }] },
  'deal.lost': { words: 'a deal is lost', fields: [{ key: 'companyId', filter: 'company' }] },
  'quote.accepted': { words: 'a client accepts a quote', fields: [{ key: 'ref' }] },
  'quote.declined': { words: 'a client declines a quote', fields: [{ key: 'ref' }] },
  'invoice.created': { words: 'an invoice is created', fields: [{ key: 'number' }, { key: 'companyId', filter: 'company' }] },
  'invoice.sent': { words: 'an invoice is sent', fields: [{ key: 'number' }, { key: 'companyId', filter: 'company' }] },
  'invoice.overdue': { words: 'an invoice becomes overdue', fields: [{ key: 'ref' }, { key: 'companyId', filter: 'company' }] },
  'invoice.paid': { words: 'an invoice is paid', fields: [{ key: 'number' }, { key: 'companyId', filter: 'company' }] },
  'payment.recorded': { words: 'a payment is recorded', fields: [{ key: 'number' }, { key: 'invoiceId' }] },
  // A publication (plan 2026-11-30-001, R24): its id, brand and status, never its topic or text.
  'content.submitted': { words: 'a publication is submitted for review', fields: CONTENT_EVENT_FIELDS, readWith: CONTENT_READ_WITH },
  'content.approved': { words: 'a publication is approved', fields: CONTENT_EVENT_FIELDS, readWith: CONTENT_READ_WITH },
  'content.returned': { words: 'a publication is returned with a correction', fields: CONTENT_EVENT_FIELDS, readWith: CONTENT_READ_WITH },
  'content.published': { words: 'a publication is marked published', fields: CONTENT_EVENT_FIELDS, readWith: CONTENT_READ_WITH },
  'pull_request.opened': { words: 'a pull request is opened', fields: PULL_REQUEST_EVENT_FIELDS },
  'pull_request.updated': { words: 'a pull request gets new commits', fields: PULL_REQUEST_EVENT_FIELDS },
  'pull_request.merged': { words: 'a pull request is merged', fields: PULL_REQUEST_EVENT_FIELDS },
  'pull_request.ci_failed': { words: 'checks fail on a pull request', fields: PULL_REQUEST_EVENT_FIELDS },
} as const satisfies Partial<Record<EventType, EventTriggerDeclaration>>;

export type TriggerEventType = keyof typeof EVENT_TRIGGERS;

/** The events of a pull request: the only ones a stranger to the workspace can cause, by opening one from a fork. */
export function isPullRequestTrigger(type: string): boolean {
  return isTriggerEventType(type) && type.startsWith('pull_request.');
}

/**
 * Whether the event is about a pull request from a fork, which anybody can
 * open on a public repository. Its payload says so beside the declared
 * fields; one that does not say counts as a fork's.
 */
export function isForkEvent(ev: Pick<DomainEvent, 'type' | 'payload'>): boolean {
  return isPullRequestTrigger(ev.type) && ev.payload.fork !== false;
}

/**
 * The declared fields of an event type, as its publisher writes them (KTD7):
 * `{ ...({ ref, taskId, projectId } satisfies EventFieldValues<'task.created'>), source }`
 * fails to compile when a declared field is missing.
 */
export type EventFieldValues<T extends TriggerEventType> = {
  [K in (typeof EVENT_TRIGGERS)[T]['fields'][number]['key']]: string;
};
export const TRIGGER_EVENT_TYPES = Object.keys(EVENT_TRIGGERS) as TriggerEventType[];

export function isTriggerEventType(type: string): type is TriggerEventType {
  return Object.prototype.hasOwnProperty.call(EVENT_TRIGGERS, type);
}

/** Every event's own placeholders, beside its declared fields. */
export const EVENT_BASE_PLACEHOLDERS = ['type', 'aggregateId'] as const;

/** `{{ event.ref }}` and the like: every placeholder in a text, as written between the braces. */
const PLACEHOLDER = /\{\{\s*([^{}]*?)\s*\}\}/g;

/** The placeholders an instruction may use: none without an event, `event.<field>` for one. */
export function eventPlaceholders(type: TriggerEventType | null): string[] {
  if (!type) return [];
  return [...EVENT_BASE_PLACEHOLDERS, ...EVENT_TRIGGERS[type].fields.map((f) => f.key)].map((k) => `event.${k}`);
}

/** The placeholders in `text` that `type` does not declare (R32): refused when the automation is saved. */
export function unknownPlaceholders(text: string, type: TriggerEventType | null): string[] {
  const known = new Set(eventPlaceholders(type));
  const unknown = [...text.matchAll(PLACEHOLDER)].map((m) => m[1]!).filter((p) => !known.has(p));
  return [...new Set(unknown)];
}

/** A payload value as one short line of plain text (long enough for a pull request's address); anything that is not a string or a number is empty. */
function plainValue(v: unknown): string {
  if (typeof v === 'number') return String(v);
  if (typeof v !== 'string') return '';
  return v.replace(/[\s<>{}]+/g, ' ').trim().slice(0, 200);
}

/** The value of `{{event.<key>}}` for an event: its type, its aggregate's id, or a declared payload field. */
export function eventValue(ev: Pick<DomainEvent, 'type' | 'aggregateId' | 'payload'>, key: string): string {
  if (key === 'type') return ev.type;
  if (key === 'aggregateId') return plainValue(ev.aggregateId);
  return plainValue((ev.payload as Record<string, unknown>)[key]);
}

/** The instruction with the event's values in its placeholders; one the event lacks is left empty. */
export function fillPlaceholders(text: string, ev: Pick<DomainEvent, 'type' | 'aggregateId' | 'payload'>): string {
  return text.replace(PLACEHOLDER, (_m, name: string) => (name.startsWith('event.') ? eventValue(ev, name.slice(6)) : ''));
}

/** The declared fields of the event's type with a value, for the run's brief: ref=WEB-8, projectId=… */
export function eventFields(ev: Pick<DomainEvent, 'type' | 'aggregateId' | 'payload'>): Array<[string, string]> {
  if (!isTriggerEventType(ev.type)) return [];
  return EVENT_TRIGGERS[ev.type].fields.map((f) => [f.key, eventValue(ev, f.key)] as [string, string]).filter(([, v]) => v !== '');
}

/** The keys of `type` an automation may filter on. */
export function filterableFields(type: TriggerEventType): EventFieldDeclaration[] {
  return (EVENT_TRIGGERS[type].fields as readonly EventFieldDeclaration[]).filter((f) => !!f.filter);
}

/** Whether an event passes an automation's filters: every filtered field equals its value. */
export function eventMatchesFilters(ev: Pick<DomainEvent, 'type' | 'aggregateId' | 'payload'>, filters: Record<string, string> | undefined): boolean {
  return Object.entries(filters ?? {}).every(([key, value]) => (ev.payload as Record<string, unknown>)[key] === value);
}
