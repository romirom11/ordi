/** A pull request's diff in a review: the numbers its lines carry, and how much of it a brief takes. */
import { describe, it, expect } from 'vitest';
import { commentableLines, parsePatch, renderDiff, type DiffFile } from './review-diff';

const PATCH = [
  '@@ -10,4 +10,4 @@ export function total(items) {', '   const rows = items;', '-  return 0;', '+  return rows[0].price;', '', '   // end',
  '@@ -40 +40,2 @@', '--- a removed line that looks like a header', '+++ an added one', '+done();', '\\ No newline at end of file',
].join('\n');
const file = (over: Partial<DiffFile> = {}): DiffFile => ({ path: 'src/total.ts', status: 'modified', additions: 3, deletions: 2, patch: PATCH, ...over });

describe('the lines of a patch', () => {
  it('are numbered on both sides, across hunks, by what the hunk headers say', () => {
    expect(parsePatch(PATCH).filter((l) => l.kind === 'add' || l.kind === 'del').map((l) => [l.kind, l.left, l.right, l.text])).toEqual([
      ['del', 11, null, '  return 0;'], ['add', null, 11, '  return rows[0].price;'],
      ['del', 40, null, '-- a removed line that looks like a header'], ['add', null, 40, '++ an added one'], ['add', null, 41, 'done();'],
    ]);
    const lines = commentableLines(PATCH);
    expect([...lines.RIGHT]).toEqual([10, 11, 12, 13, 40, 41]);
    expect([...lines.LEFT]).toEqual([11, 40]);
  });

  it('a new file, a removed one, Windows line ends, and no patch at all', () => {
    expect([...commentableLines('@@ -0,0 +1,2 @@\n+a\n+b').RIGHT]).toEqual([1, 2]);
    const gone = commentableLines('@@ -1,2 +0,0 @@\n-a\n-b');
    expect([[...gone.LEFT], [...gone.RIGHT]]).toEqual([[1, 2], []]);
    expect(parsePatch('@@ -1 +1 @@\r\n-a\r\n+b\r').at(-1)).toMatchObject({ kind: 'add', text: 'b' });
    expect(commentableLines(null)).toEqual({ RIGHT: new Set(), LEFT: new Set() });
  });

  it('text after the hunk is over is nobody\'s line', () => {
    expect([...commentableLines('@@ -1 +1 @@\n-a\n+b\n+c').RIGHT]).toEqual([1]);
  });
});

describe('the diff in a brief', () => {
  it('shows each line with the number a finding names', () => {
    const { text, cut } = renderDiff([file({ previousPath: 'src/sum.ts', status: 'renamed' })]);
    expect(cut).toEqual([]);
    expect(text).toContain('=== src/total.ts (was src/sum.ts) · renamed · +3 -2');
    expect(text).toContain('\nL11 -  return 0;\nR11 +  return rows[0].price;\n');
    expect(text).toContain('\nR10    const rows = items;');
  });

  it('says so when a file has no diff text, is cut, or does not fit at all', () => {
    const big = `@@ -0,0 +1,100 @@\n${Array.from({ length: 100 }, (_, i) => `+line ${i} of a long file`).join('\n')}`;
    const { text, cut } = renderDiff([file({ path: 'logo.png', patch: null }), file({ path: 'big.ts', patch: big }), file({ path: 'last.ts' })], { total: 1_100, file: 800 });
    expect(cut).toEqual(['big.ts', 'last.ts']);
    expect(text).toContain('logo.png · modified · +3 -2\n[no diff text:');
    expect(text).toMatch(/\[cut here: \d+ more lines of this file's diff do not fit; read the file in the checkout\]/);
    expect(text).toContain('- last.ts · modified · +3 -2');
    expect(text.length).toBeLessThan(1_600);
  });

  it('cuts one endless line, not the file', () => {
    const { text } = renderDiff([file({ patch: `@@ -0,0 +1,2 @@\n+${'x'.repeat(9_000)}\n+after` })]);
    expect(text).toContain('… [line cut]');
    expect(text).toContain('R2 +after');
    expect(text.length).toBeLessThan(800);
  });
});
