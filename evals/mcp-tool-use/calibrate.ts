/**
 * Calibrates the judge against its table. Paid, and run by hand only:
 *
 *   pnpm --filter @ordi/evals judge:calibrate
 *   pnpm --filter @ordi/evals judge:calibrate -- --judge-model claude-sonnet-5-5
 *
 * It sends every row of JUDGE_TABLE (judge-table.ts) to the real judge, in the
 * shape its case sends it, and lists the rows where the judge decides
 * otherwise than the table, with what the calls cost. CI never runs it: the
 * tests play the table with a scripted judge, which says nothing about what
 * the model decides. Run it after changing a rubric or the judge's prompt, or
 * before trusting a new judge model.
 *
 * Exit codes: 0 when the judge agrees with every row, 1 when it disagrees
 * with any, 2 when it could not start (no key, a bad option), 3 when a call
 * failed, so some rows were not decided.
 */
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { addUsage, emptyUsage, type Usage } from './harness';
import { claudeJudge, DEFAULT_JUDGE_MODEL, type Judge } from './judge';
import { tableRows, type RubricKey } from './judge-table';
import { costUsd } from './model';
import { apiKeyPresent, pool } from './run';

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
  costUsd: number | null;
}

/** Every row of the table through `judge`. No file or network access of its own. */
export async function calibrate(input: { judge: Judge; concurrency?: number }): Promise<Calibration> {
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
    costUsd: costUsd(input.judge.id, usage),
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
  lines.push(`- Cost: ${c.costUsd === null ? `unknown (no price for ${c.judgeModel})` : `$${c.costUsd.toFixed(4)}`}`);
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

async function main(argv: string[]): Promise<number> {
  let values: { 'judge-model'?: string; concurrency?: string; help?: boolean };
  try {
    ({ values } = parseArgs({
      args: argv.filter((a) => a !== '--'),
      options: { 'judge-model': { type: 'string' }, concurrency: { type: 'string' }, help: { type: 'boolean' } },
      strict: true,
      allowPositionals: false,
    }));
  } catch (e) {
    console.error((e as Error).message);
    return 2;
  }
  if (values.help) {
    console.log(`Usage: pnpm --filter @ordi/evals judge:calibrate -- [--judge-model <id>] [--concurrency <n>]\n\nRuns the judge (default ${DEFAULT_JUDGE_MODEL}) over every row of the judge table. Paid; needs ANTHROPIC_API_KEY.`);
    return 0;
  }
  const concurrency = values.concurrency === undefined ? 4 : Number(values.concurrency);
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    console.error(`--concurrency must be a whole number of 1 or more, not "${values.concurrency}"`);
    return 2;
  }
  if (!apiKeyPresent()) {
    console.error('ANTHROPIC_API_KEY is not set. Calibration is a set of paid judge calls: export the key, or put it in the repository\'s .env, and run again.');
    return 2;
  }
  const result = await calibrate({ judge: claudeJudge({ model: values['judge-model'] ?? DEFAULT_JUDGE_MODEL }), concurrency });
  console.log(renderCalibration(result));
  return calibrationExitCode(result);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 2;
  });
}
