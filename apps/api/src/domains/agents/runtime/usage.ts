/**
 * Usage of several sessions of one run, as one. Pure: the worker, which has
 * no database, adds up the credentials it tried, and the API the attempts.
 */
import type { RuntimeUsage } from './types';

/** Less than this buys no attempt. */
export const NOTHING_LEFT_USD = 0.01;

const COUNTS = ['inputTokens', 'outputTokens', 'cacheReadInputTokens', 'costUsd', 'turns', 'durationMs'] as const;
const count = (v: unknown) => (Number.isFinite(Number(v)) ? Math.max(0, Number(v)) : 0);

/** The cost of a stored or reported usage. */
export const usd = (usage: unknown): number => count((usage as { costUsd?: unknown } | null)?.costUsd);

/**
 * Two attempts together; whatever else the later one says (its credential)
 * goes. Only for sessions that did not resume one another: a resumed one
 * already counts the turns before it.
 */
export function addUsage(before: unknown, more: object | null | undefined): RuntimeUsage & Record<string, unknown> {
  const a = (before ?? {}) as Record<string, unknown>;
  const b = (more ?? {}) as Record<string, unknown>;
  return { ...a, ...b, ...Object.fromEntries(COUNTS.map((k) => [k, count(a[k]) + count(b[k])])) } as RuntimeUsage & Record<string, unknown>;
}
