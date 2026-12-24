import { describe, expect, it } from 'vitest';
import { splitMatches } from './matches';

const hits = (text: string, q: string) => splitMatches(text, q).filter((p) => p.hit).map((p) => p.text);

describe('what a search result marks', () => {
  it('marks every match in any case, in both alphabets, and loses nothing', () => {
    expect(splitMatches('Рахунок Acme, ще рахунок', 'РАХУНОК')).toEqual([
      { text: 'Рахунок', hit: true }, { text: ' Acme, ще ', hit: false }, { text: 'рахунок', hit: true },
    ]);
    expect(hits('Acme and ACME', 'acme')).toEqual(['Acme', 'ACME']);
  });

  it('takes the signs of a pattern as they are', () => {
    expect(hits('15% (net) of 15 net', '15% (net)')).toEqual(['15% (net)']);
  });

  it('marks nothing where there is nothing', () => {
    expect(splitMatches('Acme', 'zz')).toEqual([{ text: 'Acme', hit: false }]);
    expect(splitMatches('Acme', ' ')).toEqual([{ text: 'Acme', hit: false }]);
    expect(splitMatches('', 'a')).toEqual([]);
  });
});
