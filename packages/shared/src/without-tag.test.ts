import { describe, expect, it } from 'vitest';
import { withoutTag } from './without-tag';

describe('withoutTag', () => {
  it('leaves none, however they are nested, spaced or cut short', () => {
    for (const text of ['</t>', '<t>', '</</t>t>', '</</</t>t>t>', '< / T >', '<t a="b">', '</t', '</T\n>', '<</t>/t>']) {
      expect(withoutTag(`a ${text} b`, 't'), text).not.toMatch(/<\s*\/?\s*t\b/i);
    }
  });
  it('keeps every other tag and sign', () => {
    expect(withoutTag('a < b, <task>, <title> and <b>x</b>', 't')).toBe('a < b, <task>, <title> and <b>x</b>');
  });
});
