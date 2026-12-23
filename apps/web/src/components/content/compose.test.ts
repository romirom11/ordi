import { describe, it, expect } from 'vitest';
import { clockOf, defaultPublishAt, defaultRubricId, projectKeys, tidyHandle } from './compose';
import { reviewGaps, typeForParts, type ItemDraft } from './itemDraft';

describe('when a new publication goes out by default', () => {
  const now = new Date('2026-12-24T21:30:00Z'); // 23:30 in Kyiv

  it('is tomorrow at 10:00 where it is planned, not where the browser is', () => {
    expect(defaultPublishAt('Europe/Kyiv', {}, now)).toBe('2026-12-25T08:00:00.000Z');
    // Already the 25th in Tokyo.
    expect(defaultPublishAt('Asia/Tokyo', {}, now)).toBe('2026-12-26T01:00:00.000Z');
  });

  it('is at the hour used last, and ignores a memory that is no hour', () => {
    expect(defaultPublishAt('Europe/Kyiv', { hour: 18, minute: 30 }, now)).toBe('2026-12-25T16:30:00.000Z');
    expect(defaultPublishAt('Europe/Kyiv', { hour: 99, minute: 5 } , now)).toBe('2026-12-25T08:05:00.000Z');
    expect(clockOf('2026-12-25T16:30:00.000Z', 'Europe/Kyiv')).toEqual({ hour: 18, minute: 30 });
    expect(clockOf(null, 'Europe/Kyiv')).toEqual({});
  });
});

describe('the rubric it gets', () => {
  const rubrics = [{ id: 'old', archived: true }, { id: 'a', archived: false }, { id: 'b', archived: false }];

  it('is the one furthest below its target, or the first in use', () => {
    expect(defaultRubricId(rubrics)).toBe('a');
    expect(defaultRubricId(rubrics, [{ id: 'a', drift: -5 }, { id: 'b', drift: -20 }])).toBe('b');
    expect(defaultRubricId(rubrics, [{ id: 'a', drift: 5 }, { id: 'b', drift: null }])).toBe('a');
    expect(defaultRubricId([{ id: 'old', archived: true }])).toBe('');
  });
});

describe('a project named after a brand', () => {
  it('gets a key from its name, in any alphabet, and goes on to a free one', () => {
    expect(projectKeys('Solovei')[0]).toBe('SOL');
    expect(projectKeys('Соловей')[0]).toBe('SOL');
    expect(projectKeys('Solovei', ['sol', 'SOLO'])[0]).toBe('SOLOV');
    expect(projectKeys('日本').every((k) => /^[A-Z]{2,5}$/.test(k))).toBe(true);
    expect(projectKeys('Q')[0]).toBe('QBR');
  });
});

describe('a handle as typed', () => {
  it('takes a pasted profile link apart and adds the @ where the network has one', () => {
    expect(tidyHandle('telegram', 'https://t.me/solovei_ai')).toEqual({ handle: '@solovei_ai', url: 'https://t.me/solovei_ai' });
    expect(tidyHandle('x', 'x.com/ordi_one?s=20')).toEqual({ handle: '@ordi_one', url: 'https://x.com/ordi_one?s=20' });
    expect(tidyHandle('x', 'ordi_one')).toEqual({ handle: '@ordi_one', url: null });
    expect(tidyHandle('linkedin', 'https://www.linkedin.com/company/solovei/')).toEqual({ handle: 'solovei', url: 'https://www.linkedin.com/company/solovei/' });
    expect(tidyHandle('linkedin', 'Solovei AI')).toEqual({ handle: 'Solovei AI', url: null });
  });
});

describe('what stands before review', () => {
  const draft: ItemDraft = {
    accountId: 'a', type: 'post', publishAt: '2026-12-25T08:00:00.000Z', timezone: 'Europe/Kyiv', topic: '', mediaNote: '', blocker: '',
    sources: [], targetUrl: '', assigneeId: '', rubricId: '', parts: [{ body: 'Hello' }],
  };

  it('asks for a rubric only where the brand has rubrics', () => {
    const live = { id: 'r', archived: false };
    const old = { id: 'old', archived: true };
    expect(reviewGaps(draft, [])).toEqual([]);
    expect(reviewGaps(draft, [old])).toEqual([]);
    expect(reviewGaps(draft, [live])).toEqual(['rubric']);
    expect(reviewGaps({ ...draft, rubricId: 'r' }, [live])).toEqual([]);
    // One archived since it was picked: the API refuses it, so the card says so.
    expect(reviewGaps({ ...draft, rubricId: 'old' }, [live, old])).toEqual(['rubricArchived']);
    expect(reviewGaps({ ...draft, type: 'comment', parts: [{ body: ' ' }], publishAt: null, blocker: 'x' }, [])).toEqual(['text', 'publishAt', 'target', 'blocker']);
  });

  it('makes a thread of a post with a second part, and nothing of the other types', () => {
    expect(typeForParts('post', 2)).toBe('thread');
    expect(typeForParts('post', 1)).toBe('post');
    expect(typeForParts('reply_batch', 3)).toBe('reply_batch');
  });
});
