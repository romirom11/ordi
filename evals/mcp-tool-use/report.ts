/**
 * What a run writes: results.json, a readable summary, and the comparison
 * with a baseline run. Pure functions over graded samples, so the report is
 * tested without a model and an old results.json can be rendered again.
 */
import type { EvalCase } from './cases';
import { caseVerdict, type CheckResult, type Grade } from './grade';
import { addUsage, emptyUsage, type Transcript, type Usage } from './harness';
import { costUsd } from './model';

export const RESULTS_VERSION = 1;

export interface SampleResult {
  index: number;
  pass: boolean;
  checks: CheckResult[];
  stop: string;
  turns: number;
  usage: Usage;
  costUsd: number | null;
  /** The tools called, in order, with whether each call failed. */
  calls: Array<{ name: string; input: Record<string, unknown>; isError: boolean }>;
  writes: Array<{ method: string; path: string }>;
  unserved: string[];
  answer: string;
  /**
   * Set when a model step failed (an API error after retries). What the sample
   * did before that – calls, writes, tokens – is still recorded above.
   */
  error?: string;
  /**
   * Set when the sample says nothing about the model (an infrastructure
   * error: a tool reached a route the fake workspace does not serve). It never
   * passes and is left out of the case's verdict.
   */
  invalid?: string;
}

export interface CaseResult {
  id: string;
  source: string;
  kind: EvalCase['kind'];
  /** The verdict over the valid samples; false when there is none. */
  pass: boolean;
  /** Valid samples that passed. */
  passed: number;
  /** Samples left out of the verdict (see SampleResult.invalid). Absent in results written before it existed. */
  invalid?: number;
  samples: SampleResult[];
  usage: Usage;
  costUsd: number | null;
}

export interface BaselineRow {
  id: string;
  /** passed/total in the baseline, or null when the case is new. */
  before: { pass: boolean; passed: number; total: number } | null;
  after: { pass: boolean; passed: number; total: number };
  /** invalid: this run has no valid sample of the case, so it cannot be compared. */
  change: 'regressed' | 'fixed' | 'same' | 'new' | 'invalid';
}

export interface BaselineComparison {
  file: string;
  model: string;
  sameModel: boolean;
  rows: BaselineRow[];
  /** Cases in the baseline that this run did not include. */
  missing: string[];
}

export interface RunResults {
  version: typeof RESULTS_VERSION;
  model: string;
  effort: string;
  samplesPerCase: number;
  startedAt: string;
  finishedAt: string;
  toolCount: number;
  toolListChars: number;
  cases: CaseResult[];
  totals: {
    cases: number;
    passed: number;
    /** Cases whose valid samples failed. */
    failed: number;
    /** Cases with no valid sample: neither passed nor failed. */
    invalid?: number;
    /** Samples left out of the verdicts; any makes the run exit with 3. */
    invalidSamples?: number;
    usage: Usage;
    costUsd: number | null;
  };
  baseline?: BaselineComparison;
}

/** Sum of costs; unknown (null) when any part is unknown, so a partial sum never passes for the total. */
function sumCost(costs: Array<number | null>): number | null {
  let total = 0;
  for (const c of costs) {
    if (c === null) return null;
    total += c;
  }
  return total;
}

export function sampleResult(index: number, model: string, t: Transcript, g: Grade): SampleResult {
  // A sample a model error cut short fails on that error: its checks would grade half a run.
  const failedRun = t.error !== undefined && !g.invalid;
  return {
    index,
    pass: failedRun ? false : g.pass,
    checks: failedRun ? [{ label: 'runs', pass: false, detail: t.error }] : g.checks,
    stop: t.stop,
    turns: t.turns,
    usage: t.usage,
    costUsd: costUsd(model, t.usage),
    calls: t.calls.map((c) => ({ name: c.name, input: c.input, isError: c.isError })),
    writes: t.writes.map((w) => ({ method: w.method, path: w.path })),
    unserved: t.unserved,
    answer: t.answer,
    ...(t.error === undefined ? {} : { error: t.error }),
    ...(g.invalid === undefined ? {} : { invalid: g.invalid }),
  };
}

/** A sample that never produced a transcript fails, with the reason as its only check. */
export function erroredSample(index: number, model: string, error: string): SampleResult {
  return {
    index,
    pass: false,
    checks: [{ label: 'runs', pass: false, detail: error }],
    stop: 'error',
    turns: 0,
    usage: emptyUsage(),
    costUsd: costUsd(model, emptyUsage()),
    calls: [],
    writes: [],
    unserved: [],
    answer: '',
    error,
  };
}

export function caseResult(c: Pick<EvalCase, 'id' | 'source' | 'kind'>, samples: SampleResult[]): CaseResult {
  const sorted = [...samples].sort((a, b) => a.index - b.index);
  return {
    id: c.id,
    source: c.source,
    kind: c.kind,
    pass: caseVerdict(sorted.map((s) => s.pass), sorted.map((s) => s.invalid !== undefined)),
    passed: sorted.filter((s) => s.pass && s.invalid === undefined).length,
    invalid: sorted.filter((s) => s.invalid !== undefined).length,
    samples: sorted,
    usage: sorted.reduce((u, s) => addUsage(u, s.usage), emptyUsage()),
    costUsd: sumCost(sorted.map((s) => s.costUsd)),
  };
}

const validSamples = (c: CaseResult): number => c.samples.length - (c.invalid ?? 0);

export function totals(cases: CaseResult[]): RunResults['totals'] {
  const passed = cases.filter((c) => c.pass).length;
  const invalid = cases.filter((c) => validSamples(c) === 0 && c.samples.length > 0).length;
  return {
    cases: cases.length,
    passed,
    failed: cases.length - passed - invalid,
    invalid,
    invalidSamples: cases.reduce((n, c) => n + (c.invalid ?? 0), 0),
    usage: cases.reduce((u, c) => addUsage(u, c.usage), emptyUsage()),
    costUsd: sumCost(cases.map((c) => c.costUsd)),
  };
}

/**
 * The exit code of a run: 3 when any sample was invalid (the results are not
 * a full measurement), else 1 when a case failed, else 0. 2 is the runner's own:
 * it could not start.
 */
export function exitCode(r: Pick<RunResults, 'totals'>): number {
  if ((r.totals.invalidSamples ?? 0) > 0) return 3;
  return r.totals.failed > 0 ? 1 : 0;
}

export function compareWithBaseline(current: Pick<RunResults, 'model' | 'cases'>, baseline: Pick<RunResults, 'model' | 'cases'>, file: string): BaselineComparison {
  const before = new Map(baseline.cases.map((c) => [c.id, c]));
  const rows: BaselineRow[] = current.cases.map((c) => {
    const after = { pass: c.pass, passed: c.passed, total: validSamples(c) };
    const b = before.get(c.id);
    if (!b) return { id: c.id, before: null, after, change: 'new' };
    const prev = { pass: b.pass, passed: b.passed, total: validSamples(b) };
    const change = after.total === 0 || prev.total === 0 ? 'invalid' : prev.pass === after.pass ? 'same' : after.pass ? 'fixed' : 'regressed';
    return { id: c.id, before: prev, after, change };
  });
  const ran = new Set(current.cases.map((c) => c.id));
  return {
    file,
    model: baseline.model,
    sameModel: baseline.model === current.model,
    rows,
    missing: baseline.cases.map((c) => c.id).filter((id) => !ran.has(id)),
  };
}

/** Throws with a readable reason when the file is not a results.json this runner wrote. */
export function parseResults(json: string, file: string): RunResults {
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch (e) {
    throw new Error(`${file} is not JSON: ${(e as Error).message}`);
  }
  const r = data as Partial<RunResults>;
  if (r?.version !== RESULTS_VERSION || !Array.isArray(r.cases) || typeof r.model !== 'string') {
    throw new Error(`${file} is not a results.json of this eval (version ${RESULTS_VERSION})`);
  }
  return r as RunResults;
}

const fmtUsd = (v: number | null): string => (v === null ? 'unknown' : `$${v.toFixed(v < 1 ? 4 : 2)}`);
const fmtInt = (n: number): string => n.toLocaleString('en-US');
/** ✓ passed, ✗ failed, ! invalid (left out of the verdict). */
const marks = (samples: SampleResult[]): string => samples.map((s) => (s.invalid !== undefined ? '!' : s.pass ? '✓' : '✗')).join(' ');

function verdictCell(c: CaseResult): string {
  const valid = validSamples(c);
  if (valid === 0 && c.samples.length) return `**INVALID** (no valid sample of ${c.samples.length})`;
  const word = c.pass ? 'pass' : '**FAIL**';
  return c.invalid ? `${word} (${c.passed}/${valid}, ${c.invalid} invalid)` : `${word} (${c.passed}/${valid})`;
}
const cell = (s: string): string => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');

function fmtUsage(u: Usage): string {
  return `${fmtInt(u.inputTokens)} in, ${fmtInt(u.outputTokens)} out, ${fmtInt(u.cacheReadTokens)} cache read, ${fmtInt(u.cacheWriteTokens)} cache write`;
}

/** The readable summary: verdicts first, then why each failing sample failed, then cost. */
export function renderSummary(r: RunResults): string {
  const lines: string[] = [];
  const cmp = r.baseline;
  const byId = new Map(cmp?.rows.map((row) => [row.id, row]) ?? []);
  lines.push(`# MCP tool use: ${r.model}`);
  lines.push('');
  lines.push(`${r.totals.passed} of ${r.totals.cases} cases pass. ${r.samplesPerCase} samples per case; a case fails when half or more of its valid samples fail.`);
  lines.push('');
  const invalidSamples = r.cases.flatMap((c) => c.samples.filter((s) => s.invalid !== undefined).map((s) => ({ c, s })));
  if (invalidSamples.length) {
    lines.push(`> **${invalidSamples.length} sample${invalidSamples.length === 1 ? ' is' : 's are'} invalid** (an infrastructure error, not the model's): left out of the verdicts, and the run exits with 3. See "Invalid samples" below.`);
    lines.push('');
  }
  lines.push(`- Model: ${r.model}, effort ${r.effort}`);
  lines.push(`- Started ${r.startedAt}, finished ${r.finishedAt}`);
  lines.push(`- Tools offered: ${r.toolCount} (${fmtInt(r.toolListChars)} characters of JSON)`);
  lines.push(`- Tokens: ${fmtUsage(r.totals.usage)}`);
  lines.push(`- Cost: ${fmtUsd(r.totals.costUsd)}`);
  lines.push('');
  lines.push(cmp ? '| Case | Kind | Verdict | Samples | Baseline | Change | Cost |' : '| Case | Kind | Verdict | Samples | Cost |');
  lines.push(cmp ? '|---|---|---|---|---|---|---|' : '|---|---|---|---|---|');
  for (const c of r.cases) {
    const base = [c.id, c.kind, verdictCell(c), marks(c.samples)];
    if (cmp) {
      const row = byId.get(c.id);
      const before = row?.before ? `${row.before.pass ? 'pass' : 'fail'} (${row.before.passed}/${row.before.total})` : '–';
      const change = row?.change === 'regressed' ? '**regressed**' : row?.change === 'invalid' ? 'not comparable' : row?.change ?? '';
      base.push(before, change);
    }
    base.push(fmtUsd(c.costUsd));
    lines.push(`| ${base.map(cell).join(' | ')} |`);
  }

  if (cmp) {
    lines.push('');
    lines.push('## Baseline');
    lines.push('');
    lines.push(`Compared with ${cmp.file} (${cmp.model}).`);
    if (!cmp.sameModel) {
      lines.push('');
      lines.push(`> The baseline ran on ${cmp.model}, this run on ${r.model}. Compare runs on the same model: a different model's score says nothing about the change.`);
    }
    const regressed = cmp.rows.filter((x) => x.change === 'regressed').map((x) => x.id);
    const fixed = cmp.rows.filter((x) => x.change === 'fixed').map((x) => x.id);
    const added = cmp.rows.filter((x) => x.change === 'new').map((x) => x.id);
    lines.push('');
    lines.push(`- Regressed: ${regressed.length ? regressed.join(', ') : 'none'}`);
    lines.push(`- Fixed: ${fixed.length ? fixed.join(', ') : 'none'}`);
    if (added.length) lines.push(`- Not in the baseline: ${added.join(', ')}`);
    if (cmp.missing.length) lines.push(`- In the baseline but not run: ${cmp.missing.join(', ')}`);
  }

  const failing = r.cases.flatMap((c) => c.samples.filter((s) => !s.pass && s.invalid === undefined).map((s) => ({ c, s })));
  if (failing.length) {
    lines.push('');
    lines.push('## Failures');
    for (const { c, s } of failing) {
      lines.push('');
      lines.push(`### ${c.id}, sample ${s.index + 1}${c.pass ? ' (case still passes)' : ''}`);
      lines.push('');
      lines.push(`Source: ${c.source}`);
      lines.push('');
      for (const check of s.checks.filter((x) => !x.pass)) {
        lines.push(`- ✗ ${check.label}${check.detail ? `: ${check.detail}` : ''}`);
      }
      if (s.calls.length) {
        lines.push(`- Calls: ${s.calls.map((x) => `${x.name}${x.isError ? ' (error)' : ''}`).join(' → ')}`);
      }
      lines.push(`- Stop: ${s.stop} after ${s.turns} turn${s.turns === 1 ? '' : 's'}`);
      if (s.answer) lines.push(`- Answer: ${s.answer.trim().replace(/\s+/g, ' ').slice(0, 400)}`);
    }
  }

  if (invalidSamples.length) {
    lines.push('');
    lines.push('## Invalid samples');
    lines.push('');
    lines.push('These samples hit an infrastructure error, so they grade the eval rather than the model. They count toward no verdict. Fix the cause and run the case again.');
    lines.push('');
    for (const { c, s } of invalidSamples) {
      lines.push(`- ${c.id}, sample ${s.index + 1}: ${s.invalid}${s.calls.length ? ` (calls: ${s.calls.map((x) => `${x.name}${x.isError ? ' (error)' : ''}`).join(' → ')})` : ''}`);
    }
  }

  const unserved = [...new Set(r.cases.flatMap((c) => c.samples.flatMap((s) => s.unserved)))];
  if (unserved.length) {
    lines.push('');
    lines.push('## Routes the fake workspace does not serve');
    lines.push('');
    lines.push('A tool reached an API route the fixture does not play. The model got a 404 the real API would not give, so the samples that hit these are invalid and count toward no verdict. Serve the route in workspace.ts the way its handler in apps/api answers.');
    lines.push('');
    for (const u of unserved) lines.push(`- ${u}`);
  }
  lines.push('');
  return lines.join('\n');
}
