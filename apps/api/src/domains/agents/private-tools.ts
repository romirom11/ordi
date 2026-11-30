/**
 * Tools whose calls stay out of the run log (content plan 2026-11-30-001).
 *
 * Everyone who reads a task reads its runs, a guest of the project included,
 * and the run log carries each tool's arguments and the start of its result.
 * The brand tools carry the brand card, which a guest may never read: their
 * arguments (update_brand's are card content) and their results are recorded
 * as a neutral line, with the tool's name and nothing else.
 *
 * Pure, so the worker and the API share it: the worker keeps the result of
 * such a call out of what it sends, and the API (run-events.ts) rewrites the
 * events again before they are stored or streamed, whoever sent them.
 */

const LINES: Record<string, (input: unknown) => string> = {
  list_brands: () => 'listed brands',
  get_brand: (input) => {
    const ref = typeof (input as { brand?: unknown } | null)?.brand === 'string' ? (input as { brand: string }).brand.trim() : '';
    // An id names nothing; a name is the brand's, so it is left out.
    return /^[0-9a-hjkmnp-tv-z]{26}$/i.test(ref) ? `read brand ${ref}` : 'read a brand';
  },
  update_brand: () => 'proposed a brand change',
};

/** The tool's own name, whatever the runtime prefixed it with (`mcp__ordi__get_brand`). */
function baseName(name: string): string {
  const parts = name.split('__');
  return parts[parts.length - 1] ?? name;
}

/** Is this one of the tools whose calls stay out of the log? */
export function isPrivateTool(name: unknown): boolean {
  return typeof name === 'string' && baseName(name) in LINES;
}

/** A line this module wrote: the worker's, which the API keeps as it is. */
const WRITTEN = /^(listed brands|read a brand|read brand [0-9a-hjkmnp-tv-z]{26}|proposed a brand change)$/i;

/** The line that stands for such a call's arguments, or null for any other tool. */
export function privateToolLine(name: unknown, input: unknown): string | null {
  if (typeof name !== 'string') return null;
  const line = LINES[baseName(name)];
  if (!line) return null;
  return typeof input === 'string' && WRITTEN.test(input) ? input : line(input);
}

/** What stands for such a call's result. */
export const PRIVATE_RESULT_TEXT = 'The result is not kept in the run log: it holds the brand card.';
