/**
 * The eval runner. Paid: every sample is a conversation with a real model,
 * so it runs by hand only, never in CI.
 *
 *   pnpm --filter @ordi/evals eval -- --samples 3
 *   pnpm --filter @ordi/evals eval -- --case my-day --case log-time-yesterday
 *   pnpm --filter @ordi/evals eval -- --baseline runs/<earlier>/results.json
 *   pnpm --filter @ordi/evals eval -- --judge-model claude-sonnet-5-5
 *   pnpm --filter @ordi/evals eval -- --regrade runs/<earlier>
 *   pnpm --filter @ordi/evals eval -- --backend=api
 *
 * The default backend, agent-sdk, runs the model and the judge through the
 * Claude Agent SDK on whatever Claude auth the machine has: a Claude
 * subscription login, or ANTHROPIC_API_KEY in the environment. `--backend=api`
 * calls the Messages API with ANTHROPIC_API_KEY (from the environment or the
 * repository's .env), as the runner always did.
 *
 * It writes results.json, summary.md and one transcript per sample to the
 * output directory (runs/<timestamp>-<model> by default, gitignored).
 *
 * Before the first sample it asks the judge one probe question, so a judge
 * that cannot answer, or a machine with no Claude auth, stops the run (exit
 * 2) before any model is paid for.
 * `--regrade <runDir>` grades the transcripts of an earlier run again with
 * today's graders and the judge, calls no model, and writes a new
 * results.json and summary.md into <runDir>/regraded-<timestamp> (or --out).
 */
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { loadEnvFile } from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  agentSdkJudge, agentSdkModel, BACKENDS, DEFAULT_BACKEND, DEFAULT_TOOL_LOADING, isNoAuthError, NO_AUTH_HELP, TOOL_LOADINGS,
  type Backend, type BilledJudge, type Billing, type ToolLoading,
} from './agent-sdk';
import { caseOn, CASES, casesFor, systemFor, type EvalCase } from './cases';
import { grade, graderVersion } from './grade';
import { catalogFor, connectCatalog, emptyUsage, runSample, toolListChars as listChars, type Model, type Transcript } from './harness';
import { claudeJudge, DEFAULT_JUDGE_MODEL, probeJudge, type Judge } from './judge';
import { claudeModel, costUsd, DEFAULT_MODEL, type Effort } from './model';
import {
  caseResult, compareWithBaseline, erroredSample, exitCode, incomparability, parseResults, renderSummary, RESULTS_VERSION, sampleResult, totals,
  type RunResults, type SampleResult,
} from './report';
import { DEFAULT_TODAY, FakeWorkspace, seedWorkspace } from './workspace';

const HERE = dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = resolve(HERE, '..');
const REPO_ROOT = resolve(PACKAGE_DIR, '..');
const EFFORTS: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

export interface Options {
  /** How the model and the judge are reached. */
  backend: Backend;
  /** Whether --backend was given: a regrade without it judges on the backend of the run it grades. */
  backendGiven: boolean;
  /** How the agent-sdk backend loads the tools: all up front, or the core up front and the rest by Claude Code's tool search (ORD-65). */
  toolLoading: ToolLoading;
  /** Run the cases without the agent-brief rules they add to the system prompt (`system`), to measure what a rule does. */
  withoutRules: boolean;
  /** Grade this earlier run directory again instead of running models. */
  regrade: string | null;
  out: string;
  model: string;
  effort: Effort;
  /** The model that decides the judged checks. */
  judgeModel: string;
  cases: EvalCase[];
  samples: number;
  concurrency: number;
  baseline: string | null;
}

const USAGE = `Usage: pnpm --filter @ordi/evals eval -- [options]

  --backend <name>      agent-sdk: Claude Code through the Claude Agent SDK, on whatever Claude auth
                        the machine has (a subscription login, or ANTHROPIC_API_KEY in the env).
                        api: the Messages API with ANTHROPIC_API_KEY. (default: ${DEFAULT_BACKEND})
  --tool-loading <how>  agent-sdk only. all (default): every tool's schema up front, Claude Code's tool
                        search off. core: as agent runs load them, the core tools up front and the
                        rest found with Claude Code's tool search (ORD-65)
  --without-rules       Run the cases without the agent rules they add to the system prompt
                        (their system), for a run to compare with one that has them
  --out <dir>           Where results go (default: evals/runs/<timestamp>-<model>)
  --model <id>          Model to run (default: ${DEFAULT_MODEL})
  --effort <level>      ${EFFORTS.join(' | ')} (default: high)
  --judge-model <id>    Model that grades the judged checks (default: ${DEFAULT_JUDGE_MODEL})
  --case <id>           Run only this case; repeat for several (default: all)
  --samples <n>         Samples per case (default: 3)
  --concurrency <n>     Samples in flight at once (default: 4)
  --baseline <file>     A results.json from an earlier run on the same model to compare with
  --regrade <runDir>    Grade the transcripts of an earlier run again, with today's graders and
                        the judge; calls no model. Writes into <runDir>/regraded-<timestamp>
                        unless --out is given. Takes --backend, --case, --judge-model,
                        --concurrency, --baseline and --out.
  --help                Show this

agent-sdk needs Claude Code to be logged in (run \`claude\`, then /login) or ANTHROPIC_API_KEY
exported; api needs ANTHROPIC_API_KEY, from the environment or the repository's .env.`;

/** Paths the person typed are relative to where they ran pnpm, not to this package. */
function fromInvocation(p: string): string {
  return resolve(process.env.INIT_CWD ?? process.cwd(), p);
}

function positiveInt(name: string, raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} must be a whole number of 1 or more, not "${raw}"`);
  return n;
}

/** `--tool-loading`: all unless it says core. */
export function parseToolLoading(raw: string | undefined): ToolLoading {
  if (raw === undefined) return DEFAULT_TOOL_LOADING;
  if (!(TOOL_LOADINGS as string[]).includes(raw)) throw new Error(`--tool-loading must be one of ${TOOL_LOADINGS.join(', ')}, not "${raw}"`);
  return raw as ToolLoading;
}

/** `--backend`: agent-sdk unless it says api. */
export function parseBackend(raw: string | undefined): Backend {
  if (raw === undefined) return DEFAULT_BACKEND;
  if (!(BACKENDS as string[]).includes(raw)) throw new Error(`--backend must be one of ${BACKENDS.join(', ')}, not "${raw}"`);
  return raw as Backend;
}

export function parseOptions(argv: string[], now: Date = new Date()): Options | 'help' {
  const { values } = parseArgs({
    args: argv,
    options: {
      backend: { type: 'string' },
      'tool-loading': { type: 'string' },
      out: { type: 'string' },
      model: { type: 'string' },
      effort: { type: 'string' },
      'judge-model': { type: 'string' },
      case: { type: 'string', multiple: true },
      samples: { type: 'string' },
      concurrency: { type: 'string' },
      baseline: { type: 'string' },
      regrade: { type: 'string' },
      'without-rules': { type: 'boolean' },
      help: { type: 'boolean' },
    },
    strict: true,
    allowPositionals: false,
  });
  if (values.help) return 'help';
  const backend = parseBackend(values.backend);
  const toolLoading = parseToolLoading(values['tool-loading']);
  if (toolLoading === 'core' && backend === 'api') {
    throw new Error('--tool-loading=core needs the agent-sdk backend: the api backend sends every schema with each request and has no tool search of the client\'s to defer the rest to');
  }
  const model = values.model ?? DEFAULT_MODEL;
  const effort = (values.effort ?? 'high') as Effort;
  if (!EFFORTS.includes(effort)) throw new Error(`--effort must be one of ${EFFORTS.join(', ')}, not "${values.effort}"`);
  const wanted = values.case ?? [];
  const unknown = wanted.filter((id) => !CASES.some((c) => c.id === id));
  if (unknown.length) {
    throw new Error(`No case ${unknown.map((id) => `"${id}"`).join(', ')}. The cases are:\n  ${CASES.map((c) => c.id).join('\n  ')}`);
  }
  const coreOnly = values.regrade ? [] : CASES.filter((c) => wanted.includes(c.id) && c.toolLoading === 'core' && toolLoading !== 'core');
  if (coreOnly.length) {
    throw new Error(`${coreOnly.map((c) => c.id).join(', ')} measures only how agent runs load the tools: add --tool-loading=core`);
  }
  const stamp = now.toISOString().replace(/[:.]/g, '-').replace(/-\d{3}Z$/, 'Z');
  const regrade = values.regrade ? fromInvocation(values.regrade) : null;
  if (regrade) {
    // What a regrade cannot change: the samples are the ones the run made.
    const fixed = (['model', 'effort', 'samples', 'tool-loading', 'without-rules'] as const).filter((k) => values[k] !== undefined);
    if (fixed.length) throw new Error(`--regrade grades the samples an earlier run made, so it takes no ${fixed.map((k) => `--${k}`).join(', ')}`);
  }
  return {
    backend,
    backendGiven: values.backend !== undefined,
    toolLoading,
    withoutRules: values['without-rules'] === true,
    regrade,
    out: values.out ? fromInvocation(values.out) : regrade ? join(regrade, `regraded-${stamp}`) : join(PACKAGE_DIR, 'runs', `${stamp}-${model}`),
    model,
    effort,
    judgeModel: values['judge-model'] ?? DEFAULT_JUDGE_MODEL,
    // A regrade grades whatever the run made; a run leaves out what its tool loading cannot measure.
    cases: wanted.length ? CASES.filter((c) => wanted.includes(c.id)) : regrade ? CASES : casesFor(toolLoading),
    samples: values.samples ? positiveInt('samples', values.samples) : 3,
    concurrency: values.concurrency ? positiveInt('concurrency', values.concurrency) : 4,
    baseline: values.baseline ? fromInvocation(values.baseline) : null,
  };
}

/** Run `jobs` with at most `limit` in flight. */
export async function pool<T>(jobs: Array<() => Promise<T>>, limit: number): Promise<T[]> {
  const out: T[] = new Array(jobs.length);
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const i = next++;
      out[i] = await jobs[i]!();
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, jobs.length) }, worker));
  return out;
}

export interface SampleRecord {
  caseId: string;
  sample: SampleResult;
  /**
   * Absent only when the sample could not start (the catalog failed to
   * connect). A model step that fails later keeps the transcript up to then.
   */
  transcript?: Transcript;
}

/**
 * Run every sample of every case and grade it. No file or network access of
 * its own: the model decides what a sample costs, so a scripted model runs
 * this whole path in a test.
 */
export async function runCases(input: {
  model: Model;
  /** Grades the judged checks; a sample that needs one without it is invalid. */
  judge?: Judge;
  /** How the judge's calls are paid for: on a subscription they have no cost. */
  judgeBilling?: Billing;
  effort: string;
  cases: EvalCase[];
  samples: number;
  concurrency: number;
  /** Leave out the agent-brief rules the cases add to the system prompt (`system`, `--without-rules`). */
  withoutRules?: boolean;
  onSample?: (record: SampleRecord) => void | Promise<void>;
}): Promise<{ results: Omit<RunResults, 'baseline'>; records: SampleRecord[] }> {
  const startedAt = new Date().toISOString();
  // The tool list every sample sees, measured once for the report.
  const probe = await connectCatalog(new FakeWorkspace(seedWorkspace()));
  const toolCount = probe.tools.length;
  const toolListChars = listChars(probe.tools);
  await probe.close();

  const jobs = input.cases.flatMap((base) => Array.from({ length: input.samples }, (_, index) => async (): Promise<SampleRecord> => {
    // The sample's day: the model's client's, when it has a clock the harness
    // cannot set, else the default. The seed, prompt and checks move to it.
    const today = input.model.today?.() ?? DEFAULT_TODAY;
    const dated = caseOn(base, today);
    // Without the agent-brief lines the case adds to the system prompt.
    const c = input.withoutRules ? { ...dated, system: undefined } : dated;
    const state = seedWorkspace(today);
    c.setup?.(state);
    let record: SampleRecord;
    try {
      // runSample catches a failed model step itself and returns the partial
      // transcript with `error`, so its calls, writes and tokens are kept.
      const transcript = await runSample({ model: input.model, system: systemFor(c, today), prompt: c.prompt, state, catalog: catalogFor(c), faults: c.faults, reportSchema: c.reportSchema });
      transcript.clock = { today, ...(input.model.today ? { endedOn: input.model.today() } : {}) };
      const graded = await grade(c.checks, transcript, { judge: input.judge });
      record = { caseId: c.id, sample: sampleResult(index, input.model.id, transcript, graded, input.judge?.id, input.judgeBilling), transcript };
    } catch (e) {
      // Only a sample that could not start lands here (the catalog failed to
      // connect): invalid, since it measured nothing.
      record = { caseId: c.id, sample: erroredSample(index, input.model.id, (e as Error).message ?? String(e)) };
    }
    await input.onSample?.(record);
    return record;
  }));
  const records = await pool(jobs, input.concurrency);
  const cases = input.cases.map((c) => caseResult(c, records.filter((r) => r.caseId === c.id).map((r) => r.sample)));
  return {
    results: {
      version: RESULTS_VERSION,
      model: input.model.id,
      effort: input.effort,
      samplesPerCase: input.samples,
      startedAt,
      finishedAt: new Date().toISOString(),
      toolCount,
      toolListChars,
      graderVersion: graderVersion(),
      ...(input.judge ? { judgeModel: input.judge.id } : {}),
      cases,
      totals: totals(cases),
    },
    records,
  };
}

/** What a transcript file holds: everything `grade` and the report need to grade the sample again. */
export interface TranscriptFile {
  caseId: string;
  model: string;
  sample: SampleResult;
  transcript?: Transcript;
}

/** Writes one sample's transcript file, as a run does and a regrade reads back. */
export async function writeTranscript(dir: string, model: string, record: SampleRecord): Promise<void> {
  const file: TranscriptFile = { caseId: record.caseId, model, sample: record.sample, ...(record.transcript ? { transcript: record.transcript } : {}) };
  await writeFile(join(dir, 'transcripts', `${record.caseId}.${record.sample.index + 1}.json`), JSON.stringify(file, null, 2));
}

/**
 * Grade an earlier run again: every transcript it saved, with the current
 * cases' checks and the given judge. No model is called. A sample saved
 * without a transcript (it could not start) keeps its old result; a case
 * that no longer exists, or that `cases` leaves out, is skipped.
 */
export async function regradeRun(input: {
  dir: string;
  judge?: Judge;
  judgeBilling?: Billing;
  cases: EvalCase[];
  concurrency: number;
  now?: Date;
}): Promise<{ results: Omit<RunResults, 'baseline'>; records: SampleRecord[]; skipped: string[] }> {
  const old = parseResults(await readFile(join(input.dir, 'results.json'), 'utf8'), join(input.dir, 'results.json'));
  const names = (await readdir(join(input.dir, 'transcripts'))).filter((n) => n.endsWith('.json')).sort();
  const files = await Promise.all(names.map(async (n) => JSON.parse(await readFile(join(input.dir, 'transcripts', n), 'utf8')) as TranscriptFile));
  const byId = new Map(input.cases.map((c) => [c.id, c]));
  const skipped = [...new Set(files.filter((f) => !byId.has(f.caseId)).map((f) => f.caseId))];
  const kept = files.filter((f) => byId.has(f.caseId));
  const records = await pool(kept.map((f) => async (): Promise<SampleRecord> => {
    if (!f.transcript) return { caseId: f.caseId, sample: f.sample };
    // On the day the sample lived on: a transcript from before samples had a day lived on the default one.
    const graded = await grade(caseOn(byId.get(f.caseId)!, f.transcript.clock?.today ?? DEFAULT_TODAY).checks, f.transcript, { judge: input.judge });
    return { caseId: f.caseId, sample: sampleResult(f.sample.index, f.model ?? old.model, f.transcript, graded, input.judge?.id, input.judgeBilling), transcript: f.transcript };
  }), input.concurrency);
  const cases = input.cases
    .filter((c) => records.some((r) => r.caseId === c.id))
    .map((c) => caseResult(c, records.filter((r) => r.caseId === c.id).map((r) => r.sample)));
  const { baseline: _baseline, judgeModel: _judgeModel, judgeProbe: _judgeProbe, billing: oldBilling, ...meta } = old;
  // The model's samples keep the billing of the run that made them; the judge's is this regrade's.
  const billing = { ...(oldBilling?.model ? { model: oldBilling.model } : {}), ...(input.judgeBilling ? { judge: input.judgeBilling } : {}) };
  return {
    results: {
      ...meta,
      ...(Object.keys(billing).length ? { billing } : {}),
      version: RESULTS_VERSION,
      graderVersion: graderVersion(),
      ...(input.judge ? { judgeModel: input.judge.id } : {}),
      regraded: { from: input.dir, at: (input.now ?? new Date()).toISOString() },
      cases,
      totals: totals(cases),
    },
    records,
    skipped,
  };
}

/** ANTHROPIC_API_KEY from the environment, else from the repository's gitignored .env. */
export function apiKeyPresent(): boolean {
  if (!process.env.ANTHROPIC_API_KEY) {
    const envFile = join(REPO_ROOT, '.env');
    // loadEnvFile leaves variables that are already set alone.
    if (existsSync(envFile)) loadEnvFile(envFile);
  }
  return Boolean(process.env.ANTHROPIC_API_KEY?.trim());
}

/** What main reaches outside itself, so a test can run it offline with a scripted model and judge. */
export interface MainDeps {
  /** Whether ANTHROPIC_API_KEY is set; asked on the api backend only. */
  hasKey: () => boolean;
  model: (opts: { model: string; effort: Effort; backend: Backend; toolLoading: ToolLoading }) => Model;
  judge: (opts: { model: string; backend: Backend }) => Judge;
  log: (line: string) => void;
  warn: (line: string) => void;
  error: (line: string) => void;
  now: () => Date;
}

const DEFAULT_DEPS: MainDeps = {
  hasKey: apiKeyPresent,
  model: (o) => (o.backend === 'api' ? claudeModel(o) : agentSdkModel(o)),
  judge: (o) => (o.backend === 'api' ? claudeJudge(o) : agentSdkJudge(o)),
  log: (l) => console.log(l),
  warn: (l) => console.warn(l),
  error: (l) => console.error(l),
  now: () => new Date(),
};

export async function main(argv: string[], deps: Partial<MainDeps> = {}): Promise<number> {
  const d: MainDeps = { ...DEFAULT_DEPS, ...deps };
  let opts: Options | 'help';
  try {
    opts = parseOptions(argv.filter((a) => a !== '--'), d.now());
  } catch (e) {
    d.error(`${(e as Error).message}\n\n${USAGE}`);
    return 2;
  }
  if (opts === 'help') {
    d.log(USAGE);
    return 0;
  }
  if (opts.regrade && !existsSync(join(opts.regrade, 'results.json'))) {
    d.error(`${opts.regrade} holds no results.json: --regrade takes the output directory of an earlier run.`);
    return 2;
  }
  // The samples' backend: this run's, or in a regrade the graded run's (before
  // there was a choice, every run was on the api). The judge's: --backend, or
  // in a regrade without it the samples' backend, so a regrade judges as the
  // run did.
  let runBackend: Backend = opts.backend;
  let runToolLoading: ToolLoading = opts.toolLoading;
  if (opts.regrade) {
    try {
      const file = join(opts.regrade, 'results.json');
      const old = parseResults(await readFile(file, 'utf8'), file);
      runBackend = old.backend ?? 'api';
      runToolLoading = old.toolLoading ?? DEFAULT_TOOL_LOADING;
    } catch (e) {
      d.error((e as Error).message);
      return 2;
    }
  }
  const backend: Backend = opts.regrade && !opts.backendGiven ? runBackend : opts.backend;
  // On agent-sdk the auth is Claude Code's own: the probe below finds out whether it has any.
  if (backend === 'api' && !d.hasKey()) {
    d.error([
      'ANTHROPIC_API_KEY is not set, so no model can be run on the api backend.',
      'Every sample is a paid call to the Anthropic API, which needs a key. Export it, or put',
      'ANTHROPIC_API_KEY=... in the repository\'s .env (gitignored), and run again.',
      'Or leave --backend=api out, to run through the Claude Agent SDK on Claude Code\'s own login.',
    ].join('\n'));
    return 2;
  }
  // Read the baseline before spending anything, so a wrong path costs nothing.
  let baseline: RunResults | null = null;
  try {
    baseline = opts.baseline ? parseResults(await readFile(opts.baseline, 'utf8'), opts.baseline) : null;
  } catch (e) {
    d.error((e as Error).message);
    return 2;
  }
  if (baseline && !opts.regrade && baseline.model !== opts.model) {
    d.warn(`Warning: the baseline ran on ${baseline.model}, this run uses ${opts.model}. Compare runs on the same model.`);
  }
  if (baseline) {
    const reasons = incomparability({
      model: opts.model, cases: [], graderVersion: graderVersion(), judgeModel: opts.judgeModel, backend: runBackend, judgeBackend: backend, toolLoading: runToolLoading,
    }, baseline);
    if (reasons.length) d.warn(`Warning: this run will not be comparable with the baseline: ${reasons.join('; ')}.`);
  }
  for (const [role, id] of [...(opts.regrade ? [] : [['model', opts.model] as const]), ['judge', opts.judgeModel] as const]) {
    if (costUsd(id, emptyUsage()) === null) {
      d.warn(`Warning: no price is known for ${id} (the ${role}); the run reports its tokens and no cost.`);
    }
  }

  // One small judge call before any sample is paid for: a judge that fails
  // here would void every judged sample after the model had been paid.
  const judge = d.judge({ model: opts.judgeModel, backend });
  const probe = await probeJudge(judge);
  if (!probe.ok) {
    const failed = `The judge (${judge.id}) failed its probe call, so no sample was run: ${probe.error}`;
    d.error(isNoAuthError(probe.error) ? `${failed}\n${NO_AUTH_HELP}` : failed);
    return 2;
  }
  if (probe.verdict !== 'pass') {
    d.warn(`Warning: the judge (${judge.id}) failed a probe text it should pass; its verdicts may be off.`);
  }
  // The agent-sdk judge learns from its first call where the machine's auth comes from and how it bills.
  const billing = (judge as Partial<BilledJudge>).billing?.();
  const authSource = (judge as Partial<BilledJudge>).authSource?.();
  const judgeProbe = { usage: probe.usage, costUsd: billing === 'subscription' ? null : costUsd(judge.id, probe.usage) };

  let results: Omit<RunResults, 'baseline'>;
  if (opts.regrade) {
    await mkdir(opts.out, { recursive: true });
    d.log(`Grading the transcripts in ${opts.regrade} again, judged by ${opts.judgeModel}, with no model call → ${opts.out}`);
    const regraded = await regradeRun({ dir: opts.regrade, judge, judgeBilling: billing, cases: opts.cases, concurrency: opts.concurrency, now: d.now() });
    if (regraded.skipped.length) d.warn(`Skipped transcripts of cases that are not run here: ${regraded.skipped.join(', ')}`);
    results = { ...regraded.results, judgeBackend: backend, judgeProbe };
  } else {
    await mkdir(join(opts.out, 'transcripts'), { recursive: true });
    const total = opts.cases.length * opts.samples;
    let done = 0;
    const via = `${backend} backend${opts.toolLoading === 'core' ? ', core tools up front' : ''}${opts.withoutRules ? ', without the cases\' rules' : ''}${billing ? `, ${billing === 'subscription' ? 'a Claude subscription' : 'priced per token'}` : ''}`;
    d.log(`Running ${opts.cases.length} cases × ${opts.samples} samples on ${opts.model} (effort ${opts.effort}, ${via}), judged by ${opts.judgeModel} → ${opts.out}`);
    const out = opts.out;
    const model = d.model({ model: opts.model, effort: opts.effort, backend, toolLoading: opts.toolLoading });
    const ran = await runCases({
      model,
      judge,
      judgeBilling: billing,
      effort: opts.effort,
      cases: opts.cases,
      withoutRules: opts.withoutRules,
      samples: opts.samples,
      concurrency: opts.concurrency,
      onSample: async (record) => {
        const { caseId, sample } = record;
        done += 1;
        const failed = sample.checks.filter((c) => !c.pass && !c.notJudged).map((c) => c.label);
        const verdict = sample.invalid ? `INVALID (${sample.invalid})` : sample.pass ? 'pass' : `FAIL (${failed.join('; ')})`;
        d.log(`[${done}/${total}] ${caseId} #${sample.index + 1}: ${verdict}`);
        // The whole transcript, so a sample can be read or graded again later.
        await writeTranscript(out, model.id, record);
      },
    });
    results = {
      ...ran.results,
      backend,
      judgeBackend: backend,
      ...(opts.toolLoading === 'core' ? { toolLoading: opts.toolLoading } : {}),
      ...(opts.withoutRules ? { withoutRules: true } : {}),
      ...(authSource ? { auth: authSource } : {}),
      // One machine, one auth: the model's samples bill as the judge's probe did.
      ...(billing ? { billing: { model: billing, judge: billing } } : {}),
      judgeProbe,
    };
  }

  const full: RunResults = {
    ...results,
    ...(baseline && opts.baseline ? { baseline: compareWithBaseline(results, baseline, opts.baseline) } : {}),
  };
  const summary = renderSummary(full);
  await writeFile(join(opts.out, 'results.json'), JSON.stringify(full, null, 2));
  await writeFile(join(opts.out, 'summary.md'), summary);
  d.log(`\n${summary}`);
  d.log(`Results: ${join(opts.out, 'results.json')}\nSummary: ${join(opts.out, 'summary.md')}`);
  return exitCode(full);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 2;
  });
}
