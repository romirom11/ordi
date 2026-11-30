import { describe, expect, it } from 'vitest';
import { canonicalJson, checkContentText, contentTextLength } from './content-checks';
import { canMoveContentItem, contentItemVisibleToGuest, CONTENT_ITEM_STATUSES, CONTENT_ITEM_TRANSITIONS } from './schemas/content';

const X = { name: 'X', charLimit: 280 };

describe('checkContentText', () => {
  it('passes a clean post', () => {
    expect(checkContentText([{ body: 'Calls, analysed.' }], X, { bannedSymbols: ['—'], bannedWords: ['AI'] })).toEqual([]);
  });

  it('counts code points, so an emoji or a Cyrillic letter is one character', () => {
    expect(contentTextLength('😀')).toBe(1);
    expect(contentTextLength('Привіт')).toBe(6);
    expect(checkContentText([{ body: '😀'.repeat(280) }], X, null)).toEqual([]);
    const [w] = checkContentText([{ body: '😀'.repeat(281) }], X, null);
    expect(w).toMatchObject({ kind: 'too_long', part: 0, length: 281, limit: 280, text: '281' });
    expect(w!.message).toBe('Part 1 has 281 characters; X allows 280.');
  });

  it('checks each part of a thread against the limit and names the part', () => {
    const parts = [{ body: 'a' }, { body: 'b'.repeat(10) }, { body: 'c'.repeat(291) }];
    const out = checkContentText(parts, X, null);
    expect(out).toEqual([expect.objectContaining({ kind: 'too_long', part: 2, length: 291 })]);
    expect(out[0]!.message).toContain('Part 3');
  });

  it('has no limit for a network without one, or no network', () => {
    expect(checkContentText([{ body: 'x'.repeat(10000) }], { charLimit: null }, null)).toEqual([]);
    expect(checkContentText([{ body: 'x'.repeat(10000) }], null, null)).toEqual([]);
  });

  it('flags banned symbols literally, the em and en dash among them', () => {
    const out = checkContentText([{ body: 'Fast — and cheap' }, { body: 'pages 1–3' }], X, { bannedSymbols: ['—', '–'] });
    expect(out).toEqual([
      expect.objectContaining({ kind: 'banned_symbol', part: 0, text: '—' }),
      expect.objectContaining({ kind: 'banned_symbol', part: 1, text: '–' }),
    ]);
  });

  it('flags banned words case-insensitively and as whole words, quoting the text as written', () => {
    const out = checkContentText([{ body: 'We said our Revolutionary AI works.' }], X, { bannedWords: ['ai', 'revolutionary'] });
    expect(out.map((w) => [w.kind, w.text])).toEqual([['banned_word', 'AI'], ['banned_word', 'Revolutionary']]);
    // "ai" inside "said" is not the word.
    expect(checkContentText([{ body: 'He said so.' }], X, { bannedWords: ['ai'] })).toEqual([]);
  });

  it('matches Cyrillic words whole and case-insensitively', () => {
    const out = checkContentText([{ body: 'Наш Стартап росте' }], X, { bannedWords: ['стартап'] });
    expect(out).toEqual([expect.objectContaining({ kind: 'banned_word', text: 'Стартап' })]);
    expect(checkContentText([{ body: 'стартапи' }], X, { bannedWords: ['стартап'] })).toEqual([]);
  });

  it('matches a term that is not a word wherever it appears', () => {
    const out = checkContentText([{ body: 'Learn C++ today #ad' }], X, { bannedWords: ['c++', '#ad'] });
    expect(out.map((w) => w.text)).toEqual(['C++', '#ad']);
  });

  it('flags what the brand never mentions, apart from banned words', () => {
    const out = checkContentText([{ body: 'Remember AgentPass?' }], X, { neverMention: ['agentpass'] });
    expect(out).toEqual([expect.objectContaining({ kind: 'never_mention', part: 0, text: 'AgentPass' })]);
    expect(out[0]!.message).toBe('Part 1 mentions "AgentPass", which the brand never mentions.');
  });

  it('treats regex characters in a term as text', () => {
    expect(checkContentText([{ body: 'costs $5 (net)' }], X, { bannedWords: ['$5 (net)'] })).toHaveLength(1);
    expect(checkContentText([{ body: 'costs 5' }], X, { bannedWords: ['.'] })).toEqual([]);
  });

  it('returns the warnings of every part in order', () => {
    const out = checkContentText([{ body: 'a — b' }, { body: 'x'.repeat(300) + ' AI' }], X, { bannedSymbols: ['—'], bannedWords: ['AI'] });
    expect(out.map((w) => [w.part, w.kind])).toEqual([[0, 'banned_symbol'], [1, 'too_long'], [1, 'banned_word']]);
  });
});

describe('canonicalJson', () => {
  it('gives one text for one value, whatever the key order', () => {
    expect(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: null } })).toBe('{"a":{"c":null,"d":[2,{"y":2,"z":1}]},"b":1}');
    expect(canonicalJson({ a: 1, b: 2 })).toBe(canonicalJson({ b: 2, a: 1 }));
    expect(canonicalJson({ a: undefined, b: 1 })).toBe('{"b":1}');
  });
});

describe('publication statuses', () => {
  it('maps every status, and published is final', () => {
    for (const s of CONTENT_ITEM_STATUSES) expect(CONTENT_ITEM_TRANSITIONS[s]).toBeDefined();
    expect(CONTENT_ITEM_TRANSITIONS.published).toEqual([]);
  });

  it('allows approval only from review, and publishing only from approved', () => {
    for (const s of CONTENT_ITEM_STATUSES) {
      expect(canMoveContentItem(s, 'approved')).toBe(s === 'in_review' || s === 'paused');
      expect(canMoveContentItem(s, 'published')).toBe(s === 'approved');
    }
  });

  it('shows a guest only what reached review, a paused one by the status it left', () => {
    expect(['idea', 'draft', 'in_review', 'approved', 'published'].map((s) => contentItemVisibleToGuest(s, null)))
      .toEqual([false, false, true, true, true]);
    expect(contentItemVisibleToGuest('paused', 'approved')).toBe(true);
    expect(contentItemVisibleToGuest('paused', 'draft')).toBe(false);
    expect(contentItemVisibleToGuest('paused', null)).toBe(false);
  });
});
