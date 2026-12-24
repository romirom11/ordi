/**
 * The suggestions engine (plan 2026-12-24-003, KTD3, KTD4). Two steps:
 *
 * - a pass runs one check and brings its rows in line with what is true now:
 *   new matches are stored for the first person who may have them, open ones
 *   get the current facts, the ones no longer true close, and what a person
 *   decided stays silent until its fingerprint changes;
 * - places are then given out from the stored rows: on a working day, within
 *   the person's hours, up to their limit.
 *
 * Both run hourly (workers/index.ts) and shortly after an event a check
 * names. Both are idempotent and take an advisory lock, so any number of
 * workers may run them. Nothing here knows a check by name.
 */
import { getDb, schema, eq, ne, and, or, inArray, isNotNull, lt, sql } from '@ordi/db';
import { ulid } from 'ulid';
import { SUGGESTION_KIND_LIMIT, type DomainEvent } from '@ordi/shared';
import { broadcaster } from '../../core/events';
import { logger } from '../../lib/logger';
import { localDateKey, localHour, safeTimeZone } from '../../lib/timezone';
import { env } from '../../env';
import { mayHave, peopleAccess, projectVisibilities, projectsOf, type Needs } from './access';
import type { CheckReader, FindInput, Match, SuggestionCheck } from './check';
import { CHECKS, checkOf } from './checks';
import { checkRuns, personSettings, workspaceRules, type WorkspaceRules } from './settings';

const { suggestions, users, messengerMessages, messengerLinks } = schema;

export type SuggestionRow = typeof suggestions.$inferSelect;
export const LIVE = ['open', 'snoozed'];
const DECIDED = ['accepted', 'dismissed'];
/** A closed-by-itself row has nothing left to silence: it is deleted after this long. */
const RESOLVED_KEEP_DAYS = 30;
/** Events of one burst (an import, a bulk edit) make one pass. */
const EVENT_DELAY_MS = 3_000;

/** A match with its defaults filled in and its facts as they read back from the database. */
export interface Found {
  subjectType: string;
  subjectId: string;
  subjectKey: string;
  needs: Needs;
  people: readonly (string | null | undefined)[];
  facts: Record<string, unknown>;
  fingerprint: string;
  score: number;
}

/** Who a match is for now: the first of its people who is active and has the access. */
export async function holders(db: CheckReader, matches: readonly Found[]): Promise<(m: Found) => string | null> {
  const people = await peopleAccess(db, matches.flatMap((m) => m.people));
  const visibilities = await projectVisibilities(db, matches.flatMap((m) => projectsOf(m.needs)));
  return (m) => m.people.find((id): id is string => !!id && people.has(id) && mayHave(people.get(id)!, m.needs, visibilities)) ?? null;
}

export async function findMatches(check: SuggestionCheck, input: FindInput): Promise<Map<string, Found>> {
  const out = new Map<string, Found>();
  for (const m of await check.find(input) as Match<Record<string, unknown>>[]) {
    const subjectKey = m.subjectKey ?? m.subjectId;
    const facts = JSON.parse(JSON.stringify(m.facts)) as Record<string, unknown>;
    out.set(subjectKey, {
      subjectType: m.subjectType, subjectId: m.subjectId, subjectKey, people: m.people, fingerprint: m.fingerprint, score: Math.round(m.score),
      needs: { permissions: [...new Set([...check.permissions, ...(m.permissions ?? [])])], projectId: m.projectId ?? null, projectRole: m.projectRole ?? 'viewer', alsoNames: check.projectsOf?.(facts) ?? [] },
      facts,
    });
  }
  return out;
}

/** JSON with its keys in order: jsonb does not keep the order it was given. */
export function stable(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) => (v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v)) ?? 'null';
}

/** Ids of nothing: whoever hears it reads their own list again. */
export function tellPeople(userIds: Iterable<string>): void {
  const userScope = [...new Set(userIds)];
  if (userScope.length) broadcaster.broadcast({ event: 'suggestion.updated', data: {}, userScope });
}

export interface PassResult {
  /** Whose shown suggestions changed: closed, or handed to somebody else. */
  told: Set<string>;
  /** Who has something to compete for a place with. */
  waiting: Set<string>;
}

/**
 * One check, one transaction. A find() that throws rolls it back and changes
 * nothing: a failed query must not read as "nothing found" and close
 * everything.
 */
export async function runCheckPass(check: SuggestionCheck, input: { now: Date; subjectIds?: readonly string[] }): Promise<PassResult> {
  const { db } = getDb();
  const result: PassResult = { told: new Set(), waiting: new Set() };
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`suggestions:${check.kind}`}))`);
    const matches = await findMatches(check, { db: tx, ...input });
    const live = await tx.select().from(suggestions).where(and(
      eq(suggestions.kind, check.kind), inArray(suggestions.status, LIVE),
      input.subjectIds ? inArray(suggestions.subjectId, [...input.subjectIds]) : undefined,
    ));
    const rowOf = new Map(live.map((r) => [r.subjectKey, r]));

    const holderOf = await holders(tx, [...matches.values()]);

    const fresh = [...matches.values()].filter((m) => !rowOf.has(m.subjectKey));
    const silent = new Set(fresh.length ? (await tx.select({ key: suggestions.subjectKey, fingerprint: suggestions.fingerprint }).from(suggestions).where(and(
      eq(suggestions.kind, check.kind), inArray(suggestions.status, DECIDED), inArray(suggestions.subjectKey, fresh.map((m) => m.subjectKey)),
    ))).map((r) => stable([r.key, r.fingerprint])) : []);

    const added = fresh.flatMap((m) => {
      const userId = holderOf(m);
      if (!userId || silent.has(stable([m.subjectKey, m.fingerprint]))) return [];
      result.waiting.add(userId);
      return [{
        id: ulid(), kind: check.kind, subjectType: m.subjectType, subjectId: m.subjectId, subjectKey: m.subjectKey, userId,
        projectId: m.needs.projectId, projectRole: m.needs.projectRole, permissions: [...m.needs.permissions],
        facts: m.facts, fingerprint: m.fingerprint, score: m.score,
      }];
    });
    for (let i = 0; i < added.length; i += 500) await tx.insert(suggestions).values(added.slice(i, i + 500)).onConflictDoNothing();

    const over: string[] = [];
    for (const row of live) {
      const m = matches.get(row.subjectKey);
      const userId = m ? holderOf(m) : null;
      // No longer true, or nobody left who may have it: it closes, a snoozed one too (R10).
      if (!m || !userId) {
        over.push(row.id);
        if (row.offeredAt) result.told.add(row.userId);
        continue;
      }
      const now = {
        projectId: m.needs.projectId, projectRole: m.needs.projectRole, permissions: [...m.needs.permissions],
        facts: m.facts, fingerprint: m.fingerprint, score: m.score,
      };
      const moved = userId !== row.userId;
      if (!moved && stable(now) === stable({
        projectId: row.projectId, projectRole: row.projectRole, permissions: row.permissions, facts: row.facts, fingerprint: row.fingerprint, score: row.score,
      })) continue;
      // Handed to somebody else (a new owner), it starts over for them: their day, their draft.
      const start = { userId, status: 'open', edits: {}, shownOn: null, shownDays: 0, offeredAt: null, seenAt: null, snoozedUntil: null, error: null };
      const done = await tx.update(suggestions).set({ ...now, ...(moved ? start : {}) })
        .where(and(eq(suggestions.id, row.id), inArray(suggestions.status, LIVE))).returning({ id: suggestions.id });
      if (done.length && moved) { result.told.add(row.userId); result.waiting.add(userId); }
    }
    if (over.length) await tx.update(suggestions).set({ status: 'resolved' }).where(and(inArray(suggestions.id, over), inArray(suggestions.status, LIVE)));
  });
  return result;
}

/* ─────────────────────────── Places (KD5, R12, R13) ─────────────────────────── */

/** What it is worth today: one left undecided for days loses weight; one put off until now was asked for. */
export function weight(row: Pick<SuggestionRow, 'score' | 'shownDays' | 'snoozedUntil'>): number {
  if (row.snoozedUntil && row.shownDays === 0) return 100 + row.score;
  return row.score / (1 + Math.max(0, row.shownDays - 2));
}

export const byWeight = (a: SuggestionRow, b: SuggestionRow): number => weight(b) - weight(a) || (a.id < b.id ? -1 : 1);

/** 1 Monday … 7 Sunday. */
const weekday = (day: string): number => new Date(`${day}T00:00:00Z`).getUTCDay() || 7;

/** The person's day while places are given out in it: a working day, within their hours. Null outside of those. */
export function openDay(person: { timezone: string; settings: unknown }, ws: Pick<WorkspaceRules, 'enabled' | 'workingDays'>, now: Date): string | null {
  const mine = personSettings(person.settings);
  const zone = safeTimeZone(person.timezone);
  const today = localDateKey(now, zone);
  const hour = localHour(now, zone);
  return ws.enabled && mine.enabled && ws.workingDays.includes(weekday(today)) && hour >= mine.fromHour && hour < mine.toHour ? today : null;
}

/** The key of the messenger's message for the place a suggestion was given that day (domains/messengers). */
export const placeKey = (id: string, day: string): string => `suggestion:${id}:${day}`;

/**
 * Gives out the free places of each person's day. A place given today stays
 * taken when its suggestion is decided, so clearing the list does not pull in
 * the next; so does one that a messenger brought them, whatever became of it; the undecided ones compete again tomorrow. Outside the working
 * days and the person's hours nothing new is given and nothing is taken away.
 */
export async function givePlaces(now: Date, userIds?: Iterable<string>): Promise<Set<string>> {
  const given = new Set<string>();
  const only = userIds ? [...userIds] : null;
  if (only && !only.length) return given;
  const ws = await workspaceRules();
  if (!ws.enabled) return given;
  const runs = new Map<string, boolean>();
  for (const check of CHECKS) runs.set(check.kind, await checkRuns(check, ws));

  await getDb().db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('suggestions:places'))`);
    const live = await tx.select().from(suggestions).where(and(
      inArray(suggestions.status, LIVE), only ? inArray(suggestions.userId, only) : undefined,
    ));
    const holders = [...new Set(live.map((r) => r.userId))];
    if (!holders.length) return;
    const people = await tx.select({ id: users.id, timezone: users.timezone, settings: users.suggestionSettings }).from(users)
      .where(and(inArray(users.id, holders), eq(users.isActive, true)));

    for (const person of people) {
      const mine = personSettings(person.settings);
      const today = openDay(person, ws, now);
      if (!today) continue;

      const competing = live.filter((r) => r.userId === person.id && runs.get(r.kind) && !mine.off.includes(r.kind)
        && (r.status === 'open' || (r.snoozedUntil !== null && r.snoozedUntil <= now)));
      if (!competing.length) continue;
      // It rang in their pocket: closed by itself since, or handed to somebody else, it was one of the day's.
      const delivered = tx.select({ id: messengerMessages.suggestionId }).from(messengerMessages)
        .innerJoin(messengerLinks, eq(messengerLinks.id, messengerMessages.linkId))
        .where(and(
          eq(messengerLinks.userId, person.id), inArray(messengerMessages.status, ['sending', 'sent', 'unknown']),
          eq(messengerMessages.key, sql`'suggestion:' || ${messengerMessages.suggestionId} || ':' || ${today}::text`),
        ));
      const taken = await tx.select({ kind: suggestions.kind }).from(suggestions)
        .where(or(
          and(
            eq(suggestions.userId, person.id), eq(suggestions.shownOn, today),
            // One that closed by itself before they saw it took nothing of their day.
            or(ne(suggestions.status, 'resolved'), isNotNull(suggestions.seenAt)),
          ),
          inArray(suggestions.id, delivered),
        ));
      const ofKind = new Map<string, number>();
      for (const t of taken) ofKind.set(t.kind, (ofKind.get(t.kind) ?? 0) + 1);
      let free = mine.dailyLimit - taken.length;

      const placed: string[] = [];
      for (const r of [...competing].filter((c) => c.shownOn !== today).sort(byWeight)) {
        if (free <= 0) break;
        if ((ofKind.get(r.kind) ?? 0) >= SUGGESTION_KIND_LIMIT) continue;
        ofKind.set(r.kind, (ofKind.get(r.kind) ?? 0) + 1);
        free--;
        placed.push(r.id);
      }
      const woken = competing.filter((r) => r.status === 'snoozed').map((r) => r.id);
      const unoffered = competing.filter((r) => !r.offeredAt).map((r) => r.id);
      if (woken.length) {
        // What was asked for again is new to them again.
        await tx.update(suggestions).set({ status: 'open', seenAt: null }).where(and(inArray(suggestions.id, woken), eq(suggestions.status, 'snoozed')));
      }
      if (unoffered.length) await tx.update(suggestions).set({ offeredAt: now }).where(inArray(suggestions.id, unoffered));
      if (placed.length) {
        await tx.update(suggestions).set({ shownOn: today, shownDays: sql`${suggestions.shownDays} + 1` })
          .where(and(inArray(suggestions.id, placed), eq(suggestions.status, 'open')));
      }
      if (placed.length || woken.length || unoffered.length) given.add(person.id);
    }
  });
  return given;
}

/* ─────────────────────────── When it runs ─────────────────────────── */

async function runPasses(checks: { check: SuggestionCheck; subjectIds?: readonly string[] }[], now: Date): Promise<PassResult> {
  const all: PassResult = { told: new Set(), waiting: new Set() };
  const ws = await workspaceRules();
  for (const { check, subjectIds } of checks) {
    if (!(await checkRuns(check, ws))) continue;
    try {
      const pass = await runCheckPass(check, { now, subjectIds });
      pass.told.forEach((id) => all.told.add(id));
      pass.waiting.forEach((id) => all.waiting.add(id));
    } catch (e) {
      logger.error({ err: e, kind: check.kind }, 'suggestion check failed; its suggestions are left as they are');
    }
  }
  return all;
}

/** The hourly run: every check, then everyone's places. */
export async function runSuggestions(now = new Date()): Promise<void> {
  const pass = await runPasses(CHECKS.map((check) => ({ check })), now);
  const given = await givePlaces(now);
  tellPeople([...pass.told, ...given]);
  await getDb().db.delete(suggestions).where(and(eq(suggestions.status, 'resolved'), lt(suggestions.updatedAt, new Date(now.getTime() - RESOLVED_KEEP_DAYS * 86_400_000))));
}

const noticed = new Map<string, Set<string>>();
let timer: NodeJS.Timeout | null = null;

/**
 * An event some check named: its subjects wait a moment for the rest of the
 * burst, then are looked at. Kept in memory only: what a restart loses, the
 * hourly run finds.
 */
export function noticeEvent(ev: DomainEvent): void {
  for (const check of CHECKS) {
    const ids = check.events?.[ev.type]?.(ev).filter((id): id is string => !!id);
    if (!ids?.length) continue;
    const waiting = noticed.get(check.kind) ?? new Set<string>();
    ids.forEach((id) => waiting.add(id));
    noticed.set(check.kind, waiting);
  }
  // Tests, and an API without workers, look when they choose to.
  if (!noticed.size || timer || !env.workersEnabled) return;
  timer = setTimeout(() => { flushNoticed().catch((e: unknown) => logger.error({ err: e }, 'suggestions after an event failed')); }, EVENT_DELAY_MS);
  timer.unref();
}

/** Looks at what events touched since the last time. */
export async function flushNoticed(now = new Date()): Promise<void> {
  if (timer) clearTimeout(timer);
  timer = null;
  const due = [...noticed].flatMap(([kind, ids]) => { const check = checkOf(kind); return check ? [{ check, subjectIds: [...ids] }] : []; });
  noticed.clear();
  if (!due.length) return;
  const pass = await runPasses(due, now);
  tellPeople([...pass.told, ...await givePlaces(now, pass.waiting)]);
}
