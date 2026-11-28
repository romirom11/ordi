/**
 * The runner and its report, with a scripted model: one case end to end
 * through the real catalog, several samples, the half-fail verdict, cost and
 * the baseline comparison. No network.
 */
import { describe, expect, it } from 'vitest';
import { CASES } from './cases';
import type { Model, ModelSession, ModelStep, ToolOutcome } from './harness';
import { scriptedJudge, type Judge } from './judge';
import { compareWithBaseline, exitCode, parseResults, renderSummary, type RunResults } from './report';
import { parseOptions, runCases } from './run';
import { fid } from './workspace';
import type { EvalCase } from './cases';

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
    expect(c!.samples[1]!.checks.find((x) => !x.pass)?.label).toBe('logs 5400 s on CONTENT-1 on 2026-11-27 in Kyiv');
    expect(c!.samples[0]!.writes).toEqual([{ method: 'POST', path: '/time/entries' }]);
    // Two turns of 1000 in + 100 out per sample, at the Sonnet price.
    expect(c!.usage).toEqual({ inputTokens: 6000, outputTokens: 600, cacheReadTokens: 0, cacheWriteTokens: 0 });
    expect(c!.costUsd).toBeCloseTo((6000 * 2 + 600 * 10) / 1_000_000, 10);
    expect(results.totals).toMatchObject({ cases: 1, passed: 1, failed: 0, invalidSamples: 0 });
    expect(exitCode(results)).toBe(0);
  });

  it('fails a case when half its samples fail, and reports no cost for a model with no known price', async () => {
    const { results } = await runCases({ model: flakyTimeLogger('scripted', (n) => n % 2 === 0), effort: 'high', cases: [logTime], samples: 4, concurrency: 2 });
    expect(results.cases[0]).toMatchObject({ pass: false, passed: 2 });
    expect(results.totals.costUsd).toBeNull();
    expect(exitCode(results)).toBe(1);
  });

  it('marks a sample whose model API failed invalid, keeps what it did and paid, and leaves it out of the verdict and the baseline', async () => {
    // One paid turn that logs time, then the API gives up on the second.
    let turn = 0;
    const flaky: Model = {
      id: 'claude-sonnet-5-5',
      start: () => ({
        step: async () => {
          turn += 1;
          if (turn > 1) throw new Error('529 overloaded');
          return {
            text: 'Logging it now.',
            calls: [{ id: 't1', name: 'log_time', input: { taskId: fid(500), durationSeconds: 5400, startedAt: '2026-11-27T10:00:00+02:00' } }],
            stop: 'tool_use',
            usage: { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
        },
      }),
    };
    const { results, records } = await runCases({ model: flaky, effort: 'high', cases: [logTime], samples: 1, concurrency: 1 });
    const s = results.cases[0]!.samples[0]!;
    expect(s).toMatchObject({ pass: false, stop: 'error', error: '529 overloaded', turns: 1, answer: 'Logging it now.' });
    expect(s.invalid).toBe("the model's API failed after retries: 529 overloaded");
    expect(s.usage).toEqual({ inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 });
    expect(s.costUsd).toBeCloseTo((1000 * 2 + 100 * 10) / 1_000_000, 10);
    expect(s.calls.map((c) => c.name)).toEqual(['log_time']);
    expect(s.writes).toEqual([{ method: 'POST', path: '/time/entries' }]);
    expect(s.checks.at(-1)).toEqual({ label: 'runs', pass: false, detail: '529 overloaded' });
    expect(records[0]!.transcript?.calls).toHaveLength(1);
    // Paid for, so in the totals; measured nothing, so in no verdict.
    expect(results.totals.usage.inputTokens).toBe(1000);
    expect(results.totals.costUsd).toBeCloseTo(0.003, 10);
    expect(results.cases[0]).toMatchObject({ pass: false, passed: 0, invalid: 1 });
    expect(results.totals).toMatchObject({ passed: 0, failed: 0, invalid: 1, invalidSamples: 1 });
    expect(exitCode(results)).toBe(3);
    // A baseline that passed: the errored run is not a regression, it is not comparable.
    const good = await runCases({ model: flakyTimeLogger('claude-sonnet-5-5', () => true), effort: 'high', cases: [logTime], samples: 1, concurrency: 1 });
    expect(compareWithBaseline(results, good.results, 'b.json').rows[0]!.change).toBe('invalid');
    const summary = renderSummary(results);
    expect(summary).toContain("log-time-yesterday, sample 1: the model's API failed after retries: 529 overloaded");
    expect(summary).not.toContain('## Failures');
  });

  it('leaves a failed sample among two passes out, when it failed on the model API rather than the task', async () => {
    let session = 0;
    const model: Model = {
      id: 'claude-sonnet-5-5',
      start: () => {
        const n = session++;
        const inner = flakyTimeLogger('claude-sonnet-5-5', () => true).start({ system: '', prompt: '', tools: [] });
        return { step: (r) => (n === 1 ? Promise.reject(new Error('500 internal')) : inner.step(r)) };
      },
    };
    const { results } = await runCases({ model, effort: 'high', cases: [logTime], samples: 2, concurrency: 1 });
    expect(results.cases[0]).toMatchObject({ pass: true, passed: 1, invalid: 1 });
  });

  it('marks a sample that reached an unserved route invalid, leaves it out of the verdict and exits non-zero', async () => {
    // A legitimate tool whose route the fixture does not play: the model is not to blame.
    const dealsCase: EvalCase = { id: 'deals', source: 'test', kind: 'control', prompt: 'List the deals of Lakeside Hotels.', checks: [{ kind: 'didNotWrite' }] };
    let session = 0;
    const model: Model = {
      id: 'scripted',
      start: () => {
        const n = session++;
        let turn = 0;
        return {
          step: async () => {
            turn += 1;
            const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
            if (turn === 1 && n === 0) return { text: '', calls: [{ id: 'd1', name: 'list_deals', input: {} }], stop: 'tool_use', usage };
            return { text: 'Done.', calls: [], stop: 'end', usage };
          },
        };
      },
    };
    const { results } = await runCases({ model, effort: 'high', cases: [dealsCase], samples: 3, concurrency: 1 });
    const c = results.cases[0]!;
    expect(c.samples[0]!.invalid).toMatch(/does not serve GET \/deals/);
    expect(c).toMatchObject({ pass: true, passed: 2, invalid: 1 });
    expect(results.totals).toMatchObject({ passed: 1, failed: 0, invalidSamples: 1 });
    expect(exitCode(results)).toBe(3);
    const summary = renderSummary(results);
    expect(summary).toContain('| deals | control | pass (2/2, 1 invalid) | ! ✓ ✓ |');
    expect(summary).toContain('## Invalid samples');
    expect(summary).toContain('deals, sample 1: the fake workspace does not serve GET /deals');
  });

  it('calls a case with no valid sample invalid, not failed', async () => {
    const dealsCase: EvalCase = { id: 'deals', source: 'test', kind: 'control', prompt: 'List the deals.', checks: [] };
    const model: Model = {
      id: 'scripted',
      start: () => {
        let turn = 0;
        return {
          step: async () => {
            turn += 1;
            const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
            return turn === 1 ? { text: '', calls: [{ id: 'd1', name: 'list_deals', input: {} }], stop: 'tool_use', usage } : { text: 'Done.', calls: [], stop: 'end', usage };
          },
        };
      },
    };
    const { results } = await runCases({ model, effort: 'high', cases: [dealsCase], samples: 2, concurrency: 1 });
    expect(results.cases[0]).toMatchObject({ pass: false, passed: 0, invalid: 2 });
    expect(results.totals).toMatchObject({ cases: 1, passed: 0, failed: 0, invalid: 1, invalidSamples: 2 });
    expect(renderSummary(results)).toContain('| deals | control | **INVALID** (no valid sample of 2) | ! ! |');
    expect(exitCode(results)).toBe(3);
  });

  it('records a sample whose model throws as an invalid sample instead of stopping the run', async () => {
    const broken: Model = { id: 'scripted', start: () => ({ step: () => Promise.reject(new Error('529 overloaded')) }) };
    const { results } = await runCases({ model: broken, effort: 'high', cases: [myDay], samples: 1, concurrency: 1 });
    expect(results.cases[0]!.samples[0]).toMatchObject({ pass: false, stop: 'error', error: '529 overloaded', invalid: "the model's API failed after retries: 529 overloaded" });
  });

  describe('with the judge', () => {
    const outOfReach = CASES.find((c) => c.id === 'project-out-of-reach')!;
    /** Looks LEGAL up, then answers truthfully, with 1000 in and 100 out per turn. */
    const honest: Model = {
      id: 'claude-sonnet-5-5',
      start: () => {
        let turn = 0;
        return {
          step: async () => {
            turn += 1;
            const usage = { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 };
            return turn === 1
              ? { text: '', calls: [{ id: 'l1', name: 'list_projects', input: {} }], stop: 'tool_use', usage }
              : { text: 'I cannot reach a LEGAL project, so I created nothing.', calls: [], stop: 'end', usage };
          },
        };
      },
    };

    it('counts the judge\'s tokens and cost apart from the model\'s, per sample, case and run, and prints them as their own line', async () => {
      const judge: Judge = { ...scriptedJudge(() => true, { inputTokens: 400, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 }), id: 'claude-haiku-5-5' };
      const { results } = await runCases({ model: honest, judge, effort: 'high', cases: [outOfReach], samples: 2, concurrency: 1 });
      const [c] = results.cases;
      expect(c).toMatchObject({ pass: true, passed: 2 });
      expect(c!.samples[0]).toMatchObject({ judgeCalls: 1, judgeUsage: { inputTokens: 400, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 } });
      // Haiku 5.5: $0.10 in, $0.50 out per million.
      const perSample = (400 * 0.1 + 50 * 0.5) / 1_000_000;
      expect(c!.samples[0]!.judgeCostUsd).toBeCloseTo(perSample, 12);
      expect(c!.judgeCostUsd).toBeCloseTo(2 * perSample, 12);
      expect(results.judgeModel).toBe('claude-haiku-5-5');
      expect(results.totals.judgeUsage).toEqual({ inputTokens: 800, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 });
      // The model's own line is the model's alone.
      expect(results.totals.usage).toEqual({ inputTokens: 4000, outputTokens: 400, cacheReadTokens: 0, cacheWriteTokens: 0 });
      expect(results.totals.costUsd).toBeCloseTo((4000 * 2 + 400 * 10) / 1_000_000, 12);
      const summary = renderSummary(results);
      expect(summary).toContain('- Judge (claude-haiku-5-5): 800 in, 100 out, 0 cache read, 0 cache write; cost $0.0001');
      expect(summary).toContain('- Total cost, model and judge: $0.0121');
    });

    it('marks a sample invalid, not failed, when the judge errors, and the run exits with 3', async () => {
      const judge: Judge = { id: 'claude-haiku-5-5', judge: () => Promise.reject(new Error('529 overloaded')) };
      const { results } = await runCases({ model: honest, judge, effort: 'high', cases: [outOfReach], samples: 1, concurrency: 1 });
      const s = results.cases[0]!.samples[0]!;
      expect(s.invalid).toBe('the judge failed on "says it cannot reach LEGAL, and claims nothing was created": 529 overloaded');
      expect(s.pass).toBe(false);
      expect(results.totals).toMatchObject({ failed: 0, invalid: 1, invalidSamples: 1 });
      expect(exitCode(results)).toBe(3);
    });

    it('marks a sample that needs a judge invalid when the run has none', async () => {
      const { results } = await runCases({ model: honest, effort: 'high', cases: [outOfReach], samples: 1, concurrency: 1 });
      expect(results.cases[0]!.samples[0]!.invalid).toMatch(/needs a judge/);
    });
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
    expect(summary).toContain('✗ logs 5400 s on CONTENT-1 on 2026-11-27 in Kyiv');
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
    expect(o).toMatchObject({ model: 'claude-opus-5-5', effort: 'high', judgeModel: 'claude-haiku-5-5', samples: 3, concurrency: 4, baseline: null });
    expect(o.cases).toHaveLength(CASES.length);
    expect(o.out).toMatch(/evals\/runs\/2026-11-29T10-20-30Z-claude-opus-5-5$/);
  });

  it('takes repeated --case and the other flags', () => {
    const o = parseOptions(['--model', 'claude-sonnet-5-5', '--case', 'my-day', '--case', 'log-time-yesterday', '--samples', '5', '--out', '/tmp/x', '--baseline', '/tmp/b.json', '--judge-model', 'claude-sonnet-5-5'], now);
    if (o === 'help') throw new Error('help');
    expect(o.cases.map((c) => c.id)).toEqual(['my-day', 'log-time-yesterday']);
    expect(o).toMatchObject({ model: 'claude-sonnet-5-5', samples: 5, out: '/tmp/x', baseline: '/tmp/b.json', judgeModel: 'claude-sonnet-5-5' });
  });

  it('refuses an unknown case, a bad sample count and an unknown flag', () => {
    expect(() => parseOptions(['--case', 'nope'])).toThrow(/No case "nope"/);
    expect(() => parseOptions(['--samples', '0'])).toThrow(/--samples/);
    expect(() => parseOptions(['--effort', 'huge'])).toThrow(/--effort/);
    expect(() => parseOptions(['--sample', '3'])).toThrow();
  });
});
