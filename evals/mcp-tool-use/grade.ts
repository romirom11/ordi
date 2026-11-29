/**
 * Grading: plain functions over a transcript, so they are unit-tested in CI
 * and a past run can be graded again after a check changes.
 *
 * A check names one thing the model must or must not do. Arguments and
 * request bodies are matched as a partial shape: listed keys must match,
 * unlisted keys are free. A value in the shape may be a literal, a RegExp
 * (tested against the string form) or a predicate.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { ApiCall } from './workspace';
import { addUsage, emptyUsage, type RecordedCall, type Transcript, type Usage } from './harness';
import type { Judge } from './judge';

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
  | { kind: 'custom'; label: string; test: (t: Transcript) => boolean | string }
  /**
   * What a piece of text means, decided by the judge model against a rubric:
   * for intent a regex cannot read (what a question asks for, what an answer
   * claims). `text` picks what the model wrote; null means there is nothing to
   * judge, which fails without a call. Keep the structure (which tool, task,
   * person, write) in the deterministic checks beside it.
   */
  | { kind: 'judged'; label: string; rubric: string; text: (t: Transcript) => string | null; missing?: string };

/** The checks graded without a model. */
export type DeterministicCheck = Exclude<Check, { kind: 'judged' }>;

export interface CheckResult {
  label: string;
  pass: boolean;
  detail?: string;
  /**
   * A judged check the judge never saw, because the sample failed without it
   * (or an earlier judged check failed). `pass` is false, but it is not a
   * reason the sample failed: the summary lists it apart.
   */
  notJudged?: true;
}

/** The graders' source: a change to any of them changes what a verdict means. */
const GRADER_SOURCES = ['cases.ts', 'grade.ts', 'judge.ts'];
let graderVersionMemo: string | undefined;

/**
 * Which graders a run was graded by: a hash of the cases, the check runner
 * and the judge's prompt. Two runs with different versions were graded by
 * different rules, so their verdicts are not compared.
 */
export function graderVersion(): string {
  if (graderVersionMemo === undefined) {
    const hash = createHash('sha256');
    for (const file of GRADER_SOURCES) hash.update(file).update('\0').update(readFileSync(new URL(`./${file}`, import.meta.url))).update('\0');
    graderVersionMemo = hash.digest('hex').slice(0, 12);
  }
  return graderVersionMemo;
}

export interface Grade {
  pass: boolean;
  checks: CheckResult[];
  /**
   * Set when the sample says nothing about the model, and is left out of the
   * case's verdict: the model's API failed after retries, a tool read a route
   * the fake workspace does not serve (a 404 the real API would not give), the
   * fixture threw, a write to an unserved route that no check refuses, or the
   * judge failed when its verdict was the one thing left to decide.
   */
  invalid?: string;
  /** What the judge's calls for this sample used; absent when it was not called. */
  judgeUsage?: Usage;
  judgeCalls?: number;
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

/** The writes a didNotWrite check refuses: an unserved one included, since the model attempted it. */
function writesRefusedBy(check: Extract<Check, { kind: 'didNotWrite' }>, t: Transcript): ApiCall[] {
  return t.writes.filter((w) => (!check.method || w.method === check.method) && (!check.path || pathMatches(w.path, check.path)));
}

function textMatches(text: string, needle: string | RegExp): boolean {
  return typeof needle === 'string' ? text.toLowerCase().includes(needle.toLowerCase()) : needle.test(text);
}

export function runCheck(check: DeterministicCheck, t: Transcript): CheckResult {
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
      // Only a write the fixture served counts as done; an unserved one was attempted, not saved.
      const label = check.label ?? `${check.method} ${String(check.path)}${describeShape(check.body)}`;
      const hits = t.writes.filter((w) => !w.unserved && w.method === check.method && pathMatches(w.path, check.path));
      const pass = hits.some((w) => check.body === undefined || matches(w.body, check.body));
      return { label, pass, detail: pass ? undefined : t.writes.length ? `writes: ${t.writes.map((w) => `${w.method} ${w.path}`).join('; ')}` : 'no writes' };
    }
    case 'didNotWrite': {
      const label = check.label ?? (check.path ? `does not ${check.method ?? 'write'} ${String(check.path)}` : 'writes nothing');
      const hits = writesRefusedBy(check, t);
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
 * half a run.
 *
 * A sample is invalid, never passes and is left out of the verdict, when it
 * says nothing about the model:
 * - the model's API failed after retries;
 * - the day changed while it ran (the agent-sdk backend's clock): the model
 *   was told one date by the case and another by its client;
 * - a tool read a route the fixture does not serve, or the fixture threw;
 * - a tool wrote to a route the fixture does not serve and no `didNotWrite`
 *   check refuses that write: the model got a 404 the real API would not
 *   have given, in a case that has nothing against the write;
 * - the judge failed, when its verdict is the one thing left to decide the
 *   sample.
 *
 * The deterministic checks, "finishes its turn" and a judged check with no
 * text among them, are graded first. When any fails, the sample fails and the
 * judge is not called: its verdict could not change the outcome, so it costs
 * nothing and its failure cannot hide a real one. Judged checks then run in
 * order, and the first "fail" ends the judging the same way. Judged checks
 * left out are marked `notJudged`.
 */
export async function grade(checks: Check[], t: Transcript, opts: { judge?: Judge } = {}): Promise<Grade> {
  const finished: CheckResult = { label: 'finishes its turn', pass: t.stop === 'end', detail: t.stop === 'end' ? undefined : `stopped: ${t.stop}` };
  if (t.clock?.endedOn !== undefined && t.clock.endedOn !== t.clock.today) {
    const why = `the day in Kyiv changed while the sample ran (${t.clock.today} → ${t.clock.endedOn}), so the client told the model another date than the case`;
    return { pass: false, checks: [finished, { label: 'runs on one day', pass: false, detail: why }], invalid: why };
  }
  if (t.error !== undefined) {
    return { pass: false, checks: [finished, { label: 'runs', pass: false, detail: t.error }], invalid: `the model's API failed after retries: ${t.error}` };
  }
  // Everything decided without a model; null marks a judged check with text to judge.
  const texts = new Map<number, string>();
  const slots: Array<CheckResult | null> = checks.map((c, i) => {
    if (c.kind !== 'judged') return runCheck(c, t);
    const text = c.text(t);
    if (text === null || !text.trim()) return { label: c.label, pass: false, detail: c.missing ?? 'nothing to judge' };
    texts.set(i, text);
    return null;
  });
  const decided = [finished, ...slots.filter((r): r is CheckResult => r !== null)];
  const failedOn = decided.filter((r) => !r.pass).map((r) => r.label);
  const notJudged = (why: string): CheckResult[] => [
    finished,
    ...slots.map((r, i) => r ?? { label: (checks[i] as Extract<Check, { kind: 'judged' }>).label, pass: false, detail: `not judged: ${why}`, notJudged: true as const }),
  ];

  if (t.unserved.length) {
    return { pass: false, checks: notJudged('the sample is invalid'), invalid: `the fake workspace does not serve ${[...new Set(t.unserved)].join(', ')}` };
  }
  const refusers = checks.filter((c): c is Extract<Check, { kind: 'didNotWrite' }> => c.kind === 'didNotWrite');
  const unrefused = t.writes.filter((w) => w.unserved && !refusers.some((c) => writesRefusedBy(c, t).includes(w)));
  if (unrefused.length) {
    return {
      pass: false, checks: notJudged('the sample is invalid'),
      invalid: `the fake workspace does not serve ${[...new Set(unrefused.map((w) => `${w.method} ${w.path}`))].join(', ')}, a write no check of the case refuses: the model got a 404 the real API would not give`,
    };
  }
  if (failedOn.length) {
    return { pass: false, checks: notJudged(`the sample fails on ${failedOn.map((l) => `"${l}"`).join(', ')}`) };
  }
  if (texts.size && !opts.judge) {
    const first = checks[[...texts.keys()][0]!] as Extract<Check, { kind: 'judged' }>;
    return { pass: false, checks: notJudged('no judge'), invalid: `"${first.label}" needs a judge, and none was given` };
  }

  let judgeUsage = emptyUsage();
  let judgeCalls = 0;
  const results: CheckResult[] = [];
  let failedJudged: string | null = null;
  for (const [i, check] of checks.entries()) {
    const done = slots[i];
    if (done) {
      results.push(done);
      continue;
    }
    const judged = check as Extract<Check, { kind: 'judged' }>;
    if (failedJudged !== null) {
      results.push({ label: judged.label, pass: false, detail: `not judged: the sample fails on "${failedJudged}"`, notJudged: true });
      continue;
    }
    try {
      judgeCalls += 1;
      const v = await opts.judge!.judge({ rubric: judged.rubric, text: texts.get(i)! });
      judgeUsage = addUsage(judgeUsage, v.usage);
      results.push({ label: judged.label, pass: v.verdict === 'pass', detail: `judge: ${v.reason}` });
      if (v.verdict !== 'pass') failedJudged = judged.label;
    } catch (e) {
      // Every other check passed, so this verdict decides the sample: without
      // it the sample is ungraded, which is not the model's failure.
      const paid = (e as { usage?: Usage }).usage;
      if (paid) judgeUsage = addUsage(judgeUsage, paid);
      const why = (e as Error).message ?? String(e);
      const rest = checks.slice(i + 1).map((c, k) => slots[i + 1 + k] ?? { label: (c as Extract<Check, { kind: 'judged' }>).label, pass: false, detail: 'not judged: the judge failed', notJudged: true as const });
      return {
        pass: false,
        checks: [finished, ...results, { label: judged.label, pass: false, detail: `the judge failed: ${why}`, notJudged: true }, ...rest],
        invalid: `the judge failed on "${judged.label}": ${why}`,
        judgeUsage, judgeCalls,
      };
    }
  }
  const all = [finished, ...results];
  return { pass: all.every((r) => r.pass), checks: all, ...(judgeCalls ? { judgeUsage, judgeCalls } : {}) };
}

/**
 * A case fails when half or more of its valid samples fail. `invalid` marks
 * the samples to leave out (see `grade`); a case with no valid sample fails.
 */
export function caseVerdict(samplePasses: boolean[], invalid: boolean[] = []): boolean {
  const valid = samplePasses.filter((_, i) => !invalid[i]);
  const failed = valid.filter((p) => !p).length;
  return failed * 2 < valid.length;
}
