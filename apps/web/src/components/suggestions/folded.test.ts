import { describe, expect, it } from 'vitest';
import type { SuggestionView } from '@ordi/shared';
import { foldOf, withFolded, type Folded } from './folded';

const s = (id: string, over: Partial<SuggestionView> = {}): SuggestionView => ({
  id, kind: 'k', kindLabel: 'K', status: 'open', title: id, href: '/', reasons: [], actions: [], today: true, seen: false, createdAt: '',
  snoozedUntil: null, error: null, outcome: null, canUndo: false, ...over,
});
const fold = (id: string, index: number): Folded => ({ as: 'dismissed', view: s(id, { status: 'dismissed' }), index });
const ids = (rows: ReturnType<typeof withFolded>) => rows.map((r) => (r.folded ? `(${r.view.id})` : r.view.id));

describe('decided suggestions', () => {
  it('stay in their place, before and after the list is read again', () => {
    expect(ids(withFolded([s('a'), s('b'), s('c')], [fold('b', 1)]))).toEqual(['a', '(b)', 'c']);
    expect(ids(withFolded([s('a'), s('c')], [fold('b', 1)]))).toEqual(['a', '(b)', 'c']);
  });

  it('keep their order when all are decided', () => {
    expect(ids(withFolded([], [fold('c', 2), fold('a', 0), fold('b', 1)]))).toEqual(['(a)', '(b)', '(c)']);
  });

  it('a new one joins the live ones', () => {
    expect(ids(withFolded([s('new'), s('c')], [fold('a', 0)]))).toEqual(['(a)', 'new', 'c']);
  });

  it('an accept that failed folds nothing', () => {
    expect(foldOf(s('a', { status: 'accepted' }))).toBe('accepted');
    expect(foldOf(s('a', { status: 'resolved' }))).toBe('gone');
    expect(foldOf(s('a', { status: 'open', error: 'No' }))).toBeNull();
  });
});
