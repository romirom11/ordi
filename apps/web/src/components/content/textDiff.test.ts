import { describe, it, expect } from 'vitest';
import { diffParts, diffWords } from './textDiff';

describe('diffWords', () => {
  it('marks what was removed and added, word by word', () => {
    expect(diffWords('We ship on Friday', 'We ship on Monday')).toEqual([
      { op: 'same', text: 'We ship on ' },
      { op: 'removed', text: 'Friday' },
      { op: 'added', text: 'Monday' },
    ]);
  });

  it('joins back into each side exactly, line breaks included', () => {
    const a = 'Line one\nline two — with a dash';
    const b = 'Line one\n\nline two – with a dash';
    const d = diffWords(a, b);
    expect(d.filter((p) => p.op !== 'added').map((p) => p.text).join('')).toBe(a);
    expect(d.filter((p) => p.op !== 'removed').map((p) => p.text).join('')).toBe(b);
  });

  it('is one piece for equal text and nothing for two empty ones', () => {
    expect(diffWords('same', 'same')).toEqual([{ op: 'same', text: 'same' }]);
    expect(diffWords('', '')).toEqual([]);
  });
});

describe('diffParts', () => {
  it('compares parts by position and marks added and removed parts whole', () => {
    const d = diffParts([{ body: 'a' }, { body: 'b' }], [{ body: 'a' }, { body: 'c' }, { body: 'd' }]);
    expect(d.map((p) => p.status)).toEqual(['same', 'changed', 'added']);
    expect(diffParts([{ body: 'x' }], []).map((p) => p.status)).toEqual(['removed']);
  });
});
