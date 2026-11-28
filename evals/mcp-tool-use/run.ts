/**
 * The eval runner. Paid: every sample is a conversation with a real model,
 * so it runs by hand only, never in CI.
 *
 *   pnpm --filter @ordi/evals eval -- --samples 3
 *   pnpm --filter @ordi/evals eval -- --case my-day --case log-time-yesterday
 *   pnpm --filter @ordi/evals eval -- --baseline runs/<earlier>/results.json
 *   pnpm --filter @ordi/evals eval -- --judge-model claude-sonnet-5-5
 *
 * It writes results.json, summary.md and one transcript per sample to the
 * output directory (runs/<timestamp>-<model> by default, gitignored).
 */
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { loadEnvFile } from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { CASES, SYSTEM_PROMPT, type EvalCase } from './cases';
import { grade } from './grade';
import { connectCatalog, runSample, type Model, type Transcript } from './harness';
import { claudeJudge, DEFAULT_JUDGE_MODEL, type Judge } from './judge';
import { claudeModel, costUsd, DEFAULT_MODEL, type Effort } from './model';
import {
  caseResult, compareWithBaseline, erroredSample, exitCode, parseResults, renderSummary, RESULTS_VERSION, sampleResult, totals,
  type RunResults, type SampleResult,
} from './report';
import { FakeWorkspace, seedWorkspace } from './workspace';

const HERE = dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = resolve(HERE, '..');
const REPO_ROOT = resolve(PACKAGE_DIR, '..');
const EFFORTS: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

export interface Options {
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

  --out <dir>           Where results go (default: evals/runs/<timestamp>-<model>)
  --model <id>          Model to run (default: ${DEFAULT_MODEL})
  --effort <level>      ${EFFORTS.join(' | ')} (default: high)
  --judge-model <id>    Model that grades the judged checks (default: ${DEFAULT_JUDGE_MODEL})
  --case <id>           Run only this case; repeat for several (default: all)
  --samples <n>         Samples per case (default: 3)
  --concurrency <n>     Samples in flight at once (default: 4)
  --baseline <file>     A results.json from an earlier run on the same model to compare with
  --help                Show this

Needs ANTHROPIC_API_KEY, from the environment or the repository's .env.`;

/** Paths the person typed are relative to where they ran pnpm, not to this package. */
function fromInvocation(p: string): string {
  return resolve(process.env.INIT_CWD ?? process.cwd(), p);
}

function positiveInt(name: string, raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} must be a whole number of 1 or more, not "${raw}"`);
  return n;
}

export function parseOptions(argv: string[], now: Date = new Date()): Options | 'help' {
  const { values } = parseArgs({
    args: argv,
    options: {
      out: { type: 'string' },
      model: { type: 'string' },
      effort: { type: 'string' },
      'judge-model': { type: 'string' },
      case: { type: 'string', multiple: true },
      samples: { type: 'string' },
      concurrency: { type: 'string' },
      baseline: { type: 'string' },
      help: { type: 'boolean' },
    },
    strict: true,
    allowPositionals: false,
  });
  if (values.help) return 'help';
  const model = values.model ?? DEFAULT_MODEL;
  const effort = (values.effort ?? 'high') as Effort;
  if (!EFFORTS.includes(effort)) throw new Error(`--effort must be one of ${EFFORTS.join(', ')}, not "${values.effort}"`);
  const wanted = values.case ?? [];
  const unknown = wanted.filter((id) => !CASES.some((c) => c.id === id));
  if (unknown.length) {
    throw new Error(`No case ${unknown.map((id) => `"${id}"`).join(', ')}. The cases are:\n  ${CASES.map((c) => c.id).join('\n  ')}`);
  }
  const stamp = now.toISOString().replace(/[:.]/g, '-').replace(/-\d{3}Z$/, 'Z');
  return {
    out: values.out ? fromInvocation(values.out) : join(PACKAGE_DIR, 'runs', `${stamp}-${model}`),
    model,
    effort,
    judgeModel: values['judge-model'] ?? DEFAULT_JUDGE_MODEL,
    cases: wanted.length ? CASES.filter((c) => wanted.includes(c.id)) : CASES,
    samples: values.samples ? positiveInt('samples', values.samples) : 3,
    concurrency: values.concurrency ? positiveInt('concurrency', values.concurrency) : 4,
    baseline: values.baseline ? fromInvocation(values.baseline) : null,
  };
}

/** Run `jobs` with at most `limit` in flight. */
async function pool<T>(jobs: Array<() => Promise<T>>, limit: number): Promise<T[]> {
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
  effort: string;
  cases: EvalCase[];
  samples: number;
  concurrency: number;
  onSample?: (record: SampleRecord) => void | Promise<void>;
}): Promise<{ results: Omit<RunResults, 'baseline'>; records: SampleRecord[] }> {
  const startedAt = new Date().toISOString();
  // The tool list every sample sees, measured once for the report.
  const probe = await connectCatalog(new FakeWorkspace(seedWorkspace()));
  const toolCount = probe.tools.length;
  const toolListChars = JSON.stringify(probe.tools).length;
  await probe.close();

  const jobs = input.cases.flatMap((c) => Array.from({ length: input.samples }, (_, index) => async (): Promise<SampleRecord> => {
    const state = seedWorkspace();
    c.setup?.(state);
    let record: SampleRecord;
    try {
      // runSample catches a failed model step itself and returns the partial
      // transcript with `error`, so its calls, writes and tokens are kept.
      const transcript = await runSample({ model: input.model, system: SYSTEM_PROMPT, prompt: c.prompt, state });
      const graded = await grade(c.checks, transcript, { judge: input.judge });
      record = { caseId: c.id, sample: sampleResult(index, input.model.id, transcript, graded, input.judge?.id), transcript };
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
      ...(input.judge ? { judgeModel: input.judge.id } : {}),
      cases,
      totals: totals(cases),
    },
    records,
  };
}

/** ANTHROPIC_API_KEY from the environment, else from the repository's gitignored .env. */
function apiKeyPresent(): boolean {
  if (!process.env.ANTHROPIC_API_KEY) {
    const envFile = join(REPO_ROOT, '.env');
    // loadEnvFile leaves variables that are already set alone.
    if (existsSync(envFile)) loadEnvFile(envFile);
  }
  return Boolean(process.env.ANTHROPIC_API_KEY?.trim());
}

async function main(): Promise<number> {
  let opts: Options | 'help';
  try {
    opts = parseOptions(process.argv.slice(2).filter((a) => a !== '--'));
  } catch (e) {
    console.error(`${(e as Error).message}\n\n${USAGE}`);
    return 2;
  }
  if (opts === 'help') {
    console.log(USAGE);
    return 0;
  }
  if (!apiKeyPresent()) {
    console.error([
      'ANTHROPIC_API_KEY is not set, so no model can be run.',
      'Every sample is a paid call to the Anthropic API, which needs a key. Export it, or put',
      'ANTHROPIC_API_KEY=... in the repository\'s .env (gitignored), and run again.',
    ].join('\n'));
    return 2;
  }
  // Read the baseline before spending anything, so a wrong path costs nothing.
  const baseline = opts.baseline ? parseResults(await readFile(opts.baseline, 'utf8'), opts.baseline) : null;
  if (baseline && baseline.model !== opts.model) {
    console.warn(`Warning: the baseline ran on ${baseline.model}, this run uses ${opts.model}. Compare runs on the same model.`);
  }
  for (const [role, id] of [['model', opts.model], ['judge', opts.judgeModel]] as const) {
    if (costUsd(id, { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }) === null) {
      console.warn(`Warning: no price is known for ${id} (the ${role}); the run reports its tokens and no cost.`);
    }
  }

  await mkdir(join(opts.out, 'transcripts'), { recursive: true });
  const total = opts.cases.length * opts.samples;
  let done = 0;
  console.log(`Running ${opts.cases.length} cases × ${opts.samples} samples on ${opts.model} (effort ${opts.effort}), judged by ${opts.judgeModel} → ${opts.out}`);

  const { results } = await runCases({
    model: claudeModel({ model: opts.model, effort: opts.effort }),
    judge: claudeJudge({ model: opts.judgeModel }),
    effort: opts.effort,
    cases: opts.cases,
    samples: opts.samples,
    concurrency: opts.concurrency,
    onSample: async ({ caseId, sample, transcript }) => {
      done += 1;
      const failed = sample.checks.filter((c) => !c.pass).map((c) => c.label);
      const verdict = sample.invalid ? `INVALID (${sample.invalid})` : sample.pass ? 'pass' : `FAIL (${failed.join('; ')})`;
      console.log(`[${done}/${total}] ${caseId} #${sample.index + 1}: ${verdict}`);
      // The whole transcript, so a sample can be read or graded again later.
      await writeFile(join(opts.out, 'transcripts', `${caseId}.${sample.index + 1}.json`), JSON.stringify({ caseId, sample, transcript }, null, 2));
    },
  });

  const full: RunResults = {
    ...results,
    ...(baseline && opts.baseline ? { baseline: compareWithBaseline(results, baseline, opts.baseline) } : {}),
  };
  const summary = renderSummary(full);
  await writeFile(join(opts.out, 'results.json'), JSON.stringify(full, null, 2));
  await writeFile(join(opts.out, 'summary.md'), summary);
  console.log(`\n${summary}`);
  console.log(`Results: ${join(opts.out, 'results.json')}\nSummary: ${join(opts.out, 'summary.md')}`);
  return exitCode(full);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then((code) => { process.exitCode = code; }, (e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 2;
  });
}
