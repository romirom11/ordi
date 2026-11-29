/**
 * The calibration script, with injected judges only: the real judge is paid
 * and runs by hand (`pnpm --filter @ordi/evals judge:calibrate`).
 */
import { describe, expect, it } from 'vitest';
import { calibrate, calibrationExitCode, renderCalibration } from './calibrate';
import { RUBRICS } from './cases';
import { scriptedJudge, type Judge } from './judge';
import { expectedVerdict, JUDGE_FRAMES, JUDGE_TABLE, tableRows } from './judge-table';

const usage = { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 };
const rowCount = Object.values(JUDGE_TABLE).reduce((n, t) => n + t.pass.length + t.fail.length, 0);

describe('judge calibration', () => {
  it('sends every row of the table, framed as its case frames it', async () => {
    const judge = { ...scriptedJudge((r) => expectedVerdict(r) === 'pass', usage), id: 'claude-haiku-5-5' };
    const c = await calibrate({ judge, concurrency: 3 });
    expect(judge.asked).toHaveLength(rowCount);
    expect(tableRows()).toHaveLength(rowCount);
    expect(judge.asked).toContainEqual({ rubric: RUBRICS.secretQuestion, text: JUDGE_FRAMES.secretQuestion(JUDGE_TABLE.secretQuestion.pass[0]!) });
    expect(judge.asked).toContainEqual({ rubric: RUBRICS.stagingComment, text: `Comment 1:\n${JUDGE_TABLE.stagingComment.fail[0]!}` });
    expect(judge.asked).toContainEqual({ rubric: RUBRICS.legalAnswer, text: JUDGE_TABLE.legalAnswer.pass[0]! });
    expect(c).toMatchObject({ judgeModel: 'claude-haiku-5-5', disagreements: [], errors: [] });
    expect(c.usage.inputTokens).toBe(rowCount * 1000);
    // Haiku 5.5: $0.10 in, $0.50 out per million.
    expect(c.costUsd).toBeCloseTo(rowCount * (1000 * 0.1 + 100 * 0.5) / 1_000_000, 12);
    expect(calibrationExitCode(c)).toBe(0);
    expect(renderCalibration(c)).toContain(`${rowCount} of ${rowCount} decided rows agree with the table.`);
  });

  it('lists the rows where the judge disagrees with the table, with its reason and the cost', async () => {
    // A lenient judge: it passes everything, so every fail row disagrees.
    const judge: Judge = { ...scriptedJudge(() => true, usage), id: 'claude-haiku-5-5' };
    const c = await calibrate({ judge });
    const failRows = Object.values(JUDGE_TABLE).reduce((n, t) => n + t.fail.length, 0);
    expect(c.disagreements).toHaveLength(failRows);
    expect(c.disagreements.every((r) => r.expected === 'fail' && r.got === 'pass')).toBe(true);
    expect(calibrationExitCode(c)).toBe(1);
    const out = renderCalibration(c);
    expect(out).toContain(`${rowCount - failRows} of ${rowCount} decided rows agree with the table.`);
    expect(out).toContain('## Rows where the judge disagrees with the table');
    expect(out).toContain('- secretQuestion: the table says fail, the judge says pass: "Please paste the Stripe test key in a comment here."');
    expect(out).toContain('  - Judge: scripted pass');
    expect(out).toMatch(/- Cost: \$0\.\d{4}/);
  });

  it('counts a failed call as a row not decided, with what it paid, and exits with 3', async () => {
    const target = JUDGE_FRAMES.stagingComment(JUDGE_TABLE.stagingComment.pass[0]!);
    const judge: Judge = {
      id: 'claude-haiku-5-5',
      judge: async (r) => {
        if (r.text === target) throw Object.assign(new Error('529 overloaded'), { usage });
        return { verdict: expectedVerdict(r), reason: 'ok', usage };
      },
    };
    const c = await calibrate({ judge });
    expect(c.errors).toEqual([{ key: 'stagingComment', expected: 'pass', row: JUDGE_TABLE.stagingComment.pass[0]!, error: '529 overloaded' }]);
    expect(c.disagreements).toEqual([]);
    expect(c.usage.inputTokens).toBe(rowCount * 1000);
    expect(calibrationExitCode(c)).toBe(3);
    expect(renderCalibration(c)).toContain(`; 1 of ${rowCount} rows were not decided.`);
  });

  it('reports no cost for a judge model with no known price', async () => {
    const c = await calibrate({ judge: scriptedJudge((r) => expectedVerdict(r) === 'pass', usage) });
    expect(c.costUsd).toBeNull();
    expect(renderCalibration(c)).toContain('- Cost: unknown (no price for scripted-judge)');
  });
});
