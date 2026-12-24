/**
 * The log of a failed job, as an agent's brief can carry it (plan
 * 2026-12-24-001, U4, R33): plain text, and of a long one the parts that say
 * what went wrong. Pure and linear in the length of the log. Secrets are the
 * caller's to remove, between the two steps: after cleaning, because a colour
 * code can stand in the middle of one, and before cutting, because half a
 * secret is no longer recognised.
 */
import { capPeopleText } from './people-text';

/** Colours and cursor movements. */
// eslint-disable-next-line no-control-regex
const ANSI = /[\u001b\u009b]\[?[0-9;:?<=>]*[ -/]*[@-~]/g;
/** Titles and links, with their text up to the end mark. */
// eslint-disable-next-line no-control-regex
const OSC = /\u001b\][^\u0007\u001b\n]*(?:\u0007|\u001b\\)?/g;
/** The time GitHub and others put before every line. */
const TIME = /^\uFEFF?\[?\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:[.,]\d{1,9})?(?:Z|[+-]\d\d:?\d\d)?\]?[ \t]?/;
// eslint-disable-next-line no-control-regex
const INVISIBLE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

/** The log as a person would read it: no colours, no times, and of a line drawn over itself only its last state. */
export function plainLog(raw: string): string {
  return raw.split('\n').map((line) => {
    const text = line.replace(OSC, '').replace(ANSI, '');
    // Counted by hand: as a pattern this takes the square of a long run of them.
    let end = text.length;
    while (end > 0 && text[end - 1] === '\r') end -= 1;
    // A progress bar rewrites its line with a carriage return.
    return text.slice(text.lastIndexOf('\r', end - 1) + 1, end).replace(TIME, '').replace(INVISIBLE, '').trimEnd();
  }).join('\n');
}

/** What the forge itself marks as the error. The output that explains it stands above. */
const MARKED = /^##\[error\]|^::error\b/;
const ERROR = /\b(?:error|errors|failed|failure|failures|fatal|panic|panicked|exception|traceback|assertion\w*|segfault|unhandled|undefined reference|cannot find|not found|denied|timed out|timeout|refused|not ok|killed)\b|(?:Error|Exception):|[✗✘✖×]|^\s*FAIL\b|^E\s{2,}|ERR!/i;
/** Lines that say there was none. */
const NO_ERROR = /\b(?:0|no) (?:errors?|failed|failures?)\b|\b(?:errors?|failed|failures?)[:=]\s*0\b/i;

const LINE_LIMIT = 600;
/** Lines kept before and after one that names an error. */
const AROUND = { marked: [40, 2], plain: [3, 10] } as const;
/** The part of an excerpt its last lines may take. */
const TAIL_SHARE = 0.35;

/**
 * At most about `limit` characters of a log: its end, and the lines around
 * the errors, the marked ones first and then from the top, since the first
 * failure is usually the cause of the rest. In their order, with a note where
 * lines are left out.
 */
export function excerptLog(text: string, limit: number): string {
  const lines = text.split('\n').map((l) => (l.length > LINE_LIMIT ? capPeopleText(l, LINE_LIMIT) : l));
  while (lines.length && !lines.at(-1)) lines.pop();
  const total = lines.reduce((n, l) => n + l.length + 1, 0);
  if (total <= limit) return lines.join('\n');

  const keep = new Uint8Array(lines.length);
  let left = limit;
  const take = (i: number, budget: number): boolean => {
    if (i < 0 || i >= lines.length || keep[i]) return true;
    if (lines[i]!.length + 1 > budget) return false;
    keep[i] = 1;
    left -= lines[i]!.length + 1;
    return true;
  };
  const floor = limit * (1 - TAIL_SHARE);
  for (let i = lines.length - 1; i >= 0 && take(i, left - floor); i -= 1);
  /** The line itself, then outwards: what does not fit is the farthest. */
  const window = (at: number, [before, after]: readonly [number, number]) => {
    if (!take(at, left)) return;
    for (let d = 1; d <= Math.max(before, after); d += 1) {
      if (d <= before && !take(at - d, left)) return;
      if (d <= after && !take(at + d, left)) return;
    }
  };
  const marked: number[] = [];
  const plain: number[] = [];
  lines.forEach((l, i) => { if (MARKED.test(l)) marked.push(i); else if (ERROR.test(l) && !NO_ERROR.test(l)) plain.push(i); });
  for (const i of marked) window(i, AROUND.marked);
  for (const i of plain) window(i, AROUND.plain);

  const out: string[] = [];
  let skipped = 0;
  const note = () => { if (skipped) out.push(`[… ${skipped} lines left out …]`); skipped = 0; };
  lines.forEach((l, i) => { if (keep[i]) { note(); out.push(l); } else skipped += 1; });
  note();
  return out.join('\n');
}
