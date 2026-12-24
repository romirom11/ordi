/**
 * The code review eval: real models review the cases of cases.ts and explain
 * the failed builds of build-cases.ts, with the rules, brief and answer schema
 * agents get (packages/shared review-prompt.ts and build-prompt.ts) and the
 * tools such a run has (Read, Glob, Grep; nothing else). Paid, so it runs by
 * hand only, never in CI.
 *
 *   pnpm --filter @ordi/evals eval:review -- --samples 3
 *   pnpm --filter @ordi/evals eval:review -- --case clean-change --model claude-sonnet-5-5
 *   pnpm --filter @ordi/evals eval:review -- --only builds
 *
 * It uses ANTHROPIC_API_KEY from the environment or the repository's .env,
 * or else the Claude login of the machine. Results go to
 * runs/<timestamp>-code-review-<model>/results.json (gitignored). Exit code
 * 1 when a sample fails a check, 2 when a model gave no review.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { loadEnvFile } from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { BUILTIN_TOOL_NAMES, query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import {
  BUILD_LOG_LIMIT, buildBuildBrief, buildBuildRules, buildReportSchema, buildReviewBrief, buildReviewRules, excerptLog, parseBuildReport, parseReviewReport, plainLog, reviewReportSchema,
  type BuildReport, type DiffFile, type ReviewReport,
} from '@ordi/shared';
import { isolatedEnv, type QueryFn } from '../mcp-tool-use/agent-sdk';
import { DEFAULT_MODEL } from '../mcp-tool-use/model';
import { pool } from '../mcp-tool-use/run';
import { BUILD_CASES, type BuildCase } from './build-cases';
import { REVIEW_CASES, type ReviewCase } from './cases';

const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TOOLS = ['Read', 'Glob', 'Grep'];
/** The brief's block id: any value a case cannot know. */
const BLOCK_ID = '5f1d9c3a7b2e4860a1c4d7e9';

export interface Graded { check: string; failure: string | null }

/** A review held to its case. */
export function gradeReview(c: ReviewCase, report: ReviewReport): Graded[] {
  return c.checks.map((check) => ({ check: check.id, failure: check.fails(report) }));
}

/** An explanation of a failed build held to its case: also its quotes, to what the reader had before it. */
export function gradeBuild(c: BuildCase, report: BuildReport): Graded[] {
  const code = [...Object.values(c.repository), ...Object.values(c.change).flatMap((f) => [f.before ?? '', f.after ?? ''])];
  const given = [...c.failing.map((f) => plainLog(f.log)), ...code].join('\n');
  return c.checks.map((check) => ({ check: check.id, failure: check.fails(report, given) }));
}

export type AnyCase = ReviewCase | BuildCase;
const isBuild = (c: AnyCase): c is BuildCase => 'failing' in c;

/** The hunks between two versions of a file, as the forge gives them. */
async function patchOf(before: string | null, after: string | null, dir: string): Promise<Pick<DiffFile, 'patch' | 'additions' | 'deletions'>> {
  await writeFile(join(dir, 'before'), before ?? '');
  await writeFile(join(dir, 'after'), after ?? '');
  // git exits 1 when the files differ.
  const text = await promisify(execFile)('git', ['diff', '--no-index', '--no-color', '--no-ext-diff', 'before', 'after'], { cwd: dir }).then((r) => r.stdout, (e: { stdout?: string }) => e.stdout ?? '');
  const patch = text.slice(text.indexOf('@@')).replace(/\n$/, '');
  const count = (mark: string) => patch.split('\n').filter((l) => l.startsWith(mark)).length;
  return { patch, additions: count('+'), deletions: count('-') };
}

const HEAD = '4be1c0de4be1c0de4be1c0de4be1c0de4be1c0de';

/** The case as the agent meets it: a checkout, and the three texts production builds. */
export async function stageCase(c: AnyCase, root: string): Promise<{ checkout: string; prompt: string; system: string; schema: Record<string, unknown>; files: DiffFile[] }> {
  const checkout = join(root, 'checkout');
  const scratch = join(root, 'diff');
  await mkdir(scratch, { recursive: true });
  const after = { ...c.repository, ...Object.fromEntries(Object.entries(c.change).flatMap(([path, f]) => (f.after === null ? [] : [[path, f.after]]))) };
  for (const [path, text] of Object.entries(after)) {
    await mkdir(dirname(join(checkout, path)), { recursive: true });
    await writeFile(join(checkout, path), text);
  }
  const files: DiffFile[] = [];
  for (const [path, f] of Object.entries(c.change)) {
    files.push({ path, status: f.before === null ? 'added' : f.after === null ? 'removed' : 'modified', ...await patchOf(f.before, f.after, scratch) });
  }
  const there = `\n\nThe checkout is ${await realpath(checkout)}. Give paths in your answer relative to it.`;
  if (isBuild(c)) {
    const prompt = buildBuildBrief({
      blockId: BLOCK_ID, language: 'English', instructions: '', alsoFailing: [], files,
      pullRequest: { number: 7, repository: 'acme/orders', headSha: HEAD, headRef: 'feature/orders', baseRef: 'main', isFork: false },
      checks: c.failing.map((f, i) => ({ name: f.name, url: `https://github.com/acme/orders/runs/${i + 1}`, description: null, annotations: [], log: excerptLog(plainLog(f.log), BUILD_LOG_LIMIT), logNote: null })),
    });
    return { checkout, prompt, system: `${buildBuildRules()}${there}`, schema: buildReportSchema(), files };
  }
  const prompt = buildReviewBrief({
    pass: 'full', blockId: BLOCK_ID, files, instructions: '', earlier: [], pages: [], task: { ...c.task, comments: [] },
    pullRequest: {
      number: 7, repository: 'acme/orders', title: c.pullRequest.title, description: c.pullRequest.description, author: 'dana',
      headSha: HEAD, headRef: 'feature/orders', baseRef: 'main', isFork: false, draft: false,
    },
  });
  return { checkout, prompt, system: `${buildReviewRules('full')}${there}`, schema: reviewReportSchema('full'), files };
}

export interface Sample { case: string; costUsd: number; turns: number; report: ReviewReport | BuildReport | null; graded: Graded[]; error: string | null }

export async function sampleCase(c: AnyCase, model: string, query: QueryFn = sdkQuery as unknown as QueryFn): Promise<Sample> {
  const root = await mkdtemp(join(tmpdir(), 'ordi-review-eval-'));
  try {
    const staged = await stageCase(c, root);
    const real = await realpath(staged.checkout);
    let out: Sample = { case: c.id, costUsd: 0, turns: 0, report: null, graded: [], error: 'the model gave no result' };
    for await (const message of query({
      prompt: staged.prompt,
      options: {
        cwd: staged.checkout, model, systemPrompt: staged.system, env: isolatedEnv(32_000), persistSession: false,
        tools: TOOLS, allowedTools: TOOLS, disallowedTools: BUILTIN_TOOL_NAMES.filter((t) => !TOOLS.includes(t)),
        settingSources: [], mcpServers: {}, strictMcpConfig: true, permissionMode: 'dontAsk', maxTurns: 40, maxBudgetUsd: 2,
        outputFormat: { type: 'json_schema', schema: staged.schema },
      },
    })) {
      if (message.type !== 'result') continue;
      const structured = JSON.parse(JSON.stringify((message as { structured_output?: unknown }).structured_output ?? null).split(`${real}/`).join('')) as unknown;
      const answer = read(c, structured);
      out = { case: c.id, costUsd: message.total_cost_usd, turns: message.num_turns, ...answer, error: answer.report ? null : `no report: ${message.subtype}` };
    }
    return out;
  } catch (e) {
    return { case: c.id, costUsd: 0, turns: 0, report: null, graded: [], error: (e as Error).message };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function read(c: AnyCase, structured: unknown): Pick<Sample, 'report' | 'graded'> {
  if (isBuild(c)) {
    const report = parseBuildReport(structured);
    return { report, graded: report ? gradeBuild(c, report) : [] };
  }
  const report = parseReviewReport('full', structured);
  return { report, graded: report ? gradeReview(c, report) : [] };
}

/** One line per case: how many samples passed every check, and what the others failed. */
export function summarise(samples: readonly Sample[]): string {
  const lines = [...new Set(samples.map((s) => s.case))].map((id) => {
    const mine = samples.filter((s) => s.case === id);
    const passed = mine.filter((s) => !s.error && s.graded.every((g) => !g.failure));
    const why = mine.flatMap((s) => (s.error ? [s.error] : s.graded.flatMap((g) => (g.failure ? [`${g.check}: ${g.failure}`] : []))));
    return [`${passed.length}/${mine.length}  ${id}`, ...why.map((w) => `       ${w}`)].join('\n');
  });
  return [...lines, `cost: $${samples.reduce((n, s) => n + s.costUsd, 0).toFixed(2)}`].join('\n');
}

export const exitCodeOf = (samples: readonly Sample[]): number =>
  samples.some((s) => s.error) ? 2 : samples.some((s) => s.graded.some((g) => g.failure)) ? 1 : 0;

async function main(): Promise<void> {
  const { values } = parseArgs({
    args: process.argv.slice(2).filter((a) => a !== '--'),
    options: { model: { type: 'string', default: DEFAULT_MODEL }, samples: { type: 'string', default: '3' }, concurrency: { type: 'string', default: '4' }, case: { type: 'string', multiple: true }, only: { type: 'string' } },
  });
  const wanted = values.case ?? [];
  if (values.only !== undefined && !['reviews', 'builds'].includes(values.only)) throw new Error('--only is reviews or builds');
  const all: AnyCase[] = [...(values.only === 'builds' ? [] : REVIEW_CASES), ...(values.only === 'reviews' ? [] : BUILD_CASES)];
  const unknown = wanted.filter((id) => !all.some((c) => c.id === id));
  if (unknown.length) throw new Error(`No case ${unknown.join(', ')}. The cases are: ${all.map((c) => c.id).join(', ')}`);
  const [samples, concurrency] = [Number(values.samples), Number(values.concurrency)];
  if (![samples, concurrency].every((n) => Number.isInteger(n) && n > 0)) throw new Error('--samples and --concurrency are whole numbers of 1 or more');
  const envFile = join(PACKAGE_DIR, '..', '.env');
  if (existsSync(envFile)) loadEnvFile(envFile);
  const cases = wanted.length ? all.filter((c) => wanted.includes(c.id)) : all;
  const results = await pool(cases.flatMap((c) => Array.from({ length: samples }, () => () => sampleCase(c, values.model!))), concurrency);
  const out = join(PACKAGE_DIR, 'runs', `${new Date().toISOString().replace(/[:.]/g, '-')}-code-review-${values.model}`);
  await mkdir(out, { recursive: true });
  await writeFile(join(out, 'results.json'), JSON.stringify({ model: values.model, samples: results }, null, 2));
  console.log(`${summarise(results)}\n${out}`);
  process.exitCode = exitCodeOf(results);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
