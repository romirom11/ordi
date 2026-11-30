import { describe, it, expect } from 'vitest';
import {
  activeFilterCount, filtersFromParams, filtersQuery, modeFromParams, paramsFromSavedView, savedViewBody, withFilters,
} from './planFilters';

describe('plan filters in the URL', () => {
  it('reads the filters and drops values the API would refuse', () => {
    const f = filtersFromParams(new URLSearchParams('brand=b1&status=in_review,bogus,approved&type=thread&item=x'));
    expect(f).toEqual({ brandId: 'b1', status: ['in_review', 'approved'], type: ['thread'] });
    expect(activeFilterCount(f)).toBe(3);
  });

  it('writes them back and keeps the other parameters', () => {
    const sp = withFilters(new URLSearchParams('mode=week&date=2026-12-01&brand=old'), {
      accountId: 'a1', status: ['draft'], type: [],
    });
    expect(sp.get('mode')).toBe('week');
    expect(sp.get('date')).toBe('2026-12-01');
    expect(sp.get('brand')).toBeNull();
    expect(sp.get('account')).toBe('a1');
    expect(sp.get('status')).toBe('draft');
    expect(sp.has('type')).toBe(false);
  });

  it('turns them into the list query', () => {
    expect(filtersQuery({ rubricId: 'r1', status: ['draft', 'idea'], type: [] }))
      .toMatchObject({ rubricId: 'r1', status: 'draft,idea', type: undefined });
  });

  it('defaults to the month view', () => {
    expect(modeFromParams(new URLSearchParams(''))).toBe('month');
    expect(modeFromParams(new URLSearchParams('mode=list'))).toBe('list');
    expect(modeFromParams(new URLSearchParams('mode=year'))).toBe('month');
  });
});

describe('saved views of the plan', () => {
  it('stores the filters with the mode as a content_item view', () => {
    const body = savedViewBody('Ordi this week', { mode: 'week', filters: { brandId: 'b1', status: ['in_review'], type: [] } });
    expect(body).toMatchObject({ entityType: 'content_item', layout: 'calendar', filters: { brandId: 'b1', status: ['in_review'], mode: 'week' } });
    expect(savedViewBody('List', { mode: 'list', filters: { status: [], type: [] } }).layout).toBe('list');
  });

  it('applies a stored view over the current URL, replacing the filters but not the date', () => {
    const sp = paramsFromSavedView(new URLSearchParams('date=2026-12-01&network=n1'), { brandId: 'b2', status: ['approved'], mode: 'list' });
    expect(sp.get('brand')).toBe('b2');
    expect(sp.get('network')).toBeNull();
    expect(sp.get('status')).toBe('approved');
    expect(sp.get('mode')).toBe('list');
    expect(sp.get('date')).toBe('2026-12-01');
  });
});
