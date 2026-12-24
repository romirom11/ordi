import { describe, expect, it } from 'vitest';
import { matchSnippet } from '../domains/assistant/snippet';

describe('the passage a search shows', () => {
  it('is the whole message when it is short, on one line', () => {
    expect(matchSnippet('Скільки нам винен\n\nAcme?', 'acme')).toBe('Скільки нам винен Acme?');
  });

  it('starts a little before the match, at a word, and says what was left out', () => {
    const text = `${'Перше речення про щось зовсім інше. '.repeat(5)}Рахунок для Acme прострочено. ${'Далі ще багато тексту. '.repeat(20)}`;
    const snippet = matchSnippet(text, 'ACME');
    expect(snippet).toMatch(/^…\S.* Рахунок для Acme прострочено\. Далі/);
    expect(snippet.endsWith('…')).toBe(true);
    expect(snippet.length).toBeLessThanOrEqual(162);
    expect(snippet.indexOf('Acme')).toBeLessThan(45);
  });

  it('takes the signs of a pattern as they are', () => {
    expect(matchSnippet(`${'x '.repeat(60)}cost (net) is 5$`, '(net)')).toContain('(net) is 5$');
  });

  it('reads a table as its cells', () => {
    expect(matchSnippet('Open deals:\n\n| Client | Value |\n|---|---:|\n| Globex | 48 000 |\n\n---\n\nThat is all - for now.', 'globex'))
      .toBe('Open deals: Client · Value Globex · 48 000 That is all - for now.');
  });

  it('shows the start when the match cannot be placed', () => {
    expect(matchSnippet('Nothing here', 'zzz')).toBe('Nothing here');
  });
});
