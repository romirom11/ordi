import { describe, it, expect } from 'vitest';
import type { ContentBrand } from '../../lib/queries';
import { changesOf, followServer, isDirty, isStale, startDraft } from './cardDraft';

function brand(version: number, tone = 'Calm', extra: Partial<ContentBrand> = {}): ContentBrand {
  return {
    id: 'b1', project: { id: 'p1', key: 'SOL', name: 'Solovei' }, name: 'Solovei', color: '#1f6feb', position: 0, version,
    accounts: [], rubrics: [], access: { edit: true, admin: false }, updatedAt: '2026-11-30T10:00:00.000Z',
    card: {
      language: 'uk', positioning: 'Call analytics', audience: 'Sales leads', tone,
      bannedTopics: [], bannedWords: [], bannedSymbols: [], neverMention: [], numberRules: '',
      facts: [{ id: 'f1', text: '40 clients', sourceUrl: null, confirmed: false }],
    },
    ...extra,
  };
}

const typed = (b: ContentBrand, tone: string) => {
  const s = startDraft(b);
  return { ...s, draft: { ...s.draft, tone } };
};

describe('the brand card draft', () => {
  it('keeps unsaved edits and the version they started from when a newer version arrives', () => {
    const editing = typed(brand(4), 'Dry');
    const after = followServer(editing, brand(5, 'Warm'));
    expect(after.draft.tone).toBe('Dry');
    expect(after.base.version).toBe(4);
    expect(isStale(after, brand(5, 'Warm'))).toBe(true);
    // What a save sends: the edit, against the version it started from (the API answers 409).
    expect(changesOf(after.base, after.draft)).toEqual({ tone: 'Dry' });
  });

  it('follows a newer version while nothing is edited', () => {
    const after = followServer(startDraft(brand(4)), brand(5, 'Warm'));
    expect(after.draft.tone).toBe('Warm');
    expect(after.base.version).toBe(5);
    expect(isDirty(after)).toBe(false);
    expect(isStale(after, brand(5, 'Warm'))).toBe(false);
  });

  it('keeps the edit through a refetch of the same version, such as an account added', () => {
    const editing = typed(brand(4), 'Dry');
    const refetched = brand(4, 'Calm', { accounts: [{ id: 'a1' } as ContentBrand['accounts'][number]] });
    const after = followServer(editing, refetched);
    expect(after.draft.tone).toBe('Dry');
    expect(after.base).toBe(refetched);
    expect(isStale(after, refetched)).toBe(false);
  });

  it('is clean again once the edit is undone by hand, and then follows the server', () => {
    const undone = typed(brand(4), 'Calm');
    expect(isDirty(undone)).toBe(false);
    expect(followServer(undone, brand(5, 'Warm')).draft.tone).toBe('Warm');
  });
});
