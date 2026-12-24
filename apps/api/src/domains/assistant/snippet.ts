/** A passage of a found message: what stands around the first match, on one line. */

const BEFORE = 40;
const LENGTH = 160;

export function matchSnippet(text: string, q: string): string {
  const line = text
    // A table reads as its cells, without the line under its header; neither does a rule say anything.
    .replace(/^[ \t]*[|:-][ \t|:-]*$/gm, '').replace(/^[ \t]*\||\|[ \t]*$/gm, '').replace(/[ \t]*\|[ \t]*/g, ' · ')
    .replace(/\s+/g, ' ').trim();
  const at = line.search(new RegExp(q.trim().replace(/\s+/g, ' ').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu'));
  if (at <= BEFORE) return cut(line, 0);
  // From the start of a word, unless the nearest one is too far.
  const from = at - BEFORE;
  const space = line.indexOf(' ', from);
  return cut(line, space >= 0 && space < at ? space + 1 : from);
}

function cut(line: string, from: number): string {
  // By characters, so an emoji at the edge stays whole.
  const chars = [...line.slice(from)];
  return `${from > 0 ? '…' : ''}${chars.slice(0, LENGTH).join('').trim()}${chars.length > LENGTH ? '…' : ''}`;
}
