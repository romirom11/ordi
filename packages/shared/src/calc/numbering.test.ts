import { describe, expect, it } from 'vitest';
import { DEFAULT_NUMBER_PATTERNS, formatDocumentNumber, numberPatternProblem } from './numbering';

describe('document numbers', () => {
  it('fills the date and the padded count', () => {
    expect(formatDocumentNumber(DEFAULT_NUMBER_PATTERNS.invoice, 42, '2026-03-05')).toBe('INV-2026-0042');
    expect(formatDocumentNumber('{seq}/{MM}/{YY}', 7, '2026-03-05')).toBe('7/03/26');
    expect(formatDocumentNumber(' РФ-{seq:3} ', 12345, '2026-03-05')).toBe('РФ-12345');
  });

  it('names what is wrong with a pattern', () => {
    expect(numberPatternProblem(DEFAULT_NUMBER_PATTERNS.quote, 'year')).toBeNull();
    expect(numberPatternProblem('{seq}', 'none')).toBeNull();
    expect(numberPatternProblem('INV-{YYYY}', 'year')).toBe('no_seq');
    expect(numberPatternProblem('INV-{seq}', 'year')).toBe('no_year');
    expect(numberPatternProblem('INV-{DD}-{seq}', 'none')).toBe('unknown_token');
    expect(numberPatternProblem('INV-{seq:0}', 'none')).toBe('unknown_token');
    expect(numberPatternProblem('"{seq}', 'none')).toBe('bad_character');
    expect(numberPatternProblem(`${'x'.repeat(40)}{seq}`, 'none')).toBe('too_long');
  });
});
