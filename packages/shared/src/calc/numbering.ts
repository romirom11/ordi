/** Invoice, quote and change order numbers from a pattern: `INV-{YYYY}-{seq:4}` → `INV-2026-0042`. */

export const NUMBERED_DOCUMENTS = ['invoice', 'quote', 'change_order'] as const;
export type NumberedDocument = (typeof NUMBERED_DOCUMENTS)[number];
export type NumberReset = 'none' | 'year';

export const DEFAULT_NUMBER_PATTERNS: Record<NumberedDocument, string> = {
  invoice: 'INV-{YYYY}-{seq:4}',
  quote: 'QUO-{YYYY}-{seq:4}',
  change_order: 'CO-{YYYY}-{seq:4}',
};

const TOKEN = /\{(YYYY|YY|MM|seq(?::([1-9]))?)\}/g;

export type NumberPatternProblem = 'no_seq' | 'unknown_token' | 'no_year' | 'too_long' | 'bad_character';

/**
 * What makes a pattern unusable, or null. A count that starts over every year
 * needs the year in the number, or next January repeats this one's numbers.
 */
export function numberPatternProblem(pattern: string, resetPeriod: NumberReset): NumberPatternProblem | null {
  if (pattern.trim().length > 40) return 'too_long';
  const literal = pattern.replace(TOKEN, '');
  if (/[{}]/.test(literal)) return 'unknown_token';
  if (/["\\\u0000-\u001f]/.test(literal)) return 'bad_character';
  if (!/\{seq(:[1-9])?\}/.test(pattern)) return 'no_seq';
  if (resetPeriod === 'year' && !/\{YY(YY)?\}/.test(pattern)) return 'no_year';
  return null;
}

/** `date` is an ISO day; the count is padded to the width the pattern asks for and never cut. */
export function formatDocumentNumber(pattern: string, seq: number, date: string): string {
  return pattern.trim().replace(TOKEN, (_all, token: string, width?: string) => {
    if (token === 'YYYY') return date.slice(0, 4);
    if (token === 'YY') return date.slice(2, 4);
    if (token === 'MM') return date.slice(5, 7);
    return String(seq).padStart(Number(width ?? 1), '0');
  });
}
