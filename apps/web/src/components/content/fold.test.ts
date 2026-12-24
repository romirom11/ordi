import { describe, expect, it } from 'vitest';
import { foldText } from './fold';

describe('where a network folds a post', () => {
  it('shows a short post whole, and any post where the fold is not known', () => {
    expect(foldText('Short.', 'linkedin')).toEqual({ head: 'Short.', rest: '' });
    const long = 'word '.repeat(200);
    for (const kind of ['telegram', 'threads', 'other']) expect(foldText(long, kind)).toEqual({ head: long, rest: '' });
  });

  it('cuts at a word, and loses nothing', () => {
    const text = 'слово '.repeat(60).trim();
    const { head, rest } = foldText(text, 'instagram');
    expect(head + rest).toBe(text);
    expect([...head].length).toBeLessThanOrEqual(125);
    expect(head.endsWith('слово')).toBe(true);
  });

  it('counts an emoji as one and never splits it', () => {
    const { head, rest } = foldText('🎉'.repeat(130), 'facebook');
    expect([...head]).toHaveLength(125);
    expect([...rest]).toHaveLength(5);
  });

  it('folds a LinkedIn post after its third line', () => {
    expect(foldText('One\nTwo\nThree\nFour', 'linkedin')).toEqual({ head: 'One\nTwo\nThree', rest: '\nFour' });
  });
});
