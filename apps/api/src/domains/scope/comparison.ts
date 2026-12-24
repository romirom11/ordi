/**
 * Comparing a client's request with the project's scope (plan 2026-12-24-005,
 * U3, R17-R20, KTD5): a text turn with no tools, whose answer is read under
 * the server's rules (scope-prompt.ts). It can change nothing but the verdict
 * of the request it was started for.
 *
 * It starts by itself when a request comes in, on the lead's monthly limit,
 * and by a click, on the clicking person's. The request is claimed first and
 * the turn carries the claim, so an answer finds its request whatever
 * happened in between, and one that was overtaken finds nothing.
 */
import { getDb, schema, eq, and, asc, desc, gt, isNull, isNotNull, lt, inArray, sql } from '@ordi/db';
import { ulid } from 'ulid';
import {
  SCOPE_VERDICT_SCHEMA, buildScopeCheckRules, buildScopeCheckTask, numberScopeLines, scopeVerdictWithoutTurn, type ScopeCheckInput, type ScopeRequestSource,
} from '@ordi/shared';
import type { Actor } from '../../context';
import { effectiveProjectRole, isGuest } from '../../core/access';
import { generateToken } from '../../lib/crypto';
import { ApiException, err } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { dropUnclaimedTextTurn, onTextTurnEnd, readTextTurn, startTextTurn, type TextTurnView } from '../assistant/service';
import { getRequest, judged, loadRequest, publishRequest, revisionsUsed, ruled, type RequestRow, type RequestView } from './requests';
import { comparingLead, readScope, type Scope } from './scope';

const { clientRequests, milestones, projects, scopeLines, scopes, tasks, taskStatuses, users, assistantConversations } = schema;

const HOOK = 'scope_check';
/** A project's comparisons that start by themselves in any 24 hours: a flooded form must not spend the lead's month. */
export const AUTO_PER_DAY = 10;
/** …and one request's, ever: a guest may rewrite a comment as often as they like. */
const AUTO_PER_REQUEST = 3;
const DAY_MS = 86_400_000;
/** A claim with no turn after this long lost its process in between. */
const CLAIM_LOST_MS = 5 * 60_000;
/** How often a request that changed under a comparison is read again. */
const TRIES = 3;

/** Where the project stands, from its milestones and tasks: enough to tell the sixth page from the fifth. */
async function projectState(projectId: string): Promise<string | null> {
  const { db } = getDb();
  const [stages, work] = await Promise.all([
    db.select({ name: milestones.name, done: milestones.done }).from(milestones).where(eq(milestones.projectId, projectId)).orderBy(asc(milestones.position)).limit(40),
    db.select({ title: tasks.title, category: taskStatuses.category }).from(tasks).innerJoin(taskStatuses, eq(taskStatuses.id, tasks.statusId))
      .where(and(eq(tasks.projectId, projectId), isNull(tasks.deletedAt), isNull(tasks.parentId), inArray(taskStatuses.category, ['done', 'in_progress'])))
      .orderBy(desc(tasks.updatedAt)).limit(60),
  ]);
  // Each list is cut to whole names, well under what the comparison takes.
  const list = (label: string, names: string[]): string[] => {
    const kept: string[] = [];
    let left = 600;
    for (const name of names) {
      const short = name.replace(/\s+/g, ' ').trim().slice(0, 120);
      if (!short || (left -= short.length + 2) < 0) break;
      kept.push(short);
    }
    return kept.length ? [`${label}: ${kept.join('; ')}.`] : [];
  };
  const of = (category: string) => work.filter((t) => t.category === category).map((t) => t.title);
  return [
    ...list('Done', [...stages.filter((m) => m.done).map((m) => m.name), ...of('done')]),
    ...list('In progress', of('in_progress')),
    ...list('Next', stages.filter((m) => !m.done).map((m) => m.name)),
  ].join('\n') || null;
}

async function checkInput(r: RequestRow, scope: Scope): Promise<ScopeCheckInput> {
  const { db } = getDb();
  const [[project], state, used, [on]] = await Promise.all([
    db.select({ name: projects.name }).from(projects).where(eq(projects.id, r.projectId)),
    projectState(r.projectId),
    revisionsUsed(db, r.projectId, r.id),
    r.source === 'comment' && r.taskId ? db.select({ title: tasks.title }).from(tasks).where(eq(tasks.id, r.taskId)) : [],
  ]);
  return {
    projectName: project?.name ?? '',
    context: [on ? `The comment is on the task: ${on.title.replace(/\s+/g, ' ').slice(0, 100)}.` : '', state ?? ''].filter(Boolean).join('\n') || null,
    lines: scope.lines, revisions: { included: scope.revisions, used },
    // A request that is only a title (a Slack line) is compared by it.
    request: { title: r.text.trim() ? r.title : '', text: r.text.trim() || r.title, source: r.source as ScopeRequestSource },
    mark: generateToken(24).replace(/[^A-Za-z0-9]/g, '').padEnd(16, '0'),
  };
}

/** changed: the request is not as it was read, and is worth another look. over_limit: nothing starts, and nobody is told off. */
type Claim = { id: string } | 'changed' | 'over_limit';

async function claim(r: RequestRow, scope: Scope, automatic: boolean): Promise<Claim> {
  return getDb().db.transaction(async (tx) => {
    await tx.select({ id: scopes.id }).from(scopes).where(eq(scopes.id, scope.id)).for('update');
    if (automatic) {
      const [day] = await tx.select({ n: sql<number>`coalesce(sum(${clientRequests.autoTurns}), 0)::int` }).from(clientRequests)
        .where(and(eq(clientRequests.projectId, r.projectId), gt(clientRequests.autoTurnAt, new Date(Date.now() - DAY_MS))));
      if (Number(day?.n ?? 0) >= AUTO_PER_DAY) return 'over_limit';
    }
    const id = ulid();
    const taken = await tx.update(clientRequests).set({
      turnId: id, turnLines: scope.lines, ...(automatic ? { autoTurns: sql`${clientRequests.autoTurns} + 1`, autoTurnAt: new Date() } : {}),
    }).where(and(
      // The version: neither the text nor a person's answer has changed since it was read.
      eq(clientRequests.id, r.id), eq(clientRequests.version, r.version), isNull(clientRequests.turnId),
    )).returning({ id: clientRequests.id });
    return taken.length ? { id } : 'changed';
  });
}

/** Puts back what a turn that never started took. */
async function release(claimId: string, automatic: boolean): Promise<void> {
  await getDb().db.update(clientRequests).set({
    turnId: null, turnLines: null, ...(automatic ? { autoTurns: sql`greatest(${clientRequests.autoTurns} - 1, 0)` } : {}),
  }).where(eq(clientRequests.turnId, claimId));
}

/** False when the request changed while it was being read. */
async function compare(actor: Actor, r: RequestRow, scope: Scope, automatic: boolean): Promise<boolean> {
  const { db } = getDb();
  const input = await checkInput(r, scope);
  const whole = scopeVerdictWithoutTurn(input);
  if (whole) {
    const [done] = await db.update(clientRequests).set({ ...ruled(whole, scope.lines), verdictBy: 'ai', decidedBy: null })
      .where(and(eq(clientRequests.id, r.id), eq(clientRequests.version, r.version))).returning();
    if (done) await publishRequest(db, 'client_request.updated', done);
    return !!done;
  }
  const claimed = await claim(r, scope, automatic);
  if (typeof claimed === 'string') return claimed !== 'changed';
  try {
    const turn = await startTextTurn(actor, {
      prompt: buildScopeCheckTask(input), systemAppend: buildScopeCheckRules({ language: actor.locale }), title: `Scope: ${input.projectName}`, answerSchema: SCOPE_VERDICT_SCHEMA,
      end: { hook: HOOK, ref: claimed.id },
    });
    // The sweep finds the turn by its own id; a quick answer has been stored already.
    await db.update(clientRequests).set({ turnId: turn.id }).where(eq(clientRequests.turnId, claimed.id));
  } catch (e) {
    await release(claimed.id, automatic);
    throw e;
  }
  // The chip says that it is being compared.
  await publishRequest(db, 'client_request.updated', r, automatic ? null : actor);
  return true;
}

/**
 * A request came in. It waits for a person instead when the project has
 * nothing to compare it with or has it switched off, when nobody leads the
 * project, or when the lead may not use the assistant or has used up their
 * month (R20).
 */
export async function compareReceived(requestId: string): Promise<void> {
  // Accepted into a task or moved in between, it is as new as before.
  for (let i = 0; i < TRIES; i++) if (await compareAsRead(requestId)) return;
}

async function compareAsRead(requestId: string): Promise<boolean> {
  const { db } = getDb();
  const [r] = await db.select().from(clientRequests).where(eq(clientRequests.id, requestId));
  if (!r || r.verdict !== null || r.turnId || r.status !== 'open' || r.autoTurns >= AUTO_PER_REQUEST) return true;
  const scope = await readScope(db, { projectId: r.projectId });
  if (!scope?.autoCheck || !numberScopeLines(scope.lines).length) return true;
  const lead = await comparingLead(r.projectId);
  if (!lead) return true;
  try {
    return await compare(lead, r, scope, true);
  } catch (e) {
    // The assistant is off, or the month is used up: the request waits for a click.
    if (!(e instanceof ApiException)) throw e;
    logger.info({ requestId, reason: e.message }, 'client request not compared by itself');
    return true;
  }
}

/** A person asks for the comparison: their own turn, so the route lets in nobody's token. */
export async function compareRequest(actor: Actor, id: string): Promise<RequestView> {
  for (let i = 0; i < TRIES; i++) {
    const r = await loadRequest(actor, id, 'member');
    if (r.verdictBy === 'person' || r.status !== 'open') throw err.domain('This request is decided already', { code: 'decided_by_person' });
    const scope = await readScope(getDb().db, { projectId: r.projectId });
    if (!scope || !numberScopeLines(scope.lines).length) throw err.domain('The project\'s scope has no lines to compare with', { code: 'no_scope' });
    if (r.turnId || await compare(actor, r, scope, false)) break;
  }
  return getRequest(actor, id);
}

/** What the comparison reads, for an agent that makes it itself (R22). */
export async function scopeCheckBrief(actor: Actor, id: string) {
  const r = await loadRequest(actor, id, 'member');
  const scope = await readScope(getDb().db, { projectId: r.projectId });
  if (!scope || !numberScopeLines(scope.lines).length) throw err.domain('The project\'s scope has no lines to compare with', { code: 'no_scope' });
  const input = await checkInput(r, scope);
  if (scopeVerdictWithoutTurn(input)) throw err.domain('This request is too long to be compared whole; a person reads it', { code: 'too_long' });
  return {
    requestId: r.id, version: r.version, rules: buildScopeCheckRules({ language: actor.locale }), task: buildScopeCheckTask(input),
    /** The lines by the numbers the task gives them. */
    lines: numberScopeLines(scope.lines).map((l) => ({ line: l.id, lineId: scope.lines[l.index]!.id })),
    decidedByPerson: r.verdictBy === 'person' || r.status !== 'open',
  };
}

/** The turn ended, however it ended: its verdict goes to the request that still waits for it. */
async function settle(turnRef: string, turn: TextTurnView): Promise<void> {
  if (turn.status === 'working' || turn.status === 'waiting') return;
  await getDb().db.transaction(async (tx) => {
    const [r] = await tx.select().from(clientRequests).where(inArray(clientRequests.turnId, [turnRef, turn.id])).for('update');
    // Overtaken: a person decided, or the client rewrote it.
    if (!r) return;
    const over = { turnId: null, turnLines: null };
    if (r.verdictBy === 'person' || r.status !== 'open') {
      await tx.update(clientRequests).set(over).where(eq(clientRequests.id, r.id));
    } else if (turn.status !== 'ready') {
      await tx.update(clientRequests).set({ ...over, ...(r.verdict ? {} : { problem: 'failed' }) }).where(eq(clientRequests.id, r.id));
    } else {
      const verdict = judged(turn.text, r.turnLines ?? [], r.source);
      // The line may be gone from the scope by now; its words stay.
      const [line] = verdict.lineId ? await tx.select({ id: scopeLines.id }).from(scopeLines).where(eq(scopeLines.id, verdict.lineId)).for('key share') : [];
      await tx.update(clientRequests).set({ ...verdict, lineId: line?.id ?? null, verdictBy: 'ai', decidedBy: null, ...over }).where(eq(clientRequests.id, r.id));
    }
    await publishRequest(tx, 'client_request.updated', r);
  });
}

/**
 * Comparisons whose end nobody heard, because the process stopped between the
 * turn and its request, and those whose turn nobody will run. Every minute.
 */
export async function sweepComparisons(now = new Date()): Promise<void> {
  const { db } = getDb();
  const waiting = await db.select({ turnId: clientRequests.turnId, conversation: assistantConversations.id, updatedAt: clientRequests.updatedAt }).from(clientRequests)
    .leftJoin(assistantConversations, eq(assistantConversations.id, clientRequests.turnId))
    .where(and(isNotNull(clientRequests.turnId), lt(clientRequests.updatedAt, new Date(now.getTime() - 60_000)))).limit(200);
  for (const w of waiting) {
    try {
      if (w.conversation) {
        await dropUnclaimedTextTurn(w.conversation, now);
        await settle(w.turnId!, await readTextTurn(w.conversation));
      } else if (w.updatedAt.getTime() < now.getTime() - CLAIM_LOST_MS) await release(w.turnId!, false);
    } catch (e) {
      logger.warn({ err: e, turnId: w.turnId }, 'scope comparison not settled');
    }
  }
}

onTextTurnEnd(HOOK, settle);
