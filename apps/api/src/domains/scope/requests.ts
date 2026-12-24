/**
 * What the client asked for (plan 2026-12-24-005, U3, R16-R21): one row per
 * record it came in, with the client's words as they were, what a comparison
 * said of them and what a person decided.
 *
 * All of it is the team's. A guest gets "not found", here and wherever else a
 * request could be read, so no other route may carry these rows.
 *
 * Locks are taken in one order: the project's scope, then the request.
 */
import { getDb, schema, eq, ne, gt, lte, and, or, asc, desc, isNull, inArray, sql, type Database } from '@ordi/db';
import { monotonicFactory } from 'ulid';
import {
  quoteLineTitle, docToText, intakeAnswerText, numberScopeLines, parseScopeVerdict, type ClientRequestInput, type IntakeAnswer, type RequestAnswer, type RequestDecision, type ScopeRequestSource,
  type ScopeVerdict, type ScopeVerdictKind,
} from '@ordi/shared';
import type { Actor } from '../../context';
import { assertProject, isGuest } from '../../core/access';
import { writeActivity } from '../../core/activity';
import { publishEvent } from '../../core/events';
import { assertVersion } from '../../core/locking';
import { err } from '../../lib/errors';
import { standing } from './rounds';

const { clientRequests, comments, intakeItems, projects, quotes, scopeLines, scopes, tasks, users } = schema;

type Tx = Pick<Database, 'select' | 'insert' | 'update' | 'delete' | 'execute'>;
export type RequestRow = typeof clientRequests.$inferSelect;
type By = Pick<Actor, 'userId' | 'actorType'> | null;

/** The most of a client's text that is kept; an intake request has the same limit. */
const TEXT_MAX = 20_000;
/** The list is read by id, newest first, so ids of one moment keep their order. */
const newId = monotonicFactory();

/** A project the actor works in, as somebody of the team. */
export async function assertTeam(actor: Actor, projectId: string, minRole: 'viewer' | 'member' = 'viewer') {
  if (isGuest(actor)) throw err.notFound('Not found');
  return assertProject(actor, projectId, minRole);
}

/* ─────────────────────────── Coming in ─────────────────────────── */

type RequestEvent = 'client_request.received' | 'client_request.updated';

export async function publishRequest(tx: Tx, type: RequestEvent, r: Pick<RequestRow, 'id' | 'projectId' | 'taskId'>, by: By = null): Promise<void> {
  // Ids only: the event goes to the stream and to webhooks.
  await publishEvent(tx, {
    type, aggregateType: 'client_request', aggregateId: r.id, payload: { requestId: r.id, projectId: r.projectId, taskId: r.taskId },
    actorId: by?.userId ?? null, actorType: by?.actorType ?? 'system',
  });
}

const hasScope = async (tx: Tx, projectId: string): Promise<boolean> =>
  (await tx.select({ id: scopes.id }).from(scopes).where(eq(scopes.projectId, projectId))).length > 0;

interface NewRequest {
  projectId: string;
  source: ScopeRequestSource;
  sourceId?: string;
  taskId?: string | null;
  title?: string;
  text: string;
  requester?: string | null;
}

/**
 * Stores the request with the record it came in, in the same transaction; a
 * record seen before keeps the one it has. `compare`: ordi may compare it by
 * itself, which spends a turn of the lead's (comparison.ts).
 */
async function insertRequests(tx: Tx, inputs: NewRequest[], opts: { compare: boolean; by?: By }): Promise<string[]> {
  const rows = await tx.insert(clientRequests).values(inputs.map((input) => {
    const id = newId();
    return { id, ...input, sourceId: input.sourceId ?? id, title: (input.title ?? '').slice(0, 500), text: input.text.slice(0, TEXT_MAX), createdBy: opts.by?.userId ?? null };
  })).onConflictDoNothing().returning();
  for (const row of rows) await publishRequest(tx, opts.compare ? 'client_request.received' : 'client_request.updated', row, opts.by);
  return rows.map((r) => r.id);
}

type IntakeRow = typeof intakeItems.$inferSelect;

function ofIntake(item: Pick<IntakeRow, 'id' | 'projectId' | 'title' | 'description' | 'answers' | 'requesterName' | 'requesterEmail' | 'createdTaskId'>): NewRequest {
  const answers = ((item.answers ?? []) as IntakeAnswer[]).map((a) => `${a.label}: ${intakeAnswerText(a)}`);
  return {
    projectId: item.projectId, source: 'intake', sourceId: item.id, taskId: item.createdTaskId, title: item.title,
    text: [item.description.trim(), ...answers].filter(Boolean).join('\n'), requester: item.requesterName ?? item.requesterEmail,
  };
}

/** Files a request from outside in the triage queue, and where the project has a scope, for comparison. */
export async function fileIntakeItem(values: typeof intakeItems.$inferInsert): Promise<void> {
  await getDb().db.transaction(async (tx) => {
    const [item] = await tx.insert(intakeItems).values(values).returning();
    if (await hasScope(tx, item!.projectId)) await insertRequests(tx, [ofIntake(item!)], { compare: true });
  });
}

const INTAKE_BATCH = 200;

/** A project just got its scope: what waits in its queue can be compared, when a person asks. */
export async function recordWaitingIntake(tx: Tx, projectId: string): Promise<void> {
  for (let after = ''; ;) {
    const waiting = await tx.select().from(intakeItems)
      .where(and(eq(intakeItems.projectId, projectId), eq(intakeItems.status, 'pending'), gt(intakeItems.id, after))).orderBy(asc(intakeItems.id)).limit(INTAKE_BATCH);
    if (waiting.length) await insertRequests(tx, waiting.map(ofIntake), { compare: false });
    if (waiting.length < INTAKE_BATCH) return;
    after = waiting.at(-1)!.id;
  }
}

/** The triage queue's decision: accepted, the request goes on with its task; declined, it is over, whatever was said of it before a change order. */
export async function intakeDecided(tx: Tx, itemId: string, outcome: { taskId: string } | 'declined', by: By): Promise<void> {
  const [row] = await tx.update(clientRequests)
    .set(outcome === 'declined' ? { status: 'declined' } : { taskId: outcome.taskId })
    .where(and(eq(clientRequests.source, 'intake'), eq(clientRequests.sourceId, itemId), outcome === 'declined' ? ne(clientRequests.status, 'change_order') : undefined)).returning();
  if (row) await publishRequest(tx, 'client_request.updated', row, by);
}

/** A comment by a guest of the project; whether it asks for anything is for the comparison to say. */
export async function guestCommented(tx: Tx, actor: Actor, comment: { id: string; body: unknown }, task: { id: string; projectId: string }): Promise<void> {
  if (!isGuest(actor)) return;
  const text = docToText(comment.body).trim();
  if (!text || !(await hasScope(tx, task.projectId))) return;
  await insertRequests(tx, [{ projectId: task.projectId, source: 'comment', sourceId: comment.id, taskId: task.id, text, requester: actor.name }], { compare: true, by: actor });
}

/** The guest rewrote it: another text, compared anew (R19), unless its fate is decided or it is a round that counts. */
export async function guestCommentEdited(tx: Tx, commentId: string, body: unknown): Promise<void> {
  const [row] = await tx.select().from(clientRequests).where(and(eq(clientRequests.source, 'comment'), eq(clientRequests.sourceId, commentId))).for('update');
  const text = docToText(body).trim().slice(0, TEXT_MAX);
  if (!row || !text || text === row.text || row.status !== 'open' || row.isRevision) return;
  await tx.update(clientRequests).set({ text, ...NOT_COMPARED }).where(eq(clientRequests.id, row.id));
  await publishRequest(tx, 'client_request.received', row);
}

/** A request nobody and nothing has judged. */
const NOT_COMPARED = {
  verdict: null, verdictBy: null, decidedBy: null, lineId: null, lineKind: null, lineText: null, reason: null, problem: null, checkedAt: null,
  isRevision: false, turnId: null, turnLines: null,
} as const;

/** In the app, not through a token: an agent compares by itself and never spends a turn for it (R22). */
const mayStartTurn = (actor: Actor): boolean => actor.actorType === 'user' && actor.tokenScopes === null;

/** Marks a task as the client's request (or takes the mark off), in the caller's transaction. Its text now is the client's text. */
export async function markTask(tx: Tx, actor: Actor, task: { id: string; projectId: string; title: string; description: unknown }, marked: boolean): Promise<void> {
  // A task made from an intake request has that one already.
  const [row] = await tx.select().from(clientRequests)
    .where(and(eq(clientRequests.taskId, task.id), inArray(clientRequests.source, ['task', 'intake']))).orderBy(asc(clientRequests.createdAt)).limit(1).for('update');
  if (!marked) {
    if (!row || row.verdict === 'not_a_request') return;
    assertNotInChangeOrder(row);
    await tx.update(clientRequests).set({ ...NOT_COMPARED, verdict: 'not_a_request', verdictBy: 'person', decidedBy: actor.userId, checkedAt: new Date() }).where(eq(clientRequests.id, row.id));
    await publishRequest(tx, 'client_request.updated', row, actor);
    return;
  }
  const said = { title: task.title.slice(0, 500), text: docToText(task.description).slice(0, TEXT_MAX) };
  const compare = mayStartTurn(actor);
  if (!row) {
    await insertRequests(tx, [{ projectId: task.projectId, source: 'task', sourceId: task.id, taskId: task.id, ...said }], { compare, by: actor });
  } else if (row.verdict === 'not_a_request') {
    await tx.update(clientRequests).set({ ...NOT_COMPARED, status: 'open', ...(row.source === 'task' ? said : {}) }).where(eq(clientRequests.id, row.id));
    await publishRequest(tx, compare ? 'client_request.received' : 'client_request.updated', row, actor);
  }
}

/** The task went to another project, and its requests with it: that project has another scope. */
export async function moveRequests(tx: Tx, oldTaskId: string, to: { taskId: string; projectId: string }): Promise<void> {
  const rows = await tx.select().from(clientRequests).where(eq(clientRequests.taskId, oldTaskId)).for('update');
  for (const row of rows) {
    // A change order was offered for the old project's money: it stays there.
    if (row.status === 'change_order') continue;
    const hidden = row.verdict === 'not_a_request';
    await tx.update(clientRequests).set({
      taskId: to.taskId, projectId: to.projectId, ...(row.source === 'task' ? { sourceId: to.taskId } : {}),
      ...(hidden ? {} : { ...NOT_COMPARED, ...(row.status === 'declined' ? {} : { status: 'open' }) }),
    }).where(eq(clientRequests.id, row.id));
    if (!hidden) await publishRequest(tx, 'client_request.received', { id: row.id, ...to });
  }
}

export async function createRequest(actor: Actor, projectId: string, input: ClientRequestInput) {
  await assertTeam(actor, projectId, 'member');
  const [id] = await getDb().db.transaction((tx) =>
    insertRequests(tx, [{ projectId, source: 'manual', ...input }], { compare: mayStartTurn(actor), by: actor }));
  return getRequest(actor, id!);
}

export async function setTaskRequest(actor: Actor, taskId: string, marked: boolean) {
  const { db } = getDb();
  const [task] = await db.select().from(tasks).where(and(eq(tasks.id, taskId), isNull(tasks.deletedAt)));
  if (!task) throw err.notFound('Task not found');
  await assertTeam(actor, task.projectId, 'member');
  await db.transaction((tx) => markTask(tx, actor, task, marked));
  return { data: await listRequests(actor, task.projectId, { taskId }) };
}

/* ─────────────────────────── Reading ─────────────────────────── */

export interface RequestView {
  id: string;
  projectId: string;
  source: ScopeRequestSource;
  /** The intake item or the comment it came in; null for a task's own and one written by hand. */
  sourceId: string | null;
  task: { id: string; ref: string; title: string } | null;
  title: string;
  text: string;
  requester: string | null;
  verdict: ScopeVerdictKind | null;
  verdictBy: 'ai' | 'person' | null;
  decidedBy: string | null;
  line: { id: string | null; kind: 'included' | 'excluded'; text: string } | null;
  reason: string | null;
  problem: string | null;
  isRevision: boolean;
  /** Which round of revisions it is, in the order people counted them; beyond the number agreed, its verdict is outside. */
  round: number | null;
  status: string;
  /** The latest change order made for it, a declined one too. */
  changeOrder: { id: string; number: string; status: string; title: string } | null;
  comparing: boolean;
  checkedAt: string | null;
  createdAt: string;
  version: number;
}

/** Gone with what it came in: a deleted comment, a deleted task that was marked. */
const LIVE = and(
  or(ne(clientRequests.source, 'comment'), sql`exists (select 1 from ${comments} c where c.id = ${clientRequests.sourceId} and c.deleted_at is null)`),
  or(ne(clientRequests.source, 'task'), isNull(tasks.deletedAt)),
);
/** What asks for nothing is kept, so it is not compared twice, and shown nowhere. */
const SHOWN = sql`${clientRequests.verdict} is distinct from 'not_a_request'`;

const NOW = standing(sql.raw('client_requests'));
/** It waits for a person: nobody has said yet, and it is not plainly in the scope. */
const TO_DECIDE = sql`${NOW.status} = 'open' and ${clientRequests.turnId} is null
  and case when ${clientRequests.verdictBy} = 'person' then ${NOW.verdict} = 'outside' else ${NOW.verdict} is distinct from 'inside' end`;

async function views(where: ReturnType<typeof and>, limit?: number): Promise<RequestView[]> {
  const query = getDb().db.select({
    r: clientRequests, number: tasks.number, taskTitle: tasks.title, taskDeleted: tasks.deletedAt, key: projects.key, decider: users.name, ...NOW,
  }).from(clientRequests)
    .innerJoin(projects, eq(projects.id, clientRequests.projectId))
    .leftJoin(tasks, eq(tasks.id, clientRequests.taskId))
    .leftJoin(users, eq(users.id, clientRequests.decidedBy))
    .where(where).orderBy(desc(clientRequests.id));
  const rows = await (limit ? query.limit(limit) : query);
  const changes = await changeOrdersOf(rows.map(({ r }) => r.id));
  return rows.map(({ r, ...x }) => ({
    id: r.id, projectId: r.projectId, source: r.source as ScopeRequestSource, sourceId: r.source === 'intake' || r.source === 'comment' ? r.sourceId : null,
    task: r.taskId && x.number !== null && !x.taskDeleted ? { id: r.taskId, ref: `${x.key}-${x.number}`, title: x.taskTitle! } : null,
    title: r.title, text: r.text, requester: r.requester,
    verdict: x.verdict as ScopeVerdictKind | null, verdictBy: r.verdictBy as 'ai' | 'person' | null, decidedBy: x.decider,
    line: r.lineText ? { id: r.lineId, kind: r.lineKind as 'included' | 'excluded', text: r.lineText } : null,
    reason: r.reason, problem: r.problem, isRevision: r.isRevision, round: x.round === null ? null : Number(x.round), status: x.status,
    changeOrder: changes.get(r.id) ?? null, comparing: r.turnId !== null,
    checkedAt: r.checkedAt?.toISOString() ?? null, createdAt: r.createdAt.toISOString(), version: r.version,
  }));
}

async function changeOrdersOf(requestIds: string[]): Promise<Map<string, NonNullable<RequestView['changeOrder']>>> {
  if (!requestIds.length) return new Map();
  // Oldest first, so that the last of a request's stays in the map.
  const rows = await getDb().db.select({
    requestId: quotes.requestId, id: quotes.id, number: quotes.number, status: quotes.status,
    line: sql<string | null>`(select i.description from quote_items i where i.quote_id = quotes.id order by i.position limit 1)`,
  }).from(quotes).where(and(inArray(quotes.requestId, requestIds), isNull(quotes.deletedAt))).orderBy(asc(quotes.id));
  return new Map(rows.map(({ requestId, line, ...q }) => [requestId!, { ...q, title: quoteLineTitle(line ?? '') }]));
}

export interface RequestFilter {
  taskId?: string;
  /** Those the triage queue holds. */
  inQueue?: boolean;
  toDecide?: boolean;
  status?: string;
  verdict?: string;
}

/** Newest first. `page`: one more than its limit, for the next cursor. */
export async function listRequests(actor: Actor, projectId: string, filter: RequestFilter = {}, page?: { limit: number; cursor: { id?: string } | null }): Promise<RequestView[]> {
  await assertTeam(actor, projectId);
  return views(and(
    eq(clientRequests.projectId, projectId), LIVE, SHOWN,
    filter.taskId ? eq(clientRequests.taskId, filter.taskId) : undefined,
    filter.inQueue ? sql`${clientRequests.source} = 'intake' and exists (select 1 from ${intakeItems} i where i.id = ${clientRequests.sourceId} and i.status = 'pending')` : undefined,
    filter.toDecide ? TO_DECIDE : undefined,
    filter.status ? sql`${NOW.status} = ${filter.status}` : undefined,
    filter.verdict === 'none' ? isNull(clientRequests.verdict) : filter.verdict ? sql`${NOW.verdict} = ${filter.verdict}` : undefined,
    page?.cursor?.id ? lte(clientRequests.id, page.cursor.id) : undefined,
  ), page && page.limit + 1);
}

export async function countToDecide(projectId: string): Promise<number> {
  const [row] = await getDb().db.select({ n: sql<number>`count(*)::int` }).from(clientRequests).leftJoin(tasks, eq(tasks.id, clientRequests.taskId))
    .where(and(eq(clientRequests.projectId, projectId), LIVE, SHOWN, TO_DECIDE));
  return Number(row?.n ?? 0);
}

/** The live request, for somebody of its project's team. */
export async function loadRequest(actor: Actor, id: string, minRole: 'viewer' | 'member' = 'viewer'): Promise<RequestRow> {
  if (isGuest(actor)) throw err.notFound('Request not found');
  const [found] = await getDb().db.select({ r: clientRequests }).from(clientRequests).leftJoin(tasks, eq(tasks.id, clientRequests.taskId))
    .where(and(eq(clientRequests.id, id), LIVE));
  if (!found) throw err.notFound('Request not found');
  await assertProject(actor, found.r.projectId, minRole);
  return found.r;
}

export async function getRequest(actor: Actor, id: string): Promise<RequestView> {
  await loadRequest(actor, id);
  return (await views(eq(clientRequests.id, id)))[0]!;
}

export async function revisionsUsed(db: Pick<Database, 'select'>, projectId: string, exceptId?: string): Promise<number> {
  const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(clientRequests)
    .where(and(eq(clientRequests.projectId, projectId), eq(clientRequests.isRevision, true), ne(clientRequests.status, 'declined'), exceptId ? ne(clientRequests.id, exceptId) : undefined));
  return Number(row?.n ?? 0);
}

/* ─────────────────────────── Deciding ─────────────────────────── */

function assertNotInChangeOrder(r: RequestRow): void {
  if (r.status === 'change_order') throw err.domain('A change order was made for this request; decide about that instead', { code: 'in_change_order' });
}

/** Of a comparison somebody or something made, under the rules the server holds (KD5). */
export const judged = (answer: string, lines: ComparedLine[], source: string) => ruled(parseScopeVerdict(answer, lines, source as ScopeRequestSource), lines);

export interface ComparedLine { id: string; kind: 'included' | 'excluded'; text: string }

/** A verdict as its request keeps it, the line in the words it had. */
export function ruled(v: ScopeVerdict, lines: ComparedLine[]) {
  const line = v.line ? lines[v.line.index]! : null;
  return {
    verdict: v.verdict, reason: v.reason || null, problem: v.problem,
    lineId: line?.id ?? null, lineKind: line?.kind ?? null, lineText: line?.text ?? null, checkedAt: new Date(),
  };
}

/**
 * A person says what a request is, or an agent what its comparison found. A
 * person's word replaces any verdict; an agent's never replaces a person's.
 */
export async function decideRequest(actor: Actor, id: string, input: RequestDecision): Promise<RequestView> {
  const seen = await loadRequest(actor, id, 'member');
  const { db } = getDb();
  await db.transaction(async (tx) => {
    // The scope first, so that the line it rests on is still there.
    const [scope] = await tx.select({ id: scopes.id }).from(scopes).where(eq(scopes.projectId, seen.projectId)).for('update');
    const [r] = await tx.select().from(clientRequests).where(eq(clientRequests.id, id)).for('update');
    if (!r || r.projectId !== seen.projectId) throw err.notFound('Request not found');
    assertVersion(r, input.version, r);
    assertNotInChangeOrder(r);
    const lines = scope ? await tx.select().from(scopeLines).where(eq(scopeLines.scopeId, scope.id)).orderBy(asc(scopeLines.position), asc(scopeLines.id)) as ComparedLine[] : [];
    const line = input.lineId ? lines.find((l) => l.id === input.lineId) : null;
    if (input.lineId && !line) throw err.conflict('That line is not in the scope any more: read the scope again');

    let set: Partial<typeof clientRequests.$inferInsert>;
    if (input.basis === 'comparison') {
      if (r.verdictBy === 'person' || r.status !== 'open') throw err.domain('A person has decided about this request already', { code: 'decided_by_person' });
      const number = line ? numberScopeLines(lines).find((l) => l.index === lines.indexOf(line))?.id ?? null : null;
      set = {
        ...judged(JSON.stringify({ asked: '', verdict: input.answer, line: number, reason: input.reason ?? '' }), lines, r.source),
        verdictBy: 'ai', decidedBy: actor.userId,
      };
    } else {
      set = input.answer ? {
        ...answered(input.answer, line ?? null), verdictBy: 'person', decidedBy: actor.userId, reason: input.reason ?? null, problem: null,
        // Said twice, a round keeps its place among the others.
        checkedAt: input.answer === 'revision' && r.isRevision ? r.checkedAt : new Date(),
      } : {};
      if (input.status) set.status = input.status;
    }
    // A comparison still running has nothing left to say.
    await tx.update(clientRequests).set({ ...set, turnId: null, turnLines: null }).where(eq(clientRequests.id, id));
    await writeActivity(tx, {
      entityType: 'client_request', entityId: id, action: 'updated',
      before: { verdict: r.verdict, isRevision: r.isRevision, status: r.status }, after: { verdict: set.verdict ?? r.verdict, isRevision: set.isRevision ?? r.isRevision, status: set.status ?? r.status },
      actorId: actor.userId, actorType: actor.actorType,
    });
    await publishRequest(tx, 'client_request.updated', r, actor);
  });
  return (await views(eq(clientRequests.id, id)))[0]!;
}

function answered(answer: RequestAnswer, line: { id: string; kind: string; text: string } | null) {
  const on = { lineId: line?.id ?? null, lineKind: line?.kind ?? null, lineText: line?.text ?? null, isRevision: false, status: 'open' };
  switch (answer) {
    // What was agreed will be done.
    case 'inside': return { ...on, verdict: 'inside', status: 'accepted' };
    // Whether it is one too many is read off the count (rounds.ts).
    case 'revision': return { ...on, verdict: 'inside', isRevision: true };
    // A comment that asks for nothing has no fate to follow.
    case 'not_a_request': return { ...on, verdict: 'not_a_request' };
    default: return { ...on, verdict: 'outside' };
  }
}
