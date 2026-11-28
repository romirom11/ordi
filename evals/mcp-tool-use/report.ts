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
  /** Set when the sample could not run at all (an API error after retries). */
  error?: string;
}

export interface CaseResult {
  id: string;
  source: string;
  kind: EvalCase['kind'];
  pass: boolean;
  passed: number;
  samples: SampleResult[];
  usage: Usage;
  costUsd: number | null;
}

export interface BaselineRow {
  id: string;
  /** passed/total in the baseline, or null when the case is new. */
  before: { pass: boolean; passed: number; total: number } | null;
  after: { pass: boolean; passed: number; total: number };
  change: 'regressed' | 'fixed' | 'same' | 'new';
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
  totals: { cases: number; passed: number; failed: number; usage: Usage; costUsd: number | null };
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
  return {
    index,
    pass: g.pass,
    checks: g.checks,
    stop: t.stop,
    turns: t.turns,
    usage: t.usage,
    costUsd: costUsd(model, t.usage),
    calls: t.calls.map((c) => ({ name: c.name, input: c.input, isError: c.isError })),
    writes: t.writes.map((w) => ({ method: w.method, path: w.path })),
    unserved: t.unserved,
    answer: t.answer,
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
    pass: caseVerdict(sorted.map((s) => s.pass)),
    passed: sorted.filter((s) => s.pass).length,
    samples: sorted,
    usage: sorted.reduce((u, s) => addUsage(u, s.usage), emptyUsage()),
    costUsd: sumCost(sorted.map((s) => s.costUsd)),
  };
}

export function totals(cases: CaseResult[]): RunResults['totals'] {
  const passed = cases.filter((c) => c.pass).length;
  return {
    cases: cases.length,
    passed,
    failed: cases.length - passed,
    usage: cases.reduce((u, c) => addUsage(u, c.usage), emptyUsage()),
    costUsd: sumCost(cases.map((c) => c.costUsd)),
  };
}

export function compareWithBaseline(current: Pick<RunResults, 'model' | 'cases'>, baseline: Pick<RunResults, 'model' | 'cases'>, file: string): BaselineComparison {
  const before = new Map(baseline.cases.map((c) => [c.id, c]));
  const rows: BaselineRow[] = current.cases.map((c) => {
    const after = { pass: c.pass, passed: c.passed, total: c.samples.length };
    const b = before.get(c.id);
    if (!b) return { id: c.id, before: null, after, change: 'new' };
    const prev = { pass: b.pass, passed: b.passed, total: b.samples.length };
    const change = prev.pass === after.pass ? 'same' : after.pass ? 'fixed' : 'regressed';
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
const marks = (samples: SampleResult[]): string => samples.map((s) => (s.pass ? '✓' : '✗')).join(' ');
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
  lines.push(`${r.totals.passed} of ${r.totals.cases} cases pass. ${r.samplesPerCase} samples per case; a case fails when half or more of its samples fail.`);
  lines.push('');
  lines.push(`- Model: ${r.model}, effort ${r.effort}`);
  lines.push(`- Started ${r.startedAt}, finished ${r.finishedAt}`);
  lines.push(`- Tools offered: ${r.toolCount} (${fmtInt(r.toolListChars)} characters of JSON)`);
  lines.push(`- Tokens: ${fmtUsage(r.totals.usage)}`);
  lines.push(`- Cost: ${fmtUsd(r.totals.costUsd)}`);
  lines.push('');
  lines.push(cmp ? '| Case | Kind | Verdict | Samples | Baseline | Change | Cost |' : '| Case | Kind | Verdict | Samples | Cost |');
  lines.push(cmp ? '|---|---|---|---|---|---|---|' : '|---|---|---|---|---|');
  for (const c of r.cases) {
    const verdict = `${c.pass ? 'pass' : '**FAIL**'} (${c.passed}/${c.samples.length})`;
    const base = [c.id, c.kind, verdict, marks(c.samples)];
    if (cmp) {
      const row = byId.get(c.id);
      const before = row?.before ? `${row.before.pass ? 'pass' : 'fail'} (${row.before.passed}/${row.before.total})` : '–';
      const change = row?.change === 'regressed' ? '**regressed**' : row?.change ?? '';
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

  const failing = r.cases.flatMap((c) => c.samples.filter((s) => !s.pass).map((s) => ({ c, s })));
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

  const unserved = [...new Set(r.cases.flatMap((c) => c.samples.flatMap((s) => s.unserved)))];
  if (unserved.length) {
    lines.push('');
    lines.push('## Routes the fake workspace does not serve');
    lines.push('');
    lines.push('A tool reached an API route the fixture does not play. The model got a 404 the real API would not give, so the samples that hit these grade the fixture, not the model. Serve the route in workspace.ts.');
    lines.push('');
    for (const u of unserved) lines.push(`- ${u}`);
  }
  lines.push('');
  return lines.join('\n');
}
