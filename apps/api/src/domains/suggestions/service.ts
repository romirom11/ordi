/**
 * Reading and deciding suggestions (plan 2026-12-24-003, R1-R8, KTD5-KTD7).
 *
 * Every read holds the reader's access as it is now and looks at the fact
 * again: a card whose fact is gone closes on the way instead of waiting for
 * the next pass (AE2), and a card shows what is true now, not what was
 * stored. The words come from the check's describe(), in the reader's
 * language.
 *
 * Accepting locks the row, checks the fact, marks it accepted and only then
 * runs the action's MCP tool as the person, with the permissions of the
 * request that accepted. Two clicks run it once.
 */
import { createHash } from 'node:crypto';
import { getDb, schema, eq, and, desc, inArray, isNotNull, isNull, sql } from '@ordi/db';
import {
  MCP_SOMETIMES_APPROVAL_TOOLS, MCP_TOOLS, SUGGESTION_MORE_MAX, zonedInstant,
  type McpToolName, type SuggestionAcceptInput, type SuggestionActionView, type SuggestionEditInput, type SuggestionKindView, type SuggestionList,
  type SuggestionOutcome, type SuggestionSettings, type SuggestionSettingsPatch, type SuggestionSnooze, type SuggestionStatus,
  type SuggestionView, type SuggestionWorkspaceSettings, type SuggestionWorkspaceSettingsPatch,
} from '@ordi/shared';
import { toolErrorReason } from '@ordi/mcp/server';
import type { Actor } from '../../context';
import { ApiException, err } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { localDateKey, safeTimeZone } from '../../lib/timezone';
import { OUTCOME_UNKNOWN, runAsPerson, type PersonCallOutcome } from '../agents/run-as-person';
import { mayHave, projectVisibilities, projectsOf, type Needs } from './access';
import { isLink, type DescribeContext, type Description, type FieldValues, type SuggestionAction, type SuggestionCheck, type ToolAction } from './check';
import { CHECKS, checkOf } from './checks';
import { LIVE, byWeight, findMatches, givePlaces, holders, runSuggestions, stable, tellPeople, type Found, type SuggestionRow } from './engine';
import { checkRuns, mySettings, patchMySettings, patchWorkspaceSettings, workspaceRules } from './settings';
import { addDays } from './words';

const { suggestions } = schema;

const RESULT_MAX = 20_000;
const ERROR_MAX = 500;
/** An accepted call with no outcome after this long lost its process: it may have run. */
const OUTCOME_LOST_MS = 15 * 60_000;

const isLive = (row: Pick<SuggestionRow, 'status'>): boolean => LIVE.includes(row.status);

export function assertPerson(actor: Actor): void {
  if (actor.actorType !== 'user') throw err.forbidden('Suggestions are made to a person, not to an agent');
}

/* ─────────────────────────── What the reader may see ─────────────────────────── */

interface Shown {
  row: SuggestionRow;
  check: SuggestionCheck;
  text: Description;
}

const contextOf = (actor: Actor, now: Date): DescribeContext => {
  const timezone = safeTimeZone(actor.timezone);
  return { locale: actor.locale === 'uk' ? 'uk' : 'en', timezone, today: localDateKey(now, timezone) };
};

const needsOf = ({ row, check }: Pick<Shown, 'row' | 'check'>): Needs =>
  ({ permissions: row.permissions, projectId: row.projectId, projectRole: row.projectRole, alsoNames: check.projectsOf?.(row.facts) ?? [] });

/** The row as the fact stands now; what it needs of its reader comes with it. */
const asFound = (row: SuggestionRow, m: Found): SuggestionRow => ({
  ...row, facts: m.facts, fingerprint: m.fingerprint, projectId: m.needs.projectId, projectRole: m.needs.projectRole, permissions: [...m.needs.permissions],
});

function describe(check: SuggestionCheck, row: SuggestionRow, ctx: DescribeContext): Description | null {
  try {
    return check.describe(row.facts, ctx);
  } catch (e) {
    // Facts an older version of the check wrote: the next pass writes them again.
    logger.error({ err: e, kind: row.kind, suggestionId: row.id }, 'suggestion could not be described');
    return null;
  }
}

type Stored = Pick<Shown, 'row' | 'check'>;

/** The checks among the kinds of these rows that are on, for the workspace and for the person. */
async function checksOn(actor: Actor, rows: SuggestionRow[]): Promise<SuggestionCheck[]> {
  if (!rows.length) return [];
  const [ws, mine] = await Promise.all([workspaceRules(), mySettings(actor.userId)]);
  const on: SuggestionCheck[] = [];
  for (const kind of mine.enabled ? new Set(rows.map((r) => r.kind)) : []) {
    const check = checkOf(kind);
    if (check && !mine.off.includes(kind) && await checkRuns(check, ws)) on.push(check);
  }
  return on;
}

/** The ones the request's actor has the access for, as it is now. */
async function reachable(actor: Actor, rows: Stored[]): Promise<Stored[]> {
  const visibilities = await projectVisibilities(getDb().db, rows.flatMap((r) => projectsOf(needsOf(r))));
  return rows.filter((r) => mayHave(actor.access, needsOf(r), visibilities));
}

/**
 * Of the person's own rows, the ones they may see now. Open ones are looked
 * at again, one query per kind; those no longer true close here. A check that
 * throws hides nothing: its rows show as they were stored. `strict`, for what
 * leaves ordi: a check that throws is an error, and who each one is for is
 * worked out again, so a record's former owner gets nothing more about it.
 */
async function visible(actor: Actor, rows: SuggestionRow[], now: Date, strict = false): Promise<Shown[]> {
  const { db } = getDb();
  const current: Stored[] = [];
  const over: string[] = [];
  for (const check of await checksOn(actor, rows)) {
    const { kind } = check;
    const ofKind = rows.filter((r) => r.kind === kind);
    const live = ofKind.filter(isLive);
    const found = live.length
      ? await findMatches(check, { db, now, subjectIds: [...new Set(live.map((r) => r.subjectId))] })
        .catch((e: unknown) => { if (strict) throw e; logger.error({ err: e, kind }, 'suggestion check failed on a read'); return null; })
      : null;
    const holderOf = strict && found ? await holders(db, [...found.values()]) : null;
    for (const row of ofKind) {
      const m = found?.get(row.subjectKey);
      if (found && isLive(row) && !m) over.push(row.id);
      // The next pass hands it over.
      else if (holderOf && m && isLive(row) && holderOf(m) !== actor.userId) continue;
      else current.push({ row: m && isLive(row) ? asFound(row, m) : row, check });
    }
  }
  if (over.length) {
    const closed = await db.update(suggestions).set({ status: 'resolved' })
      .where(and(inArray(suggestions.id, over), inArray(suggestions.status, LIVE))).returning({ id: suggestions.id });
    // The badge counts stored rows: it has to hear that these are gone.
    if (closed.length) tellPeople([actor.userId]);
  }
  const ctx = contextOf(actor, now);
  return (await reachable(actor, current)).flatMap((c) => {
    const text = describe(c.check, c.row, ctx);
    return text ? [{ ...c, text }] : [];
  });
}

/* ─────────────────────────── The card ─────────────────────────── */

const valuesOf = (action: ToolAction, edits: Record<string, string> | undefined): FieldValues =>
  Object.fromEntries((action.fields ?? []).map((f) => [f.key, edits?.[f.key] ?? f.value]));

const revOf = (action: ToolAction, args: Record<string, unknown>): string =>
  createHash('sha256').update(stable([action.id, action.tool, args])).digest('hex').slice(0, 16);

/**
 * Whether accepting it waits for the person on a connection that asks before
 * irreversible actions. By the tool alone: edits can turn a harmless call of
 * it into one that waits, so a tool that waits for some calls waits for all.
 */
const needsApproval = (tool: McpToolName): boolean =>
  MCP_TOOLS[tool].kind === 'destructive' || (MCP_SOMETIMES_APPROVAL_TOOLS as readonly string[]).includes(tool);

function actionView(action: SuggestionAction, edits: Record<string, string> | undefined): SuggestionActionView {
  if (isLink(action)) {
    return { id: action.id, label: action.label, href: action.href, tool: null, fields: [], editFirst: false, submitLabel: null, copyField: null, preview: null, needsApproval: false, rev: null };
  }
  const values = valuesOf(action, edits);
  const args = action.args(values);
  return {
    id: action.id, label: action.label, href: null, tool: action.tool,
    fields: (action.fields ?? []).map((f) => ({
      key: f.key, kind: f.kind, label: f.label, value: values[f.key]!, edited: values[f.key] !== f.value, optional: f.optional === true, fillIn: f.fillIn ?? null,
    })),
    editFirst: action.editFirst === true, submitLabel: action.submitLabel ?? null, copyField: action.copyField ?? null, preview: action.preview?.(values) ?? null,
    needsApproval: needsApproval(action.tool), rev: revOf(action, args),
  };
}

function outcomeView(row: SuggestionRow, text: Description, now: Date): SuggestionOutcome | null {
  if (row.status !== 'accepted' || !row.decidedAt) return null;
  const at = row.decidedAt.toISOString();
  if (row.outcome !== 'done') {
    const lost = row.outcome === 'unknown' || now.getTime() - row.decidedAt.getTime() > OUTCOME_LOST_MS;
    return { state: lost ? 'unknown' : 'running', text: null, href: null, copy: null, at };
  }
  const action = text.actions.find((a) => a.id === row.action);
  let said: { text: string; href?: string; copy?: string } | undefined;
  if (action && !isLink(action)) {
    let result: unknown = row.result;
    try { result = JSON.parse(row.result ?? ''); } catch { /* the tool answered in plain text */ }
    try { said = action.done?.(result, valuesOf(action, row.edits[action.id])); } catch { /* an answer this version does not expect */ }
  }
  return { state: 'done', text: said?.text ?? null, href: said?.href ?? null, copy: said?.copy ?? null, at };
}

/** A closed one says what it was and what came of it, no more: who may read it changes, and its quotes and drafts are not a history. */
function toView({ row, check, text }: Shown, today: boolean, ctx: DescribeContext, now: Date): SuggestionView {
  const live = isLive(row);
  return {
    id: row.id, kind: row.kind, kindLabel: check.label[ctx.locale], status: row.status as SuggestionStatus,
    title: text.title, href: text.href, reasons: live ? [...text.reasons] : [], actions: live ? text.actions.map((a) => actionView(a, row.edits[a.id])) : [],
    today, seen: row.seenAt !== null, createdAt: row.createdAt.toISOString(),
    snoozedUntil: row.status === 'snoozed' ? row.snoozedUntil?.toISOString() ?? null : null,
    error: row.error, outcome: outcomeView(row, text, now),
    canUndo: row.status === 'snoozed' || row.status === 'dismissed',
  };
}

/* ─────────────────────────── Reading ─────────────────────────── */

/** The last day the person was given places on: Friday's stay through the weekend (R13). */
async function lastDay(userId: string): Promise<string | null> {
  const [row] = await getDb().db.select({ day: sql<string | null>`max(${suggestions.shownOn})` }).from(suggestions)
    .where(and(eq(suggestions.userId, userId), isNotNull(suggestions.shownOn)));
  return row?.day ?? null;
}

export async function listSuggestions(actor: Actor, now = new Date()): Promise<SuggestionList> {
  const [ws, mine, day] = await Promise.all([workspaceRules(), mySettings(actor.userId), lastDay(actor.userId)]);
  if (!ws.enabled || !mine.enabled) return { enabled: false, today: [], more: [], moreTotal: 0, unseen: 0 };
  // One nobody has been told of yet (found at night, or on a Saturday) is not here either.
  const rows = await getDb().db.select().from(suggestions)
    .where(and(eq(suggestions.userId, actor.userId), eq(suggestions.status, 'open'), isNotNull(suggestions.offeredAt)));
  const shown = (await visible(actor, rows, now)).sort((a, b) => byWeight(a.row, b.row));
  const ctx = contextOf(actor, now);
  const today = shown.filter((s) => day !== null && s.row.shownOn === day);
  const more = shown.filter((s) => day === null || s.row.shownOn !== day);
  return {
    enabled: true,
    today: today.map((s) => toView(s, true, ctx, now)),
    more: more.slice(0, SUGGESTION_MORE_MAX).map((s) => toView(s, false, ctx, now)),
    moreTotal: more.length,
    unseen: today.filter((s) => !s.row.seenAt).length,
  };
}

/**
 * Today's suggestions the person has not seen (KD6): the Inbox's number and
 * the launcher's dot. Every open client asks every minute, so it counts the
 * stored rows under the access check and runs no check: the passes keep the
 * rows right.
 */
export async function countUnseenSuggestions(actor: Actor): Promise<number> {
  const rows = await getDb().db.select().from(suggestions).where(and(
    eq(suggestions.userId, actor.userId), eq(suggestions.status, 'open'), isNull(suggestions.seenAt), isNotNull(suggestions.shownOn),
  ));
  if (!rows.length) return 0;
  const day = await lastDay(actor.userId);
  const today = rows.filter((r) => r.shownOn === day);
  const checks = await checksOn(actor, today);
  return (await reachable(actor, today.flatMap((row) => { const check = checks.find((c) => c.kind === row.kind); return check ? [{ row, check }] : []; }))).length;
}

async function myRow(actor: Actor, id: string): Promise<SuggestionRow> {
  const [row] = await getDb().db.select().from(suggestions).where(and(eq(suggestions.id, id), eq(suggestions.userId, actor.userId)));
  if (!row) throw err.notFound('Suggestion not found');
  return row;
}

/** One of the person's own, whatever its status, as long as they may still see what it names. */
async function readable(actor: Actor, id: string, now: Date, strict = false): Promise<Shown> {
  const [shown] = await visible(actor, [await myRow(actor, id)], now, strict);
  if (shown) return shown;
  // It may just have closed: say so rather than "not found".
  const row = await myRow(actor, id);
  const [closed] = row.status === 'resolved' ? await visible(actor, [row], now) : [];
  if (!closed) throw err.notFound('Suggestion not found');
  return closed;
}

export async function getSuggestion(actor: Actor, id: string, now = new Date()): Promise<SuggestionView> {
  const [shown, day] = await Promise.all([readable(actor, id, now), lastDay(actor.userId)]);
  return toView(shown, shown.row.status === 'open' && shown.row.shownOn !== null && shown.row.shownOn === day, contextOf(actor, now), now);
}

/** One of the person's own for a messenger (plan 2026-12-24-006, R19): the card, with what its buttons have to hold on to. */
export interface OwnSuggestion {
  view: SuggestionView;
  /** What would be news about it: another one means it is not what was shown. */
  news: string;
  /** Everything it needs of its reader. */
  permissions: readonly string[];
  /** The day it last had a place on. */
  shownOn: string | null;
  /** The arguments each action would run its tool with, by the action's id. */
  calls: Record<string, Record<string, unknown>>;
  /** Everything the card said, or would have, on that day of the person's: the same for as long as only days pass. */
  saidOn(day: string): string;
}

/** Null when the person may not see it now: gone, access lost, its kind switched off, or somebody else's since. Throws when its check does. */
export async function ownSuggestion(actor: Actor, id: string, now = new Date()): Promise<OwnSuggestion | null> {
  const shown = await readable(actor, id, now, true).catch((e: unknown) => { if (e instanceof ApiException && e.code === 'not_found') return null; throw e; });
  if (!shown) return null;
  const { row, check, text } = shown;
  const ctx = contextOf(actor, now);
  return {
    view: toView(shown, false, ctx, now), news: row.fingerprint, permissions: row.permissions, shownOn: row.shownOn,
    calls: Object.fromEntries(text.actions.flatMap((a) => (isLink(a) ? [] : [[a.id, a.args(valuesOf(a, row.edits[a.id]))]]))),
    saidOn: (day) => {
      const then = describe(check, row, { ...ctx, today: day });
      return stable(then && [then.title, then.href, then.reasons, then.actions.map((a) => { const { rev: _rev, ...said } = actionView(a, row.edits[a.id]); return said; })]);
    },
  };
}

export async function markSeen(actor: Pick<Actor, 'userId'>, ids: string[], now = new Date()): Promise<void> {
  const done = await getDb().db.update(suggestions).set({ seenAt: now })
    .where(and(inArray(suggestions.id, ids), eq(suggestions.userId, actor.userId), isNull(suggestions.seenAt))).returning({ id: suggestions.id });
  if (done.length) tellPeople([actor.userId]);
}

/* ─────────────────────────── Deciding ─────────────────────────── */

function toolAction(text: Description, id: string | undefined): ToolAction {
  const action = id ? text.actions.find((a) => a.id === id) : text.actions.find((a) => !isLink(a));
  if (!action) throw err.validation(id ? `This suggestion has no action "${id}"` : 'This suggestion has nothing to run, only a page to open', { field: 'action' });
  if (isLink(action)) throw err.validation(`"${action.label}" only opens a page: ${action.href}`, { field: 'action' });
  return action;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The person's changes on top of the saved ones, each checked against the action's own fields (KTD7). */
function withEdits(action: ToolAction, saved: Record<string, string> | undefined, edits: Record<string, string | null> | undefined): Record<string, string> {
  const fields = new Map((action.fields ?? []).map((f) => [f.key, f]));
  const next = Object.fromEntries(Object.entries(saved ?? {}).filter(([key]) => fields.has(key)));
  for (const [key, raw] of Object.entries(edits ?? {})) {
    const field = fields.get(key);
    if (!field) throw err.validation(`"${key}" cannot be changed here. What can: ${[...fields.keys()].join(', ') || 'nothing'}`, { field: key });
    if (raw === null) { delete next[key]; continue; }
    const value = field.kind === 'long_text' ? raw.trim() : raw.replace(/\s+/g, ' ').trim();
    if (!value && !field.optional) throw err.validation(`${field.label}: cannot be empty`, { field: key });
    if (value && field.kind === 'date' && (!DAY.test(value) || Number.isNaN(Date.parse(value)))) throw err.validation(`${field.label}: a date as YYYY-MM-DD`, { field: key });
    if (field.kind === 'text' && value.length > 500) throw err.validation(`${field.label}: at most 500 characters`, { field: key });
    if (value === field.value) delete next[key]; else next[key] = value;
  }
  return next;
}

/** An action as accepting it with these changes would run it; refuses what accepting would refuse. */
export async function suggestionIfAccepted(actor: Actor, id: string, actionId: string, edits: Record<string, string | null> | undefined, now = new Date()): Promise<{ action: SuggestionActionView }> {
  const { row, text } = await readable(actor, id, now);
  if (!isLive(row)) throw err.domain('This suggestion is already decided');
  const action = toolAction(text, actionId);
  return { action: actionView(action, withEdits(action, row.edits[action.id], edits)) };
}

/** Saves the draft: what accepting will use, here and for the assistant alike. */
export async function editSuggestion(actor: Actor, id: string, input: SuggestionEditInput, now = new Date()): Promise<SuggestionView> {
  const shown = await readable(actor, id, now);
  if (!isLive(shown.row)) throw err.domain('This suggestion is already decided');
  const action = toolAction(shown.text, input.action);
  if (input.rev && input.rev !== revOf(action, action.args(valuesOf(action, shown.row.edits[action.id])))) {
    throw err.conflict('This suggestion has changed since you read it', await getSuggestion(actor, id, now));
  }
  const edits = { ...shown.row.edits, [action.id]: withEdits(action, shown.row.edits[action.id], input.edits) };
  await getDb().db.update(suggestions).set({ edits }).where(and(eq(suggestions.id, id), inArray(suggestions.status, LIVE)));
  tellPeople([actor.userId]);
  return getSuggestion(actor, id, now);
}

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** What came of the call. A failure leaves the suggestion open with the reason (R4). */
async function recordOutcome(row: Pick<SuggestionRow, 'id' | 'userId'>, outcome: PersonCallOutcome): Promise<void> {
  const { db } = getDb();
  const mine = and(eq(suggestions.id, row.id), eq(suggestions.status, 'accepted'), sql`coalesce(${suggestions.outcome}, 'unknown') = 'unknown'`);
  if (outcome.ok) {
    await db.update(suggestions).set({ outcome: 'done', result: clip(outcome.text, RESULT_MAX), error: null }).where(mine);
  } else if (outcome.unknown) {
    await db.update(suggestions).set({ outcome: 'unknown', error: OUTCOME_UNKNOWN }).where(mine);
  } else {
    const error = clip(toolErrorReason(outcome.text), ERROR_MAX);
    await db.update(suggestions).set({ status: 'open', decidedAt: null, action: null, outcome: null, error }).where(mine)
      // Meanwhile the fact changed and a new suggestion took its place: this one has nothing to go back to.
      .catch(() => db.update(suggestions).set({ status: 'resolved', error }).where(mine));
  }
  tellPeople([row.userId]);
}

/**
 * `strict`: asked with a button that was made earlier, away from the app. Under
 * the lock it has to be open still, so that putting it off a moment ago wins,
 * and still this person's.
 */
export async function acceptSuggestion(actor: Actor, id: string, input: SuggestionAcceptInput, now = new Date(), opts: { strict?: boolean } = {}): Promise<SuggestionView> {
  if (actor.readOnly) throw err.forbidden('Read-only token');
  // Access, switches and modules as they are now; the fact and the decision are settled under the lock below.
  const before = await readable(actor, id, now);
  const ctx = contextOf(actor, now);
  const { db } = getDb();
  const settled = await db.transaction(async (tx) => {
    const [row] = await tx.select().from(suggestions).where(and(eq(suggestions.id, id), eq(suggestions.userId, actor.userId))).for('update');
    if (!row) throw err.notFound('Suggestion not found');
    if (row.status === 'resolved') return { state: 'over' as const };
    if (!isLive(row) || (opts.strict && row.status !== 'open')) return { state: 'decided' as const };
    const m = (await findMatches(before.check, { db: tx, now, subjectIds: [row.subjectId] })).get(row.subjectKey);
    if (!m) {
      await tx.update(suggestions).set({ status: 'resolved' }).where(eq(suggestions.id, id));
      return { state: 'over' as const };
    }
    const fresh = asFound(row, m);
    if (!mayHave(actor.access, m.needs, await projectVisibilities(tx, projectsOf(m.needs)))) throw err.notFound('Suggestion not found');
    if (opts.strict && (await holders(tx, [m]))(m) !== actor.userId) throw err.notFound('Suggestion not found');
    const action = toolAction(before.check.describe(fresh.facts, ctx), input.action);
    if (input.rev !== revOf(action, action.args(valuesOf(action, row.edits[action.id])))) return { state: 'changed' as const };
    const mine = withEdits(action, row.edits[action.id], input.edits);
    const values = valuesOf(action, mine);
    const unwritten = action.fields?.find((f) => f.fillIn && values[f.key]!.includes(f.fillIn));
    if (unwritten) throw err.validation(`${unwritten.label}: write what "[${unwritten.fillIn}]" stands for first`, { field: unwritten.key });
    const args = action.args(values);
    await tx.update(suggestions).set({
      status: 'accepted', decidedAt: now, action: action.id, outcome: null, result: null, error: null, snoozedUntil: null,
      facts: fresh.facts, permissions: fresh.permissions, fingerprint: fresh.fingerprint, edits: { ...row.edits, [action.id]: mine }, seenAt: row.seenAt ?? now,
    }).where(eq(suggestions.id, id));
    return { state: 'run' as const, row: { id, userId: row.userId }, tool: action.tool, args };
  });
  if (settled.state === 'decided') throw err.domain('This suggestion is already decided');
  if (settled.state === 'changed') throw err.conflict('This suggestion has changed since you read it', await getSuggestion(actor, id, now));
  if (settled.state === 'run') {
    const { row } = settled;
    const outcome = await runAsPerson(actor, {
      name: `accepted suggestion ${id}`, purpose: 'suggestion', tool: settled.tool, arguments: settled.args,
      // The request's own permissions, not the role's: a narrow token stays narrow.
      scopes: [...actor.access.permissions], runId: actor.runId ?? null,
    }, (late) => recordOutcome(row, late)).catch((e: unknown) => ({ ok: false, text: e instanceof Error ? e.message : String(e) }));
    await recordOutcome(row, outcome);
  } else tellPeople([actor.userId]);
  return getSuggestion(actor, id, now);
}

/** The local midnight it comes back at, to compete in that day's places. */
function snoozeUntil(until: SuggestionSnooze, ctx: DescribeContext): Date {
  const weekday = new Date(`${ctx.today}T00:00:00Z`).getUTCDay() || 7;
  const days = until === 'tomorrow' ? 1 : until === 'in_3_days' ? 3 : 8 - weekday;
  return zonedInstant(addDays(ctx.today, days), '00:00', ctx.timezone);
}

async function decide(actor: Actor, id: string, now: Date, set: Partial<SuggestionRow>): Promise<SuggestionView> {
  const { row } = await readable(actor, id, now);
  // Closed by itself meanwhile: nothing to put off or dismiss.
  if (isLive(row)) {
    await getDb().db.update(suggestions)
      // With the fingerprint the person was looking at, so what they saw is what stays silent; and what these facts take to read.
      .set({ ...set, fingerprint: row.fingerprint, facts: row.facts, permissions: row.permissions, seenAt: row.seenAt ?? now, error: null })
      .where(and(eq(suggestions.id, id), inArray(suggestions.status, LIVE)));
    tellPeople([actor.userId]);
  } else if (row.status !== 'resolved' && row.status !== set.status) throw err.domain('This suggestion is already decided');
  return getSuggestion(actor, id, now);
}

export function snoozeSuggestion(actor: Actor, id: string, until: SuggestionSnooze, now = new Date()): Promise<SuggestionView> {
  return decide(actor, id, now, { status: 'snoozed', snoozedUntil: snoozeUntil(until, contextOf(actor, now)), shownDays: 0 });
}

export function dismissSuggestion(actor: Actor, id: string, now = new Date()): Promise<SuggestionView> {
  return decide(actor, id, now, { status: 'dismissed', decidedAt: now, snoozedUntil: null });
}

/** Takes back a "later" or a "not needed". What ran cannot be taken back here. */
export async function reopenSuggestion(actor: Actor, id: string, now = new Date()): Promise<SuggestionView> {
  const { row } = await readable(actor, id, now);
  if (row.status === 'accepted') throw err.domain('What was done cannot be taken back here');
  if (row.status === 'snoozed' || row.status === 'dismissed') {
    await getDb().db.update(suggestions).set({ status: 'open', decidedAt: null, snoozedUntil: null })
      .where(and(eq(suggestions.id, id), inArray(suggestions.status, ['snoozed', 'dismissed'])))
      .catch(() => { throw err.domain('There is a newer suggestion about the same thing'); });
    tellPeople([actor.userId]);
  }
  return getSuggestion(actor, id, now);
}

/* ─────────────────────────── Settings ─────────────────────────── */

/** The kinds with their switches: for the person, those their role could ever get; `all` is for the workspace's settings. */
export async function listKinds(actor: Actor, all: boolean): Promise<SuggestionKindView[]> {
  const [ws, mine] = await Promise.all([workspaceRules(), mySettings(actor.userId)]);
  const locale = contextOf(actor, new Date()).locale;
  const out: SuggestionKindView[] = [];
  for (const check of CHECKS) {
    if (!(await checkRuns(check, { enabled: true, off: [] }))) continue;
    if (!all && !check.permissions.every((p) => actor.access.permissions.has(p))) continue;
    out.push({ kind: check.kind, label: check.label[locale], hint: check.hint[locale], workspaceEnabled: !ws.off.includes(check.kind), enabled: !mine.off.includes(check.kind) });
  }
  return out;
}

export async function suggestionSettings(actor: Actor): Promise<{ mine: SuggestionSettings; workspace: SuggestionWorkspaceSettings }> {
  const [{ enabled, off }, mine] = await Promise.all([workspaceRules(), mySettings(actor.userId)]);
  return { mine, workspace: { enabled, off } };
}

export async function updateMySettings(actor: Actor, patch: SuggestionSettingsPatch, now = new Date()): Promise<SuggestionSettings> {
  const next = await patchMySettings(actor.userId, patch);
  // A higher limit or longer hours count today.
  await givePlaces(now, [actor.userId]);
  tellPeople([actor.userId]);
  return next;
}

export async function updateWorkspaceSettings(actor: Actor, patch: SuggestionWorkspaceSettingsPatch, now = new Date()): Promise<SuggestionWorkspaceSettings> {
  const next = await patchWorkspaceSettings(patch);
  // Switched on: look now rather than within the hour.
  if (patch.enabled || Object.values(patch.kinds ?? {}).some(Boolean)) await runSuggestions(now);
  const holders = await getDb().db.selectDistinct({ id: suggestions.userId }).from(suggestions).where(inArray(suggestions.status, LIVE)).orderBy(desc(suggestions.userId));
  tellPeople([actor.userId, ...holders.map((h) => h.id)]);
  return next;
}
