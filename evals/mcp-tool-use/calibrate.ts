/**
 * Calibrates the judge against its table. Paid, and run by hand only:
 *
 *   pnpm --filter @ordi/evals judge:calibrate
 *   pnpm --filter @ordi/evals judge:calibrate -- --judge-model claude-sonnet-5-5
 *   pnpm --filter @ordi/evals judge:calibrate -- --backend=api
 *
 * The judge runs on the backend `--backend` names, as in run.ts: agent-sdk
 * (the default, Claude Code's own auth) or api (ANTHROPIC_API_KEY). On
 * agent-sdk one probe call comes first, so a machine with no Claude auth stops
 * with exit 2 instead of failing every row.
 *
 * It sends every row of JUDGE_TABLE (judge-table.ts) to the real judge, in the
 * shape its case sends it, and lists the rows where the judge decides
 * otherwise than the table, with what the calls cost. CI never runs it: the
 * tests play the table with a scripted judge, which says nothing about what
 * the model decides. Run it after changing a rubric or the judge's prompt, or
 * before trusting a new judge model.
 *
 * Exit codes: 0 when the judge agrees with every row, 1 when it disagrees
 * with any, 2 when it could not start (no key or no Claude auth, a bad
 * option), 3 when a call failed, so some rows were not decided.
 */
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { agentSdkJudge, DEFAULT_BACKEND, isNoAuthError, NO_AUTH_HELP, type Backend, type BilledJudge, type Billing } from './agent-sdk';
import { addUsage, emptyUsage, type Usage } from './harness';
import { claudeJudge, DEFAULT_JUDGE_MODEL, probeJudge, type Judge } from './judge';
import { tableRows, type RubricKey } from './judge-table';
import { costUsd } from './model';
import { apiKeyPresent, parseBackend, pool } from './run';

export interface CalibrationRow {
  key: RubricKey;
  /** The table's verdict. */
  expected: 'pass' | 'fail';
  /** The row as the table lists it. */
  row: string;
  /** The judge's verdict, absent when its call failed. */
  got?: 'pass' | 'fail';
  reason?: string;
  error?: string;
}

export interface Calibration {
  judgeModel: string;
  rows: CalibrationRow[];
  /** Rows the judge decided otherwise than the table. */
  disagreements: CalibrationRow[];
  /** Rows whose call failed. */
  errors: CalibrationRow[];
  usage: Usage;
  /** null when no price is known, or when the calls ran on a Claude subscription (`billing`). */
  costUsd: number | null;
  billing?: Billing;
}

/** Every row of the table through `judge`. No file or network access of its own. */
export async function calibrate(input: { judge: Judge; concurrency?: number; billing?: Billing }): Promise<Calibration> {
  let usage = emptyUsage();
  const rows = await pool(tableRows().map(({ key, expected, row, request }) => async (): Promise<CalibrationRow> => {
    try {
      const v = await input.judge.judge(request);
      usage = addUsage(usage, v.usage);
      return { key, expected, row, got: v.verdict, reason: v.reason };
    } catch (e) {
      const paid = (e as { usage?: Usage }).usage;
      if (paid) usage = addUsage(usage, paid);
      return { key, expected, row, error: e instanceof Error ? e.message : String(e) };
    }
  }), input.concurrency ?? 4);
  return {
    judgeModel: input.judge.id,
    rows,
    disagreements: rows.filter((r) => r.got !== undefined && r.got !== r.expected),
    errors: rows.filter((r) => r.error !== undefined),
    usage,
    costUsd: input.billing === 'subscription' ? null : costUsd(input.judge.id, usage),
    ...(input.billing ? { billing: input.billing } : {}),
  };
}

const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();

export function renderCalibration(c: Calibration): string {
  const lines: string[] = [];
  const decided = c.rows.length - c.errors.length;
  lines.push(`# Judge calibration: ${c.judgeModel}`);
  lines.push('');
  lines.push(`${decided - c.disagreements.length} of ${decided} decided rows agree with the table${c.errors.length ? `; ${c.errors.length} of ${c.rows.length} rows were not decided` : ''}.`);
  lines.push('');
  lines.push(`- Tokens: ${c.usage.inputTokens.toLocaleString('en-US')} in, ${c.usage.outputTokens.toLocaleString('en-US')} out, ${c.usage.cacheReadTokens.toLocaleString('en-US')} cache read, ${c.usage.cacheWriteTokens.toLocaleString('en-US')} cache write`);
  const cost = c.costUsd !== null ? `$${c.costUsd.toFixed(4)}`
    : c.billing === 'subscription' ? 'n/a (the calls ran on a Claude subscription, which bills no per-token cost)'
      : `unknown (no price for ${c.judgeModel})`;
  lines.push(`- Cost: ${cost}`);
  if (c.disagreements.length) {
    lines.push('');
    lines.push('## Rows where the judge disagrees with the table');
    lines.push('');
    lines.push('Fix the rubric (cases.ts), or the row if the table was wrong, and run this again.');
    lines.push('');
    for (const r of c.disagreements) {
      lines.push(`- ${r.key}: the table says ${r.expected}, the judge says ${r.got}: "${oneLine(r.row)}"`);
      if (r.reason) lines.push(`  - Judge: ${oneLine(r.reason)}`);
    }
  }
  if (c.errors.length) {
    lines.push('');
    lines.push('## Rows the judge did not decide');
    lines.push('');
    for (const r of c.errors) lines.push(`- ${r.key} (${r.expected}): "${oneLine(r.row)}": ${r.error}`);
  }
  lines.push('');
  return lines.join('\n');
}

export function calibrationExitCode(c: Calibration): number {
  if (c.errors.length) return 3;
  return c.disagreements.length ? 1 : 0;
}

/** What main reaches outside itself, so a test can run it offline with a scripted judge. */
export interface CalibrateDeps {
  /** Whether ANTHROPIC_API_KEY is set; asked on the api backend only. */
  hasKey: () => boolean;
  judge: (opts: { model: string; backend: Backend }) => Judge;
  log: (line: string) => void;
  error: (line: string) => void;
}

const DEFAULT_DEPS: CalibrateDeps = {
  hasKey: apiKeyPresent,
  judge: (o) => (o.backend === 'api' ? claudeJudge(o) : agentSdkJudge(o)),
  log: (l) => console.log(l),
  error: (l) => console.error(l),
};

const USAGE = `Usage: pnpm --filter @ordi/evals judge:calibrate -- [--backend agent-sdk|api] [--judge-model <id>] [--concurrency <n>]

Runs the judge (default ${DEFAULT_JUDGE_MODEL}) over every row of the judge table. Paid.
--backend agent-sdk (default ${DEFAULT_BACKEND}) runs it through the Claude Agent SDK on Claude Code's own
auth (a subscription login, or ANTHROPIC_API_KEY in the env); --backend api calls the Messages API
with ANTHROPIC_API_KEY, from the environment or the repository's .env.`;

export async function main(argv: string[], deps: Partial<CalibrateDeps> = {}): Promise<number> {
  const d: CalibrateDeps = { ...DEFAULT_DEPS, ...deps };
  let values: { backend?: string; 'judge-model'?: string; concurrency?: string; help?: boolean };
  let backend: Backend;
  try {
    ({ values } = parseArgs({
      args: argv.filter((a) => a !== '--'),
      options: { backend: { type: 'string' }, 'judge-model': { type: 'string' }, concurrency: { type: 'string' }, help: { type: 'boolean' } },
      strict: true,
      allowPositionals: false,
    }));
    backend = parseBackend(values.backend);
  } catch (e) {
    d.error((e as Error).message);
    return 2;
  }
  if (values.help) {
    d.log(USAGE);
    return 0;
  }
  const concurrency = values.concurrency === undefined ? 4 : Number(values.concurrency);
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    d.error(`--concurrency must be a whole number of 1 or more, not "${values.concurrency}"`);
    return 2;
  }
  if (backend === 'api' && !d.hasKey()) {
    d.error('ANTHROPIC_API_KEY is not set. Calibration on the api backend is a set of paid judge calls: export the key, or put it in the repository\'s .env, and run again.');
    return 2;
  }
  const judge = d.judge({ model: values['judge-model'] ?? DEFAULT_JUDGE_MODEL, backend });
  let billing: Billing | undefined;
  if (backend === 'agent-sdk') {
    // Claude Code's auth is unknown until a call is made: one probe, so no auth costs one call and not every row.
    const probe = await probeJudge(judge);
    if (!probe.ok) {
      const failed = `The judge (${judge.id}) failed its probe call, so no row was sent: ${probe.error}`;
      d.error(isNoAuthError(probe.error) ? `${failed}\n${NO_AUTH_HELP}` : failed);
      return 2;
    }
    billing = (judge as Partial<BilledJudge>).billing?.();
  }
  const result = await calibrate({ judge, concurrency, billing });
  d.log(renderCalibration(result));
  return calibrationExitCode(result);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 2;
  });
}
