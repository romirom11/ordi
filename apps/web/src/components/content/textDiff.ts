/**
 * A word-level diff for the version history of a publication's text
 * (plan 2026-11-30-001, R6). Whitespace runs are tokens of their own, so line
 * breaks show up as changes and the pieces join back into the exact text.
 */
export type DiffOp = 'same' | 'added' | 'removed';
export interface DiffPiece { op: DiffOp; text: string }

const tokens = (s: string): string[] => s.split(/(\s+)/).filter((x) => x !== '');

/** Past this many token pairs the table is too big to build: the text reads as replaced. */
const MAX_CELLS = 4_000_000;

function merge(out: DiffPiece[], op: DiffOp, text: string): void {
  const last = out[out.length - 1];
  if (last && last.op === op) last.text += text;
  else out.push({ op, text });
}

/** What changed from `before` to `after`, in order, with adjacent pieces of one kind merged. */
export function diffWords(before: string, after: string): DiffPiece[] {
  if (before === after) return before ? [{ op: 'same', text: before }] : [];
  const a = tokens(before);
  const b = tokens(after);
  const out: DiffPiece[] = [];
  if (a.length * b.length > MAX_CELLS) {
    if (before) out.push({ op: 'removed', text: before });
    if (after) out.push({ op: 'added', text: after });
    return out;
  }
  // Longest common subsequence, filled from the end so the walk goes forward.
  const w = b.length + 1;
  const lcs = new Uint32Array((a.length + 1) * w);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i * w + j] = a[i] === b[j] ? lcs[(i + 1) * w + j + 1]! + 1 : Math.max(lcs[(i + 1) * w + j]!, lcs[i * w + j + 1]!);
    }
  }
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { merge(out, 'same', a[i]!); i++; j++; }
    else if (lcs[(i + 1) * w + j]! >= lcs[i * w + j + 1]!) { merge(out, 'removed', a[i]!); i++; }
    else { merge(out, 'added', b[j]!); j++; }
  }
  while (i < a.length) merge(out, 'removed', a[i++]!);
  while (j < b.length) merge(out, 'added', b[j++]!);
  return out;
}

export interface PartDiff { index: number; status: 'same' | 'changed' | 'added' | 'removed'; pieces: DiffPiece[] }

/** Part by part: a part only one side has is added or removed whole. */
export function diffParts(before: ReadonlyArray<{ body: string }>, after: ReadonlyArray<{ body: string }>): PartDiff[] {
  const n = Math.max(before.length, after.length);
  return Array.from({ length: n }, (_, index) => {
    const a = before[index]?.body;
    const b = after[index]?.body;
    if (a === undefined) return { index, status: 'added' as const, pieces: [{ op: 'added' as const, text: b ?? '' }] };
    if (b === undefined) return { index, status: 'removed' as const, pieces: [{ op: 'removed' as const, text: a }] };
    return { index, status: a === b ? 'same' as const : 'changed' as const, pieces: diffWords(a, b) };
  });
}
