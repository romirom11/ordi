/**
 * Change orders (plan 2026-12-24-005, U4): a quote for an extra to a running
 * project. Everything about offering it is a quote's (quotes.ts); this is
 * what it does to the project once the client agrees, and to the request it
 * answers.
 *
 * Applying is part of the acceptance, whoever records it, but in a savepoint:
 * a project that cannot take the work never costs the client their answer.
 * What was not applied keeps `applied_at` null, the team reads why, and
 * sweepChangeOrders tries again every minute.
 *
 * Locks, in this order: the quote, the project's scope, the intake item, the task, the request, the project.
 */
import { getDb, schema, eq, ne, and, asc, inArray, isNull, notInArray, sql } from '@ordi/db';
import { ulid } from 'ulid';
import { agreedLaterLine, appendPosition, quoteLineTitle, type ChangeNotApplied, type EventFieldValues, type IntakeAnswer } from '@ordi/shared';
import type { Actor } from '../../context';
import { oldValues, writeActivity } from '../../core/activity';
import { publishEvent } from '../../core/events';
import { giveToSoloPerson } from '../../core/solo';
import { err } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { intakeTaskDescription } from '../projects/intake';
import { intakeDecided, publishRequest } from '../scope/requests';
import { addIncludedLine, lockProjectScope } from '../scope/scope';
import type { DbOrTx } from './ledger.service';
import { addDays, today } from './service';

const { attachments, changeOrderTasks, clientRequests, intakeItems, projects, quoteItems, quotes, tasks, taskStatuses, users } = schema;

type QuoteRow = typeof quotes.$inferSelect;
type By = Pick<Actor, 'userId' | 'actorType'> | null;

/** Nobody works here any more: an accepted change waits until the project is reopened. */
const CLOSED = ['completed', 'archived'];

const newEnd = (targetDate: string | null, days: number | null): string | null => (targetDate && days ? addDays(targetDate.slice(0, 10), days) : null);

/** The end of a project that is late already would read as a day gone by. */
const ahead = (day: string | null): string | null => (day && day >= today() ? day : null);

/* ─────────────────────────── What the client reads ─────────────────────────── */

/** All a client learns of a change order besides its lines: nothing else of the row may leave with it. */
export interface ClientChange {
  /** Null once the project is another client's: its name is not this one's to read. */
  project: string | null;
  hours: number | null;
  days: number | null;
  endDate: string | null;
}

export async function changeForClient(q: QuoteRow, db: DbOrTx = getDb().db): Promise<ClientChange | null> {
  if (q.kind !== 'change_order') return null;
  const [project] = await db.select({ name: projects.name, targetDate: projects.targetDate }).from(projects).where(and(eq(projects.id, q.projectId!), eq(projects.companyId, q.companyId)));
  // Until it is applied, from the project's end as it is now: another change order may have moved it since this one went out.
  const waits = !['declined', 'expired'].includes(q.status);
  const endDate = q.appliedAt ? q.newEndDate : waits ? ahead(newEnd(project?.targetDate ?? null, q.deadlineDays)) : null;
  return {
    project: project?.name ?? null, hours: q.showHours && q.hours !== null ? Number(q.hours) : null, days: q.deadlineDays || null, endDate,
  };
}

/* ─────────────────────────── The request it answers ─────────────────────────── */

/** Preparing a change order is the decision that the request is outside the scope. One request has one at a time. */
export async function claimRequest(tx: DbOrTx, actor: Actor, seen: { id: string; version?: number }, projectId: string): Promise<void> {
  const requestId = seen.id;
  const [r] = await tx.select().from(clientRequests).where(eq(clientRequests.id, requestId)).for('update');
  if (!r || r.projectId !== projectId) throw err.validation('Request not found', { field: 'requestId' });
  if (r.status === 'change_order') throw err.domain('A change order was made for this request already', { code: 'in_change_order' });
  if (seen.version !== undefined && seen.version !== r.version) {
    const what = r.status === 'accepted' ? 'Since you read the client\'s request, somebody decided to do it without a change order'
      : `The client's request was ${r.status === 'declined' ? 'declined' : 'changed'} since you read it`;
    throw err.conflict(what, { version: r.version, status: r.status });
  }
  await tx.update(clientRequests).set({
    status: 'change_order', verdict: 'outside', verdictBy: 'person', decidedBy: actor.userId, checkedAt: r.checkedAt ?? new Date(),
    ...(r.verdict === 'outside' ? {} : { reason: null, problem: null }), turnId: null, turnLines: null,
  }).where(eq(clientRequests.id, requestId));
  await writeActivity(tx, {
    entityType: 'client_request', entityId: requestId, action: 'updated', before: { verdict: r.verdict, status: r.status }, after: { verdict: 'outside', status: 'change_order' },
    actorId: actor.userId, actorType: actor.actorType,
  });
  await publishRequest(tx, 'client_request.updated', r, actor);
}

/** Declined, expired or deleted: the request waits for another answer. */
export async function releaseRequest(tx: DbOrTx, q: Pick<QuoteRow, 'id' | 'requestId'>, by: By = null): Promise<void> {
  if (!q.requestId) return;
  const other = tx.select({ id: quotes.id }).from(quotes)
    .where(and(eq(quotes.requestId, q.requestId), ne(quotes.id, q.id), isNull(quotes.deletedAt), notInArray(quotes.status, ['declined', 'expired'])));
  const [row] = await tx.update(clientRequests).set({ status: 'open' })
    .where(and(eq(clientRequests.id, q.requestId), eq(clientRequests.status, 'change_order'), sql`not exists (${other})`)).returning();
  if (row) await publishRequest(tx, 'client_request.updated', row, by);
}

/* ─────────────────────────── Applying it ─────────────────────────── */

/** Why an accepted change order has not reached its project; null when it has, or is not accepted. */
export function notApplied(q: Pick<QuoteRow, 'kind' | 'status' | 'appliedAt' | 'companyId'>, project: Pick<typeof projects.$inferSelect, 'status' | 'deletedAt' | 'companyId'> | undefined): ChangeNotApplied | null {
  if (q.kind !== 'change_order' || q.status !== 'accepted' || q.appliedAt) return null;
  if (!project || project.deletedAt) return 'project_deleted';
  if (project.companyId !== q.companyId) return 'project_moved';
  return CLOSED.includes(project.status) ? 'project_closed' : 'failed';
}

/** Call in the transaction that accepts, with the quote locked and accepted. Does nothing for any other quote. */
export async function applyChangeOrder(tx: DbOrTx, quoteId: string, by: By): Promise<void> {
  try {
    await tx.transaction((sp) => apply(sp, quoteId, by));
  } catch (e) {
    logger.error({ err: e, quoteId }, 'accepted change order not applied to its project');
  }
}

/** Accepted ones that have not reached their project: it was closed, deleted or another client's then, or something failed. */
export async function sweepChangeOrders(): Promise<void> {
  const { db } = getDb();
  const waiting = await db.select({ id: quotes.id }).from(quotes).innerJoin(projects, and(eq(projects.id, quotes.projectId), eq(projects.companyId, quotes.companyId)))
    .where(and(eq(quotes.kind, 'change_order'), eq(quotes.status, 'accepted'), isNull(quotes.appliedAt), isNull(quotes.deletedAt), isNull(projects.deletedAt), notInArray(projects.status, CLOSED)))
    .orderBy(asc(quotes.acceptedAt)).limit(100);
  for (const { id } of waiting) {
    await db.transaction((tx) => apply(tx, id, null)).catch((e) => logger.error({ err: e, quoteId: id }, 'change order still not applied'));
  }
}

/** Two answered at once move one end: the second waits here, then reads where the first left it. In the order `apply` locks. */
export async function holdProjectEnd(tx: DbOrTx, q: QuoteRow): Promise<void> {
  if (q.kind !== 'change_order') return;
  await lockProjectScope(tx, q.projectId!);
  await tx.select({ id: projects.id }).from(projects).where(eq(projects.id, q.projectId!)).for('no key update');
}

async function apply(tx: DbOrTx, quoteId: string, by: By): Promise<void> {
  const [q] = await tx.select().from(quotes).where(eq(quotes.id, quoteId)).for('update');
  if (!q || q.kind !== 'change_order' || q.status !== 'accepted' || q.appliedAt || q.deletedAt) return;
  const scope = await lockProjectScope(tx, q.projectId!);
  const { item, task: own } = await requestsWork(tx, q);
  // As an edit of the project locks it: two changes accepted at once both move its end.
  const [project] = await tx.select().from(projects).where(eq(projects.id, q.projectId!)).for('no key update');
  if (!project || project.deletedAt || project.companyId !== q.companyId || CLOSED.includes(project.status)) return;
  const lines = await tx.select({ description: quoteItems.description, quantity: quoteItems.quantity }).from(quoteItems).where(eq(quoteItems.quoteId, q.id)).orderBy(asc(quoteItems.position));

  const actor = { actorId: by?.userId ?? null, actorType: by?.actorType ?? 'system' as const };
  const inHours = ((project.settings as { estimateUnit?: string } | null)?.estimateUnit ?? 'hours') === 'hours';
  const estimate = (hours: number | null | undefined) => (inHours && hours ? String(hours) : null);
  // With no tasks planned, what waits in the queue still becomes one: the client was told yes.
  const planned = q.tasks?.length || !item ? q.tasks ?? [] : [{ title: quoteLineTitle(lines[0]?.description ?? '') || item.title, hours: q.hours === null ? null : Number(q.hours) }];
  const [first, ...rest] = planned;
  const taskIds: string[] = [];

  if (own) {
    taskIds.push(own.id);
    const patch = first ? { title: first.title, ...(estimate(first.hours) ? { estimate: estimate(first.hours) } : {}) } : {};
    if (first) {
      await tx.update(tasks).set(patch).where(eq(tasks.id, own.id));
      await writeActivity(tx, { entityType: 'task', entityId: own.id, action: 'updated', before: oldValues(own, patch), after: patch, ...actor });
      await publishEvent(tx, { type: 'task.updated', aggregateType: 'task', aggregateId: own.id, payload: { ref: `${project.key}-${own.number}`, taskId: own.id, projectId: project.id } satisfies EventFieldValues<'task.updated'>, ...actor });
    }
  }
  const toMake = own ? rest : planned;
  if (toMake.length) {
    const statuses = await tx.select({ id: taskStatuses.id, isDefault: taskStatuses.isDefault }).from(taskStatuses).where(eq(taskStatuses.projectId, project.id)).orderBy(asc(taskStatuses.position));
    const statusId = (statuses.find((s) => s.isDefault) ?? statuses[0])!.id;
    const [creator] = await tx.select({ id: users.id }).from(users).where(and(eq(users.id, q.createdBy ?? ''), eq(users.actorType, 'user')));
    const [last] = await tx.select({ position: sql<string | null>`max(${tasks.position})` }).from(tasks).where(eq(tasks.projectId, project.id));
    let position = last?.position == null ? null : Number(last.position);
    const made: string[] = [];
    for (const [i, t] of toMake.entries()) {
      const id = ulid();
      position = appendPosition(position);
      const ofItem = i === 0 && item;
      const [row] = await tx.insert(tasks).values({
        id, projectId: project.id, number: 0, title: t.title, statusId, estimate: estimate(t.hours), position: String(position),
        description: ofItem ? intakeTaskDescription(item.description, (item.answers ?? []) as IntakeAnswer[]) : null,
        // An agent that prepared the change does not answer for the work: the project's lead does.
        createdBy: q.createdBy, reporterId: creator?.id ?? project.leadId,
      }).returning({ number: tasks.number });
      await publishEvent(tx, { type: 'task.created', aggregateType: 'task', aggregateId: id, payload: { ref: `${project.key}-${row!.number}`, taskId: id, projectId: project.id } satisfies EventFieldValues<'task.created'>, ...actor });
      await writeActivity(tx, { entityType: 'task', entityId: id, action: 'created', after: { title: t.title }, ...actor });
      if (ofItem) {
        // As when a person accepts it in the triage queue.
        await tx.update(intakeItems).set({ status: 'accepted', createdTaskId: id }).where(eq(intakeItems.id, item.id));
        await intakeDecided(tx, item.id, { taskId: id }, by);
        await tx.update(attachments).set({ entityType: 'task', entityId: id }).where(and(eq(attachments.entityType, 'intake_item'), eq(attachments.entityId, item.id)));
      }
      made.push(id);
    }
    await giveToSoloPerson(tx, made);
    taskIds.push(...made);
  }
  if (taskIds.length) await tx.insert(changeOrderTasks).values(taskIds.map((taskId) => ({ taskId, quoteId })));

  const to = newEnd(project.targetDate, q.deadlineDays);
  const movedEnd = to ? { from: project.targetDate!.slice(0, 10), to } : null;
  if (to) {
    await tx.update(projects).set({ targetDate: to }).where(eq(projects.id, project.id));
  }
  if (scope) {
    // Or the next request about the same thing would be compared with what was agreed before it.
    await addIncludedLine(tx, scope.id, agreedLaterLine({ number: q.number, language: q.language, items: lines.map((l) => ({ ...l, quantity: Number(l.quantity) })) }));
  }
  await writeActivity(tx, {
    entityType: 'project', entityId: project.id, action: 'change_order_accepted', before: to ? { targetDate: project.targetDate } : {},
    after: { changeOrder: q.number, ...(to ? { targetDate: to } : {}), ...(scope ? { fields: ['scope'] } : {}) }, ...actor,
  });
  await tx.update(quotes).set({ appliedAt: new Date(), movedEnd, newEndDate: ahead(to) }).where(eq(quotes.id, quoteId));
}

/** What the request already has in the project: its task, or the intake item still waiting for one. Locked. */
async function requestsWork(tx: DbOrTx, q: QuoteRow): Promise<{ item?: typeof intakeItems.$inferSelect; task?: typeof tasks.$inferSelect }> {
  const read = async () => (q.requestId ? (await tx.select().from(clientRequests).where(eq(clientRequests.id, q.requestId)))[0] : undefined);
  let request = await read();
  // A comment is on a task about something else.
  if (!request || !['task', 'intake'].includes(request.source) || request.projectId !== q.projectId) return {};
  if (request.source === 'intake' && !request.taskId) {
    const [item] = await tx.select().from(intakeItems).where(eq(intakeItems.id, request.sourceId)).for('update');
    if (item?.status === 'pending') return { item };
    request = await read();
  }
  if (!request?.taskId) return {};
  const [found] = await tx.select({ task: tasks }).from(tasks).innerJoin(taskStatuses, eq(taskStatuses.id, tasks.statusId))
    .where(and(
      eq(tasks.id, request.taskId), eq(tasks.projectId, q.projectId!), isNull(tasks.deletedAt), ne(taskStatuses.category, 'canceled'),
      sql`not exists (select 1 from ${changeOrderTasks} c where c.task_id = ${tasks.id})`,
    )).for('update', { of: tasks });
  return found ? { task: found.task } : {};
}

/* ─────────────────────────── The team's view ─────────────────────────── */

/** The tasks change orders brought that are still there. */
export async function changeTasks(quoteIds: readonly string[], db: DbOrTx = getDb().db) {
  if (!quoteIds.length) return [];
  const rows = await db.select({ quoteId: changeOrderTasks.quoteId, id: tasks.id, projectId: tasks.projectId, number: tasks.number, key: projects.key, title: tasks.title }).from(changeOrderTasks)
    .innerJoin(tasks, and(eq(tasks.id, changeOrderTasks.taskId), isNull(tasks.deletedAt))).innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(inArray(changeOrderTasks.quoteId, [...quoteIds])).orderBy(asc(tasks.number));
  return rows.map(({ number, key, ...t }) => ({ ...t, ref: `${key}-${number}` }));
}
