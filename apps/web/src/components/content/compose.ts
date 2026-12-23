/**
 * The defaults a new publication starts with (plan 2026-12-24-004, R1, R4):
 * the time it goes out, the account last written for, the rubric that needs
 * it most, and the project a first brand is given. Pure where it can be, so
 * the rules are tested on their own; the memory of the last account and hour
 * is this browser's convenience and may be empty.
 */
import { slugifyTitle } from '@ordi/shared';
import { zonedParts, zonedToInstant } from './schedule';

/** The clock a publication went out at. */
export interface Clock { hour?: number; minute?: number }

/** What this person's last publications here used: the account, and each brand's own hour. */
export interface LastUsed { accountId?: string; clocks?: Record<string, Clock> }

const keyOf = (userId: string) => `ordi:content:last-used:${userId}`;

export function readLastUsed(userId: string): LastUsed {
  try {
    const v = JSON.parse(localStorage.getItem(keyOf(userId)) ?? '{}') as LastUsed;
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

export function rememberLastUsed(userId: string, accountId: string, brandId: string, clock: Clock): void {
  const { clocks } = readLastUsed(userId);
  const next: LastUsed = { accountId, clocks: { ...clocks, ...(clock.hour !== undefined ? { [brandId]: clock } : {}) } };
  try { localStorage.setItem(keyOf(userId), JSON.stringify(next)); } catch { /* storage unavailable: the defaults stay */ }
}

/** Tomorrow in `tz`, at the hour last used there or at 10:00. */
export function defaultPublishAt(tz: string, last: Clock = {}, now = new Date()): string {
  const p = zonedParts(now, tz);
  const day = new Date(Date.UTC(p.y, p.m - 1, p.d + 1));
  const hour = Number.isInteger(last.hour) && last.hour! >= 0 && last.hour! < 24 ? last.hour! : 10;
  const minute = Number.isInteger(last.minute) && last.minute! >= 0 && last.minute! < 60 && last.hour !== undefined ? last.minute! : 0;
  return zonedToInstant({ y: day.getUTCFullYear(), m: day.getUTCMonth() + 1, d: day.getUTCDate(), h: hour, mi: minute }, tz).toISOString();
}

/** The clock a publication was planned at, to offer the same next time. */
export function clockOf(iso: string | null, tz: string): Clock {
  if (!iso) return {};
  const p = zonedParts(new Date(iso), tz);
  return { hour: p.h, minute: p.mi };
}

/**
 * The rubric a new publication gets: the one furthest below its target in the
 * month's balance, or the brand's first. Empty when the brand has none.
 */
export function defaultRubricId(
  rubrics: ReadonlyArray<{ id: string; archived: boolean }>,
  balance?: ReadonlyArray<{ id: string; drift: number | null }>,
): string {
  const live = rubrics.filter((r) => !r.archived);
  const under = (balance ?? [])
    .filter((b) => b.drift !== null && b.drift < 0 && live.some((r) => r.id === b.id))
    .sort((a, b) => a.drift! - b.drift!);
  return under[0]?.id ?? live[0]?.id ?? '';
}

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/**
 * Keys to try for a project named after a brand, best first: the first
 * letters of the name (transliterated), then the same with another last
 * letter. The API refuses a taken one, a project the person cannot see
 * included, so the caller goes on to the next.
 */
export function projectKeys(name: string, taken: readonly string[] = []): string[] {
  const letters = slugifyTitle(name, 200).replace(/[^a-z]/g, '').toUpperCase();
  const base = letters.length >= 2 ? letters : `${letters}BRAND`.slice(0, 5);
  const used = new Set(taken.map((k) => k.toUpperCase()));
  const out: string[] = [];
  const add = (k: string) => { if (/^[A-Z]{2,5}$/.test(k) && !used.has(k) && !out.includes(k)) out.push(k); };
  for (const n of [3, 4, 5, 2]) if (base.length >= n) add(base.slice(0, n));
  for (const l of LETTERS) add(`${base.slice(0, 3)}${l}`);
  return out;
}

/** A handle as people write it for this network: with @ where the network has one. */
export function tidyHandle(kind: string, raw: string): { handle: string; url: string | null } {
  const v = raw.trim();
  // A pasted profile link gives both the link and the handle.
  const link = /^(?:https?:\/\/)?(?:www\.)?(x\.com|twitter\.com|t\.me|instagram\.com|threads\.net|tiktok\.com)\/@?([\w.]+)\/?(?:\?.*)?$/i.exec(v);
  if (link) return { handle: `@${link[2]}`, url: /^https?:/i.test(v) ? v : `https://${v}` };
  if (/^https?:\/\//i.test(v)) {
    const last = v.replace(/[?#].*$/, '').replace(/\/+$/, '').split('/').pop() ?? v;
    return { handle: last || v, url: v };
  }
  const at = ['x', 'instagram', 'telegram', 'threads', 'tiktok'].includes(kind) && /^[\w.]+$/.test(v);
  return { handle: at ? `@${v}` : v, url: null };
}
