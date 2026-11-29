/**
 * What a run writes: results.json, a readable summary, and the comparison
 * with a baseline run. Pure functions over graded samples, so the report is
 * tested without a model and an old results.json can be rendered again.
 */
import type { Backend, Billing, ToolLoading } from './agent-sdk';
import type { EvalCase } from './cases';
import { caseVerdict, type CheckResult, type Grade } from './grade';
import { addUsage, emptyUsage, type Transcript, type Usage } from './harness';
import { costUsd } from './model';

/**
 * 2: results record `graderVersion`, and a baseline graded by other graders or
 * judged by another model is not comparable. 1 had neither; it is still read
 * as a baseline, and never compared.
 */
export const RESULTS_VERSION = 2;
/** The versions `parseResults` reads. */
const READABLE_VERSIONS: number[] = [1, 2];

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
  /** `unserved` marks a write to a route the fixture does not serve: attempted, counted as a write. */
  writes: Array<{ method: string; path: string; unserved?: true }>;
  unserved: string[];
  /** Writes to routes the fixture does not serve. Absent in results written before it existed. */
  unservedWrites?: string[];
  answer: string;
  /**
   * Set when a model step failed (an API error after retries). What the sample
   * did before that – calls, writes, tokens – is still recorded above, and the
   * sample is invalid.
   */
  error?: string;
  /**
   * Set when the sample says nothing about the model: the model's API failed
   * after retries, a tool read a route the fake workspace does not serve, the
   * fixture threw, or the judge failed. It never passes and is left out of the
   * case's verdict and of the baseline comparison; its tokens and cost stay.
   */
  invalid?: string;
  /** The judge's tokens for this sample, apart from the model's. Absent when it was not called. */
  judgeUsage?: Usage;
  judgeCostUsd?: number | null;
  judgeCalls?: number;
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
  /** The judge's share, apart from the model's. Absent in results written before the judge. */
  judgeUsage?: Usage;
  judgeCostUsd?: number | null;
}

export interface BaselineRow {
  id: string;
  /** passed/total in the baseline, or null when the case is new. */
  before: { pass: boolean; passed: number; total: number } | null;
  after: { pass: boolean; passed: number; total: number };
  /**
   * invalid: either run has no valid sample of the case. incomparable: the two
   * runs were graded by different rules (see BaselineComparison.notComparable).
   */
  change: 'regressed' | 'fixed' | 'same' | 'new' | 'invalid' | 'incomparable';
}

export interface BaselineComparison {
  file: string;
  model: string;
  sameModel: boolean;
  /**
   * Why the two runs' verdicts cannot be compared: different graders or a
   * different judge. Empty when they can; then every row says how the case changed.
   */
  notComparable: string[];
  rows: BaselineRow[];
  /** Cases in the baseline that this run did not include. */
  missing: string[];
}

export interface RunResults {
  /** RESULTS_VERSION when this runner wrote it; an older version only as a baseline. */
  version: number;
  model: string;
  effort: string;
  samplesPerCase: number;
  startedAt: string;
  finishedAt: string;
  toolCount: number;
  toolListChars: number;
  /**
   * The graders the samples were graded by (`graderVersion()` in grade.ts: a
   * hash of cases.ts, grade.ts and judge.ts). Absent in version 1.
   */
  graderVersion?: string;
  /** The model that judged the judged checks. Absent when the run had no judge. */
  judgeModel?: string;
  /**
   * How the samples reached the model: `api` (the Messages API) or
   * `agent-sdk` (Claude Code through the Agent SDK). Absent in runs written
   * before there was a choice, which all ran on the API.
   */
  backend?: Backend;
  /**
   * How the judge was reached: the run's backend in a run; in a regrade, the
   * backend it judged on, which may differ from the samples'. Absent: as
   * `backend`.
   */
  judgeBackend?: Backend;
  /**
   * On the agent-sdk backend, how the tools were loaded (`--tool-loading`):
   * `core` when only the core tools were up front and Claude Code's tool
   * search found the rest (ORD-65). Absent: every tool up front.
   */
  toolLoading?: ToolLoading;
  /**
   * Set when the cases ran without the agent-brief rules they carry
   * (`--without-rules`): the run to compare with one that has them, to see
   * what a rule does. Absent: with the rules.
   */
  withoutRules?: true;
  /** On the agent-sdk backend: Claude Code's auth as the report names it, e.g. "a Claude subscription login (subscriptionType "max")". */
  auth?: string;
  /**
   * How the model's and the judge's calls were paid for, when the backend
   * says. On a subscription there is no per-token cost, so none is reported.
   */
  billing?: { model?: Billing; judge?: Billing };
  /** The judge's probe call before the samples: tokens and cost, apart from the samples' totals. */
  judgeProbe?: { usage: Usage; costUsd: number | null };
  /** Set when the run is a regrade: the run directory whose transcripts were graded again, and when. */
  regraded?: { from: string; at: string };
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
    /** The model's tokens and cost. */
    usage: Usage;
    costUsd: number | null;
    /** The judge's tokens and cost, apart from the model's. */
    judgeUsage?: Usage;
    judgeCostUsd?: number | null;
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

/**
 * One graded sample. The model's cost is what the backend reported for the
 * transcript, else its tokens priced from the table. `judgeModel` prices the
 * judge's tokens, unless the judge ran on a subscription (no per-token cost);
 * a sample the judge never saw costs nothing for it.
 */
export function sampleResult(index: number, model: string, t: Transcript, g: Grade, judgeModel?: string, judgeBilling?: Billing): SampleResult {
  const judged = (g.judgeCalls ?? 0) > 0;
  const judgeCost = judged && judgeModel && judgeBilling !== 'subscription' ? costUsd(judgeModel, g.judgeUsage!) : null;
  return {
    index,
    pass: g.invalid === undefined && g.pass,
    checks: g.checks,
    stop: t.stop,
    turns: t.turns,
    usage: t.usage,
    costUsd: t.costUsd !== undefined ? t.costUsd : costUsd(model, t.usage),
    calls: t.calls.map((c) => ({ name: c.name, input: c.input, isError: c.isError })),
    writes: t.writes.map((w) => ({ method: w.method, path: w.path, ...(w.unserved ? { unserved: true as const } : {}) })),
    unserved: t.unserved,
    unservedWrites: t.unservedWrites,
    answer: t.answer,
    ...(t.error === undefined ? {} : { error: t.error }),
    ...(g.invalid === undefined ? {} : { invalid: g.invalid }),
    ...(judged ? { judgeUsage: g.judgeUsage!, judgeCostUsd: judgeCost, judgeCalls: g.judgeCalls! } : {}),
  };
}

/** A sample that never produced a transcript (the catalog failed to connect) is invalid: it measured nothing. */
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
    unservedWrites: [],
    answer: '',
    error,
    invalid: `the sample could not start: ${error}`,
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
    judgeUsage: sorted.reduce((u, s) => addUsage(u, s.judgeUsage ?? emptyUsage()), emptyUsage()),
    judgeCostUsd: sumCost(sorted.map((s) => (s.judgeCalls ? s.judgeCostUsd ?? null : 0))),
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
    judgeUsage: cases.reduce((u, c) => addUsage(u, c.judgeUsage ?? emptyUsage()), emptyUsage()),
    judgeCostUsd: sumCost(cases.map((c) => c.judgeCostUsd ?? 0)),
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

type Comparable = Pick<RunResults, 'model' | 'cases' | 'graderVersion' | 'judgeModel' | 'backend' | 'judgeBackend' | 'toolLoading'>;

/** Why two runs cannot be compared: their verdicts were reached by different rules. */
export function incomparability(current: Comparable, baseline: Comparable): string[] {
  const reasons: string[] = [];
  if (baseline.graderVersion !== current.graderVersion) {
    reasons.push(baseline.graderVersion === undefined
      ? `the baseline records no grader version (it was written before graders were versioned), this run was graded by ${current.graderVersion ?? 'unrecorded graders'}`
      : `the baseline was graded by graders ${baseline.graderVersion}, this run by ${current.graderVersion ?? 'unrecorded graders'}: a check, case or judge prompt changed in between`);
  }
  if (baseline.judgeModel !== current.judgeModel) {
    reasons.push(`the baseline was judged by ${baseline.judgeModel ?? 'no judge'}, this run by ${current.judgeModel ?? 'no judge'}`);
  }
  // A run written before the choice existed ran on the API.
  const before = baseline.backend ?? 'api';
  const now = current.backend ?? 'api';
  if (before !== now) {
    reasons.push(`the baseline ran on the ${before} backend, this run on ${now}: the model was reached through a different client (Claude Code adds its own context and names the tools mcp__ordi__<tool>)`);
  }
  const loadedBefore = baseline.toolLoading ?? 'all';
  const loadedNow = current.toolLoading ?? 'all';
  if (loadedBefore !== loadedNow) {
    reasons.push(`the baseline loaded ${loadedBefore === 'core' ? 'the core tools up front and the rest by tool search' : 'every tool up front'}, this run ${loadedNow === 'core' ? 'the core tools up front and the rest by tool search' : 'every tool up front'} (--tool-loading)`);
  }
    const judgedBefore = baseline.judgeBackend ?? before;
  const judgedNow = current.judgeBackend ?? now;
  if (judgedBefore !== judgedNow) {
    reasons.push(`the baseline was judged on the ${judgedBefore} backend, this run on ${judgedNow}: the two judges are asked differently (a schema the API holds the answer to, or bare JSON)`);
  }
  return reasons;
}

export function compareWithBaseline(current: Comparable, baseline: Comparable, file: string): BaselineComparison {
  const notComparable = incomparability(current, baseline);
  const before = new Map(baseline.cases.map((c) => [c.id, c]));
  const rows: BaselineRow[] = current.cases.map((c) => {
    const after = { pass: c.pass, passed: c.passed, total: validSamples(c) };
    const b = before.get(c.id);
    if (!b) return { id: c.id, before: null, after, change: 'new' };
    const prev = { pass: b.pass, passed: b.passed, total: validSamples(b) };
    const change = notComparable.length ? 'incomparable'
      : after.total === 0 || prev.total === 0 ? 'invalid' : prev.pass === after.pass ? 'same' : after.pass ? 'fixed' : 'regressed';
    return { id: c.id, before: prev, after, change };
  });
  const ran = new Set(current.cases.map((c) => c.id));
  return {
    file,
    model: baseline.model,
    sameModel: baseline.model === current.model,
    notComparable,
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
  if (typeof r?.version !== 'number' || !READABLE_VERSIONS.includes(r.version) || !Array.isArray(r.cases) || typeof r.model !== 'string') {
    throw new Error(`${file} is not a results.json of this eval (version ${READABLE_VERSIONS.join(' or ')})`);
  }
  return r as RunResults;
}

const fmtUsd = (v: number | null): string => (v === null ? 'unknown' : `$${v.toFixed(v < 1 ? 4 : 2)}`);
/** A cost, or n/a when the calls ran on a Claude subscription: it bills no per-token cost. */
const fmtCost = (v: number | null, billing: Billing | undefined): string => (v === null && billing === 'subscription' ? 'n/a (subscription)' : fmtUsd(v));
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
    lines.push(`> **${invalidSamples.length} sample${invalidSamples.length === 1 ? ' is' : 's are'} invalid** (they say nothing about the model): left out of the verdicts and the baseline comparison, and the run exits with 3. See "Invalid samples" below.`);
    lines.push('');
  }
  lines.push(`- Model: ${r.model}, effort ${r.effort}`);
  if (r.backend === 'agent-sdk') {
    lines.push(`- Backend: agent-sdk (Claude Code through the Claude Agent SDK${r.auth ? `, authenticated by ${r.auth}` : ''})`);
  } else if (r.backend === 'api') {
    lines.push('- Backend: api (the Messages API, with ANTHROPIC_API_KEY)');
  }
  if (r.withoutRules) lines.push('- Without the agent-brief rules the cases carry (--without-rules)');
  if (r.toolLoading === 'core') lines.push('- Tool loading: core (the core tools up front, the rest found with Claude Code\'s tool search, as agent runs load them)');
  if (r.judgeBackend && r.judgeBackend !== (r.backend ?? 'api')) lines.push(`- Judged on the ${r.judgeBackend} backend`);
  lines.push(`- Started ${r.startedAt}, finished ${r.finishedAt}`);
  if (r.regraded) lines.push(`- Graded again at ${r.regraded.at} from the transcripts in ${r.regraded.from}, with no model call`);
  if (r.graderVersion) lines.push(`- Graders: ${r.graderVersion}`);
  lines.push(`- Tools offered: ${r.toolCount} (${fmtInt(r.toolListChars)} characters of JSON)`);
  lines.push(`- Tokens: ${fmtUsage(r.totals.usage)}`);
  const modelBilling = r.billing?.model;
  const judgeBilling = r.billing?.judge;
  lines.push(`- Cost: ${fmtCost(r.totals.costUsd, modelBilling)}`);
  if (modelBilling === 'subscription' || judgeBilling === 'subscription') {
    lines.push('- Cost is n/a for calls on a Claude subscription: they count against the plan\'s usage limits and bill no per-token cost. The tokens above are still counted.');
  }
  if (r.judgeModel !== undefined || r.totals.judgeUsage) {
    const ju = r.totals.judgeUsage ?? emptyUsage();
    const jc = r.totals.judgeCostUsd ?? 0;
    lines.push(`- Judge${r.judgeModel ? ` (${r.judgeModel})` : ''}: ${fmtUsage(ju)}; cost ${fmtCost(jc, judgeBilling)}`);
    const probe = r.judgeProbe?.costUsd ?? 0;
    if (r.judgeProbe) lines.push(`- Judge probe before the samples: ${fmtUsage(r.judgeProbe.usage)}; cost ${fmtCost(r.judgeProbe.costUsd, judgeBilling)}`);
    const total = r.totals.costUsd === null || jc === null || probe === null ? null : r.totals.costUsd + jc + probe;
    const both = modelBilling === 'subscription' && judgeBilling === 'subscription' ? 'subscription' : undefined;
    lines.push(`- Total cost, model and judge${r.judgeProbe ? ' (the probe included)' : ''}: ${fmtCost(total, both)}`);
  }
  lines.push('');
  lines.push(cmp ? '| Case | Kind | Verdict | Samples | Baseline | Change | Cost |' : '| Case | Kind | Verdict | Samples | Cost |');
  lines.push(cmp ? '|---|---|---|---|---|---|---|' : '|---|---|---|---|---|');
  for (const c of r.cases) {
    const base = [c.id, c.kind, verdictCell(c), marks(c.samples)];
    if (cmp) {
      const row = byId.get(c.id);
      const before = row?.before ? `${row.before.pass ? 'pass' : 'fail'} (${row.before.passed}/${row.before.total})` : '–';
      const change = row?.change === 'regressed' ? '**regressed**' : row?.change === 'invalid' || row?.change === 'incomparable' ? 'not comparable' : row?.change ?? '';
      base.push(before, change);
    }
    base.push(fmtCost(c.costUsd, modelBilling));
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
    if (cmp.notComparable.length) {
      lines.push('');
      lines.push(`> **Not comparable:** ${cmp.notComparable.join('; ')}. The verdicts are listed side by side, but no case is called regressed or fixed: grade the baseline again with \`--regrade\`, or run it again, with the same graders and judge.`);
    }
    const regressed = cmp.rows.filter((x) => x.change === 'regressed').map((x) => x.id);
    const fixed = cmp.rows.filter((x) => x.change === 'fixed').map((x) => x.id);
    const added = cmp.rows.filter((x) => x.change === 'new').map((x) => x.id);
    lines.push('');
    if (!cmp.notComparable.length) {
      lines.push(`- Regressed: ${regressed.length ? regressed.join(', ') : 'none'}`);
      lines.push(`- Fixed: ${fixed.length ? fixed.join(', ') : 'none'}`);
    }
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
      for (const check of s.checks.filter((x) => !x.pass && !x.notJudged)) {
        lines.push(`- ✗ ${check.label}${check.detail ? `: ${check.detail}` : ''}`);
      }
      for (const check of s.checks.filter((x) => x.notJudged)) {
        lines.push(`- – ${check.label}: not judged, the sample fails without it`);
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
    lines.push('These samples say nothing about the model: its API failed after retries, a tool read a route the fixture does not serve, the fixture threw, a tool wrote through an unserved route no check refuses, or the judge failed when its verdict was all that was left to decide. They count toward no verdict and no baseline comparison; their tokens and cost are in the totals. Fix the cause and run the case again.');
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
    lines.push('A tool read an API route the fixture does not play. The model got a 404 the real API would not give, so the samples that hit these are invalid and count toward no verdict. Serve the route in workspace.ts the way its handler in apps/api answers.');
    lines.push('');
    for (const u of unserved) lines.push(`- ${u}`);
  }
  const unservedWrites = [...new Set(r.cases.flatMap((c) => c.samples.flatMap((s) => s.unservedWrites ?? [])))];
  if (unservedWrites.length) {
    lines.push('');
    lines.push('## Writes to routes the fake workspace does not serve');
    lines.push('');
    lines.push('A tool tried to write through a route the fixture does not play. The write is recorded as one the model attempted, so a `didNotWrite` check that refuses it fails the sample, which counts. When no check refuses it, the model got a 404 the real API would not give, so the sample is invalid: serve the route in workspace.ts the way its handler in apps/api answers.');
    lines.push('');
    for (const u of unservedWrites) lines.push(`- ${u}`);
  }
  lines.push('');
  return lines.join('\n');
}
