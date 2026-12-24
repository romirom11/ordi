/** The log of a failed job on its way into a brief: made plain, and cut to what matters (plan 2026-12-24-001, U4). */
import { describe, it, expect } from 'vitest';
import { excerptLog, plainLog } from './build-log';

const ESC = '\u001b';

describe('plainLog', () => {
  it('drops colours, times, titles and what a progress bar drew over', () => {
    const raw = [
      '\uFEFF2026-12-24T10:00:00.1234567Z ##[group]Run npm test',
      `2026-12-24T10:00:01.0000000Z ${ESC}[31mFAIL${ESC}[39m ${ESC}[1;38;5;196msrc/total.test.ts${ESC}[0m`,
      `2026-12-24T10:00:01.0000000Z ${ESC}]0;npm test\u0007sums${ESC}[K`,
      '2026-12-24T10:00:02.0000000Z 10%\r50%\r100% done\r',
      '[2026-12-24 10:00:03,120] INFO started at 2026-12-24T09:59:00Z',
      '\tindented\u200b text\u0000',
    ].join('\n');
    expect(plainLog(raw)).toBe(['##[group]Run npm test', 'FAIL src/total.test.ts', 'sums', '100% done', 'INFO started at 2026-12-24T09:59:00Z', '\tindented text'].join('\n'));
  });

  it('puts together what a colour code had split', () => {
    expect(plainLog(`token=ghp_abc${ESC}[0mdefghi`)).toBe('token=ghp_abcdefghi');
  });
});

describe('excerptLog', () => {
  const filler = (n: number, word = 'compiling module') => Array.from({ length: n }, (_, i) => `${word} ${i}`);

  it('leaves a short log as it is', () => {
    expect(excerptLog('a\nb\n\n', 100)).toBe('a\nb');
  });

  it('keeps the end and the lines around the errors, and says what is left out', () => {
    const text = [
      ...filler(2_000), 'src/total.ts(11,3): error TS2322: Type string is not assignable', '  the reason in detail', ...filler(2_000, 'linking'),
      'expected 700, received 900', '##[error]Process completed with exit code 1.', ...filler(400, 'cleaning up'), 'the last line',
    ].join('\n');
    const cut = excerptLog(text, 6_000);
    expect(cut.length).toBeLessThan(6_500);
    for (const part of ['error TS2322', 'the reason in detail', 'expected 700, received 900', '##[error]Process completed', 'the last line']) expect(cut).toContain(part);
    expect(cut).toMatch(/^\[… \d+ lines left out …\]\n/);
    // What is there is in its order.
    expect(cut.indexOf('TS2322')).toBeLessThan(cut.indexOf('expected 700'));
    expect(cut).not.toContain('compiling module 5\n');
  });

  it('takes the first failure when there are too many', () => {
    const text = Array.from({ length: 3_000 }, (_, i) => `test ${i} failed because of the one before`).join('\n');
    const cut = excerptLog(text, 4_000);
    expect(cut).toContain('test 0 failed');
    expect(cut).toContain('test 2999 failed');
  });

  it('does not take "0 errors" for one', () => {
    const cut = excerptLog([...filler(300), 'Found 0 errors.', ...filler(300, 'linking'), 'fatal: no space left on device', ...filler(300, 'done')].join('\n'), 2_000);
    expect(cut).toContain('no space left');
    expect(cut).not.toContain('Found 0 errors');
  });

  it('cuts a line that is itself too long, and is quick on a large log', () => {
    expect(excerptLog(`${'x'.repeat(50_000)}\nerror: here`, 2_000).length).toBeLessThan(1_000);
    const started = performance.now();
    for (const text of ['error '.repeat(90_000), 'error\n'.repeat(90_000), `${ESC}[`.repeat(250_000), ' '.repeat(500_000), '0 '.repeat(250_000), `${ESC}]`.repeat(250_000), `${'\r'.repeat(500_000)}x`, '\r'.repeat(500_000)]) excerptLog(plainLog(text), 14_000);
    expect(performance.now() - started).toBeLessThan(3_000);
  });
});
