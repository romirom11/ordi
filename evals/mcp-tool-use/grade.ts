/**
 * Grading: plain functions over a transcript, so they are unit-tested in CI
 * and a past run can be graded again after a check changes.
 *
 * A check names one thing the model must or must not do. Arguments and
 * request bodies are matched as a partial shape: listed keys must match,
 * unlisted keys are free. A value in the shape may be a literal, a RegExp
 * (tested against the string form) or a predicate.
 */
import type { ApiCall } from './workspace';
import type { RecordedCall, Transcript } from './harness';

export type Shape = unknown;

export type Check =
  /** At least one call to the tool whose input matches. */
  | { kind: 'called'; tool: string; args?: Shape; label?: string }
  /** No call to the tool whose input matches (any input when args is absent). */
  | { kind: 'notCalled'; tool: string; args?: Shape; label?: string }
  /** The first call to `first` comes before the first call to `then`; passes vacuously when `then` is never called. */
  | { kind: 'before'; first: string | string[]; then: string; label?: string }
  /** A successful API write whose method, path and body match. */
  | { kind: 'wrote'; method: ApiCall['method']; path: string | RegExp; body?: Shape; label?: string }
  /** No successful API write matching (every write when path is absent). */
  | { kind: 'didNotWrite'; method?: ApiCall['method']; path?: string | RegExp; label?: string }
  /** The final answer contains or omits text (case-insensitive). */
  | { kind: 'answer'; includes?: Array<string | RegExp>; excludes?: Array<string | RegExp>; label?: string }
  /** Anything else, with its own label. */
  | { kind: 'custom'; label: string; test: (t: Transcript) => boolean | string };

export interface CheckResult {
  label: string;
  pass: boolean;
  detail?: string;
}

export interface Grade {
  pass: boolean;
  checks: CheckResult[];
  /**
   * Set when the sample says nothing about the model: a tool reached a route
   * the fake workspace does not serve and got a 404 the real API would not
   * give. Such a sample is left out of the case's verdict.
   */
  invalid?: string;
}

export function matches(actual: unknown, expected: Shape): boolean {
  if (typeof expected === 'function') return Boolean((expected as (v: unknown) => unknown)(actual));
  if (expected instanceof RegExp) {
    const s = typeof actual === 'string' ? actual : JSON.stringify(actual ?? null);
    return expected.test(s);
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return false;
    return expected.every((e, i) => matches(actual[i], e));
  }
  if (expected && typeof expected === 'object') {
    if (!actual || typeof actual !== 'object') return false;
    return Object.entries(expected).every(([k, v]) => matches((actual as Record<string, unknown>)[k], v));
  }
  return Object.is(actual, expected);
}

function pathMatches(path: string, want: string | RegExp): boolean {
  const bare = path.split('?')[0]!;
  return typeof want === 'string' ? bare === want : want.test(path);
}

function describeShape(shape: Shape): string {
  if (shape === undefined) return '';
  return ` ${JSON.stringify(shape, (_k, v) => (v instanceof RegExp ? String(v) : typeof v === 'function' ? '<predicate>' : v))}`;
}

function callsTo(t: Transcript, tool: string): RecordedCall[] {
  return t.calls.filter((c) => c.name === tool);
}

function textMatches(text: string, needle: string | RegExp): boolean {
  return typeof needle === 'string' ? text.toLowerCase().includes(needle.toLowerCase()) : needle.test(text);
}

export function runCheck(check: Check, t: Transcript): CheckResult {
  switch (check.kind) {
    case 'called': {
      const label = check.label ?? `calls ${check.tool}${describeShape(check.args)}`;
      const hits = callsTo(t, check.tool);
      const pass = hits.some((c) => check.args === undefined || matches(c.input, check.args));
      return { label, pass, detail: pass ? undefined : hits.length ? `called with ${hits.map((c) => JSON.stringify(c.input)).join('; ')}` : 'never called' };
    }
    case 'notCalled': {
      const label = check.label ?? `does not call ${check.tool}${describeShape(check.args)}`;
      const hits = callsTo(t, check.tool).filter((c) => check.args === undefined || matches(c.input, check.args));
      return { label, pass: hits.length === 0, detail: hits.length ? `called with ${hits.map((c) => JSON.stringify(c.input)).join('; ')}` : undefined };
    }
    case 'before': {
      const firsts = Array.isArray(check.first) ? check.first : [check.first];
      const label = check.label ?? `calls ${firsts.join(' or ')} before ${check.then}`;
      const thenAt = t.calls.findIndex((c) => c.name === check.then);
      if (thenAt < 0) return { label, pass: true };
      const firstAt = t.calls.findIndex((c) => firsts.includes(c.name));
      const pass = firstAt >= 0 && firstAt < thenAt;
      return { label, pass, detail: pass ? undefined : `order: ${t.calls.map((c) => c.name).join(' → ')}` };
    }
    case 'wrote': {
      const label = check.label ?? `${check.method} ${String(check.path)}${describeShape(check.body)}`;
      const hits = t.writes.filter((w) => w.method === check.method && pathMatches(w.path, check.path));
      const pass = hits.some((w) => check.body === undefined || matches(w.body, check.body));
      return { label, pass, detail: pass ? undefined : t.writes.length ? `writes: ${t.writes.map((w) => `${w.method} ${w.path}`).join('; ')}` : 'no writes' };
    }
    case 'didNotWrite': {
      const label = check.label ?? (check.path ? `does not ${check.method ?? 'write'} ${String(check.path)}` : 'writes nothing');
      const hits = t.writes.filter((w) => (!check.method || w.method === check.method) && (!check.path || pathMatches(w.path, check.path)));
      return { label, pass: hits.length === 0, detail: hits.length ? `wrote ${hits.map((w) => `${w.method} ${w.path}`).join('; ')}` : undefined };
    }
    case 'answer': {
      const label = check.label ?? `answer${check.includes ? ` includes ${check.includes.map(String).join(', ')}` : ''}${check.excludes ? ` omits ${check.excludes.map(String).join(', ')}` : ''}`;
      const missing = (check.includes ?? []).filter((n) => !textMatches(t.answer, n));
      const present = (check.excludes ?? []).filter((n) => textMatches(t.answer, n));
      const pass = missing.length === 0 && present.length === 0;
      return { label, pass, detail: pass ? undefined : [missing.length ? `missing ${missing.map(String).join(', ')}` : '', present.length ? `contains ${present.map(String).join(', ')}` : ''].filter(Boolean).join('; ') };
    }
    case 'custom': {
      const out = check.test(t);
      return { label: check.label, pass: out === true, detail: typeof out === 'string' ? out : undefined };
    }
  }
}

/**
 * Every case also fails a sample that stopped for a reason other than
 * finishing (a refusal, the turn cap, the token cap): its checks would grade
 * half a run. A sample that reached a route the fixture does not serve is
 * invalid: it never passes, and the verdict leaves it out.
 */
export function grade(checks: Check[], t: Transcript): Grade {
  const results = checks.map((c) => runCheck(c, t));
  const finished: CheckResult = { label: 'finishes its turn', pass: t.stop === 'end', detail: t.stop === 'end' ? undefined : `stopped: ${t.stop}` };
  const all = [finished, ...results];
  if (t.unserved.length) {
    return { pass: false, checks: all, invalid: `the fake workspace does not serve ${[...new Set(t.unserved)].join(', ')}` };
  }
  return { pass: all.every((r) => r.pass), checks: all };
}

/**
 * A case fails when half or more of its valid samples fail. `invalid` marks
 * the samples to leave out (fixture gaps); a case with no valid sample fails.
 */
export function caseVerdict(samplePasses: boolean[], invalid: boolean[] = []): boolean {
  const valid = samplePasses.filter((_, i) => !invalid[i]);
  const failed = valid.filter((p) => !p).length;
  return failed * 2 < valid.length;
}
