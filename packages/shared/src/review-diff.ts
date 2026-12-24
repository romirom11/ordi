/**
 * A pull request's diff as a review needs it (plan 2026-12-24-001, U2):
 * which lines of it a comment can be put on, and how it is written into the
 * reviewer's brief. Pure; the files come from the forge.
 */

/** One changed file, as the forge describes it. */
export interface DiffFile {
  path: string;
  /** The path before a rename. */
  previousPath?: string | null;
  status: string; // added | modified | removed | renamed | …, the forge's word
  additions: number;
  deletions: number;
  /** The hunks in unified form; null for a binary file or one too large for the forge to show. */
  patch: string | null;
}

export type DiffSide = 'RIGHT' | 'LEFT';

export interface PatchLine {
  kind: 'hunk' | 'context' | 'add' | 'del' | 'note';
  /** The line's number before and after the change; null where the line does not exist. */
  left: number | null;
  right: number | null;
  text: string;
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** The lines of a patch with their numbers on both sides. */
export function parsePatch(patch: string): PatchLine[] {
  const out: PatchLine[] = [];
  let left = 0;
  let right = 0;
  // What the hunk's header says is still to come: a line outside it is not
  // the file's, however much it looks like one.
  let leftToCome = 0;
  let rightToCome = 0;
  for (const raw of patch.split('\n')) {
    const text = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (leftToCome <= 0 && rightToCome <= 0) {
      const hunk = HUNK.exec(text);
      if (hunk) {
        left = Number(hunk[1]);
        right = Number(hunk[3]);
        leftToCome = hunk[2] === undefined ? 1 : Number(hunk[2]);
        rightToCome = hunk[4] === undefined ? 1 : Number(hunk[4]);
        out.push({ kind: 'hunk', left: null, right: null, text });
      } else if (text.startsWith('\\')) {
        out.push({ kind: 'note', left: null, right: null, text });
      }
      continue;
    }
    const mark = text[0];
    if (mark === '+') {
      out.push({ kind: 'add', left: null, right, text: text.slice(1) });
      right += 1; rightToCome -= 1;
    } else if (mark === '-') {
      out.push({ kind: 'del', left, right: null, text: text.slice(1) });
      left += 1; leftToCome -= 1;
    } else if (mark === '\\') {
      out.push({ kind: 'note', left: null, right: null, text });
    } else {
      // A context line; some tools drop the space of an empty one.
      out.push({ kind: 'context', left, right, text: text.slice(1) });
      left += 1; right += 1; leftToCome -= 1; rightToCome -= 1;
    }
  }
  return out;
}

/**
 * The lines a comment can be put on: on the right side the added lines and
 * the context the forge shows around them, on the left the removed ones.
 */
export function commentableLines(patch: string | null): Record<DiffSide, Set<number>> {
  const lines = { RIGHT: new Set<number>(), LEFT: new Set<number>() };
  if (!patch) return lines;
  for (const l of parsePatch(patch)) {
    if (l.kind === 'add' || l.kind === 'context') lines.RIGHT.add(l.right!);
    else if (l.kind === 'del') lines.LEFT.add(l.left!);
  }
  return lines;
}

/** The most of the diff a brief carries, and of one file in it. The agent reads the rest from the checkout. */
export const REVIEW_DIFF_LIMIT = 120_000;
export const REVIEW_DIFF_FILE_LIMIT = 24_000;
/** A single line longer than this (a minified file) is cut. */
const LINE_LIMIT = 500;

/** One line as the brief shows it: its side and number, then the change. */
function renderLine(l: PatchLine): string {
  const text = l.text.length > LINE_LIMIT ? `${l.text.slice(0, LINE_LIMIT)} … [line cut]` : l.text;
  switch (l.kind) {
    case 'add': return `R${l.right} +${text}`;
    case 'del': return `L${l.left} -${text}`;
    case 'context': return `R${l.right}  ${text}`;
    default: return text;
  }
}

function renderFile(file: DiffFile, limit: number): { text: string; cut: boolean } {
  const from = file.previousPath && file.previousPath !== file.path ? ` (was ${file.previousPath})` : '';
  const head = `=== ${file.path}${from} · ${file.status} · +${file.additions} -${file.deletions}`;
  if (file.patch === null) return { text: `${head}\n[no diff text: a binary file, or one the forge does not show; read it in the checkout if it matters]`, cut: false };
  const lines = parsePatch(file.patch).map(renderLine);
  let size = head.length;
  const kept: string[] = [];
  for (const line of lines) {
    if (size + line.length + 1 > limit) break;
    kept.push(line);
    size += line.length + 1;
  }
  const cut = kept.length < lines.length;
  return {
    text: [head, ...kept, ...(cut ? [`[cut here: ${lines.length - kept.length} more lines of this file's diff do not fit; read the file in the checkout]`] : [])].join('\n'),
    cut,
  };
}

/**
 * The diff for the brief, every line numbered the way a finding names it
 * (`R42` after the change, `L40` for a removed line). Each file is cut on
 * its own, and a file there is no room for is still named.
 */
export function renderDiff(files: readonly DiffFile[], limits: { total?: number; file?: number } = {}): { text: string; cut: string[] } {
  const total = limits.total ?? REVIEW_DIFF_LIMIT;
  const perFile = limits.file ?? REVIEW_DIFF_FILE_LIMIT;
  const parts: string[] = [];
  const cut: string[] = [];
  const unnamed: DiffFile[] = [];
  let size = 0;
  for (const file of files) {
    const room = Math.min(perFile, total - size);
    if (room < 400) {
      cut.push(file.path);
      unnamed.push(file);
      continue;
    }
    const one = renderFile(file, room);
    parts.push(one.text);
    size += one.text.length + 2;
    if (one.cut) cut.push(file.path);
  }
  if (unnamed.length) {
    const names = unnamed.slice(0, 200).map((f) => `- ${f.path} · ${f.status} · +${f.additions} -${f.deletions}`);
    parts.push([`[these changed files do not fit the brief at all; read them in the checkout]`, ...names,
      ...(unnamed.length > names.length ? [`- and ${unnamed.length - names.length} more`] : [])].join('\n'));
  }
  return { text: parts.join('\n\n'), cut };
}
