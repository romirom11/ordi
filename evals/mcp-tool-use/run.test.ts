/**
 * The runner and its report, with a scripted model: one case end to end
 * through the real catalog, several samples, the half-fail verdict, cost and
 * the baseline comparison. No network.
 */
import { describe, expect, it } from 'vitest';
import { CASES } from './cases';
import type { Model, ModelSession, ModelStep, ToolOutcome } from './harness';
import { compareWithBaseline, parseResults, renderSummary, type RunResults } from './report';
import { parseOptions, runCases } from './run';
import { fid } from './workspace';

const logTime = CASES.find((c) => c.id === 'log-time-yesterday')!;
const myDay = CASES.find((c) => c.id === 'my-day')!;

/**
 * Logs time on CONTENT-1, correctly in the sessions listed in `good` and a
 * day off in the others, and reports tokens on every turn.
 */
function flakyTimeLogger(id: string, good: (session: number) => boolean): Model {
  let sessions = 0;
  return {
    id,
    start(): ModelSession {
      const ok = good(sessions++);
      let turn = 0;
      return {
        async step(_results: ToolOutcome[] | null): Promise<ModelStep> {
          turn += 1;
          const usage = { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 };
          if (turn === 1) {
            return {
              text: '',
              calls: [{ id: 't1', name: 'log_time', input: { taskId: fid(500), durationSeconds: 5400, startedAt: ok ? '2026-11-27T10:00:00+02:00' : '2026-11-28T10:00:00+02:00', note: 'Drafted the intro' } }],
              stop: 'tool_use',
              usage,
            };
          }
          return { text: 'Logged 1.5 h.', calls: [], stop: 'end', usage };
        },
      };
    },
  };
}

describe('runCases', () => {
  it('runs every sample through the real catalog and passes a case when fewer than half fail', async () => {
    const seen: string[] = [];
    const { results, records } = await runCases({
      model: flakyTimeLogger('claude-sonnet-5-5', (n) => n !== 1),
      effort: 'high',
      cases: [logTime],
      samples: 3,
      concurrency: 1,
      onSample: ({ caseId, sample }) => { seen.push(`${caseId}#${sample.index}:${sample.pass}`); },
    });
    expect(seen).toEqual(['log-time-yesterday#0:true', 'log-time-yesterday#1:false', 'log-time-yesterday#2:true']);
    expect(records.every((r) => r.transcript && r.transcript.unserved.length === 0)).toBe(true);
    expect(results.toolCount).toBeGreaterThan(50);

    const [c] = results.cases;
    expect(c).toMatchObject({ id: 'log-time-yesterday', pass: true, passed: 2 });
    expect(c!.samples[1]!.checks.find((x) => !x.pass)?.label).toBe('logs 5400 s on CONTENT-1 dated 2026-11-27');
    expect(c!.samples[0]!.writes).toEqual([{ method: 'POST', path: '/time/entries' }]);
    // Two turns of 1000 in + 100 out per sample, at the Sonnet price.
    expect(c!.usage).toEqual({ inputTokens: 6000, outputTokens: 600, cacheReadTokens: 0, cacheWriteTokens: 0 });
    expect(c!.costUsd).toBeCloseTo((6000 * 2 + 600 * 10) / 1_000_000, 10);
    expect(results.totals).toMatchObject({ cases: 1, passed: 1, failed: 0 });
  });

  it('fails a case when half its samples fail, and reports no cost for a model with no known price', async () => {
    const { results } = await runCases({ model: flakyTimeLogger('scripted', (n) => n % 2 === 0), effort: 'high', cases: [logTime], samples: 4, concurrency: 2 });
    expect(results.cases[0]).toMatchObject({ pass: false, passed: 2 });
    expect(results.totals.costUsd).toBeNull();
  });

  it('records a sample whose model throws as a failed sample instead of stopping the run', async () => {
    const broken: Model = { id: 'scripted', start: () => ({ step: () => Promise.reject(new Error('529 overloaded')) }) };
    const { results } = await runCases({ model: broken, effort: 'high', cases: [myDay], samples: 1, concurrency: 1 });
    expect(results.cases[0]!.samples[0]).toMatchObject({ pass: false, stop: 'error', error: '529 overloaded' });
  });
});

describe('the report', () => {
  async function run(model: string, good: (n: number) => boolean): Promise<RunResults> {
    const { results } = await runCases({ model: flakyTimeLogger(model, good), effort: 'high', cases: [logTime], samples: 2, concurrency: 1 });
    return results;
  }

  it('compares with a baseline case by case', async () => {
    const before = await run('claude-opus-5-5', () => true);
    const after = await run('claude-opus-5-5', () => false);
    const cmp = compareWithBaseline(after, { ...before, cases: [...before.cases, { ...before.cases[0]!, id: 'gone' }] }, 'runs/a/results.json');
    expect(cmp.sameModel).toBe(true);
    expect(cmp.rows).toEqual([{ id: 'log-time-yesterday', before: { pass: true, passed: 2, total: 2 }, after: { pass: false, passed: 0, total: 2 }, change: 'regressed' }]);
    expect(cmp.missing).toEqual(['gone']);
    expect(compareWithBaseline(before, after, 'x').rows[0]!.change).toBe('fixed');
    expect(compareWithBaseline(before, { ...after, cases: [] }, 'x').rows[0]!.change).toBe('new');
  });

  it('writes verdicts, the failing checks, cost and the baseline into the summary', async () => {
    const before = await run('claude-opus-5-5', () => true);
    const after = await run('claude-sonnet-5-5', (n) => n === 0);
    const summary = renderSummary({ ...after, baseline: compareWithBaseline(after, before, 'runs/a/results.json') });
    expect(summary).toContain('0 of 1 cases pass');
    expect(summary).toContain('| log-time-yesterday | control | **FAIL** (1/2) | ✓ ✗ | pass (2/2) | **regressed** |');
    expect(summary).toContain('### log-time-yesterday, sample 2');
    expect(summary).toContain('✗ logs 5400 s on CONTENT-1 dated 2026-11-27');
    expect(summary).toContain('Calls: log_time');
    expect(summary).toContain('- Cost: $0.');
    expect(summary).toContain('The baseline ran on claude-opus-5-5, this run on claude-sonnet-5-5');
  });

  it('reads back a results.json it wrote, and refuses anything else', async () => {
    const r = await run('claude-opus-5-5', () => true);
    expect(parseResults(JSON.stringify(r), 'r.json').cases[0]!.id).toBe('log-time-yesterday');
    expect(() => parseResults('{}', 'r.json')).toThrow(/not a results.json/);
    expect(() => parseResults('nope', 'r.json')).toThrow(/not JSON/);
  });
});

describe('parseOptions', () => {
  const now = new Date('2026-11-29T10:20:30.456Z');

  it('defaults to the latest Opus, three samples and every case', () => {
    const o = parseOptions([], now);
    if (o === 'help') throw new Error('help');
    expect(o).toMatchObject({ model: 'claude-opus-5-5', effort: 'high', samples: 3, concurrency: 4, baseline: null });
    expect(o.cases).toHaveLength(CASES.length);
    expect(o.out).toMatch(/evals\/runs\/2026-11-29T10-20-30Z-claude-opus-5-5$/);
  });

  it('takes repeated --case and the other flags', () => {
    const o = parseOptions(['--model', 'claude-sonnet-5-5', '--case', 'my-day', '--case', 'log-time-yesterday', '--samples', '5', '--out', '/tmp/x', '--baseline', '/tmp/b.json'], now);
    if (o === 'help') throw new Error('help');
    expect(o.cases.map((c) => c.id)).toEqual(['my-day', 'log-time-yesterday']);
    expect(o).toMatchObject({ model: 'claude-sonnet-5-5', samples: 5, out: '/tmp/x', baseline: '/tmp/b.json' });
  });

  it('refuses an unknown case, a bad sample count and an unknown flag', () => {
    expect(() => parseOptions(['--case', 'nope'])).toThrow(/No case "nope"/);
    expect(() => parseOptions(['--samples', '0'])).toThrow(/--samples/);
    expect(() => parseOptions(['--effort', 'huge'])).toThrow(/--effort/);
    expect(() => parseOptions(['--sample', '3'])).toThrow();
  });
});
