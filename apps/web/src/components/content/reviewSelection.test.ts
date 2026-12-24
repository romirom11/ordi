import { describe, it, expect } from 'vitest';
import {
  BULK_APPROVE_LIMIT, approveInBatches, awaitsNewer, mergeBulkResults, reconcilePicked, reconcileRefused, reconcileReview, toBatches, togglePicked,
  wasOpened, withRefused, type BulkResult,
} from './reviewSelection';

const it2 = (id: string, version: number) => ({ id, version });

describe('the review selection', () => {
  it('keeps the version each item had when it was ticked', () => {
    const opened = new Map([['a', 3], ['b', 1]]);
    const picked = togglePicked(new Map(), [it2('a', 3), it2('b', 1)], true, opened);
    expect([...picked]).toEqual([['a', 3], ['b', 1]]);
    expect([...togglePicked(picked, [it2('a', 3)], false, opened)]).toEqual([['b', 1]]);
  });

  it('does not tick a post that was never opened, or was opened at an older version', () => {
    const opened = new Map([['b', 1], ['c', 4]]);
    expect(wasOpened(opened, it2('a', 3))).toBe(false);
    expect(wasOpened(opened, it2('b', 1))).toBe(true);
    expect(wasOpened(opened, it2('c', 5))).toBe(false);
    expect([...togglePicked(new Map(), [it2('a', 3), it2('b', 1), it2('c', 5)], true, opened)]).toEqual([['b', 1]]);
  });

  it('forgets that a post was opened, and its tick, once its version moves on', () => {
    const state = { opened: new Map([['a', 3], ['b', 1], ['c', 2]]), picked: new Map([['a', 3], ['b', 1]]) };
    // "a" was ticked and "c" only opened: both changed, so both are to be read again.
    const r = reconcileReview(state, [it2('a', 4), it2('b', 1), it2('c', 3)]);
    expect(r.changed.sort()).toEqual(['a', 'c']);
    expect([...r.opened]).toEqual([['b', 1]]);
    expect([...r.picked]).toEqual([['b', 1]]);
    expect(wasOpened(r.opened, it2('a', 4))).toBe(false);
  });

  it('answers with the same opened rows and ticks when nothing moved', () => {
    const state = { opened: new Map([['a', 3], ['b', 1]]), picked: new Map([['a', 3]]) };
    const r = reconcileReview(state, [it2('a', 3), it2('b', 1), it2('c', 9)]);
    expect(r.opened).toBe(state.opened);
    expect(r.picked).toBe(state.picked);
    expect(r.changed).toEqual([]);
  });

  it('unticks an item a refetch brought at a newer version, and names it as changed', () => {
    const picked = new Map([['a', 3], ['b', 1]]);
    const r = reconcilePicked(picked, [it2('a', 4), it2('b', 1)]);
    expect(r.changed).toEqual(['a']);
    expect([...r.picked]).toEqual([['b', 1]]);
  });

  it('drops an item that left the queue without calling it changed', () => {
    const r = reconcilePicked(new Map([['a', 3], ['b', 1]]), [it2('b', 1)]);
    expect(r.changed).toEqual([]);
    expect([...r.picked]).toEqual([['b', 1]]);
  });

  it('answers with the same selection when nothing moved', () => {
    const picked = new Map([['a', 3]]);
    expect(reconcilePicked(picked, [it2('a', 3), it2('c', 9)]).picked).toBe(picked);
  });
});

describe('a post refused as changed', () => {
  it('waits for a version newer than the refused one, and only then can be opened as read', () => {
    const refused = withRefused(new Map(), [it2('a', 3), it2('b', 1)], ['a']);
    expect([...refused]).toEqual([['a', 3]]);
    // The page still holds version 3: the old text.
    expect(awaitsNewer(refused, it2('a', 3))).toBe(true);
    expect(awaitsNewer(refused, it2('b', 1))).toBe(false);
    expect(reconcileRefused(refused, [it2('a', 3), it2('b', 1)])).toBe(refused);
    // The queue was loaded again and brought version 4.
    expect(awaitsNewer(refused, it2('a', 4))).toBe(false);
    expect([...reconcileRefused(refused, [it2('a', 4), it2('b', 1)])]).toEqual([]);
  });

  it('is forgotten when it leaves the queue, and nothing is added when nothing was refused', () => {
    const refused = new Map([['a', 3]]);
    expect([...reconcileRefused(refused, [it2('b', 1)])]).toEqual([]);
    expect(withRefused(refused, [it2('b', 1)], [])).toBe(refused);
  });

  it('keeps the newest refused version of a post', () => {
    const refused = withRefused(new Map([['a', 5]]), [it2('a', 3)], ['a']);
    expect([...refused]).toEqual([['a', 5]]);
  });
});

describe('bulk approval in batches', () => {
  const ok = (batch: Array<{ id: string }>): BulkResult => ({ approved: batch.map((b) => b.id), changed: [], refused: [] });

  it('splits into runs the API takes', () => {
    expect(BULK_APPROVE_LIMIT).toBe(100);
    expect(toBatches(Array.from({ length: 250 }, (_, i) => i)).map((b) => b.length)).toEqual([100, 100, 50]);
    expect(toBatches([])).toEqual([]);
  });

  it('sends 250 items as three requests of at most 100, each at its ticked version, and answers once', async () => {
    const sel = Array.from({ length: 250 }, (_, i) => it2(`i${i}`, i + 1));
    const sent: Array<Array<{ id: string; version: number }>> = [];
    const r = await approveInBatches(sel, async (batch) => {
      sent.push(batch);
      // The API reports the 150th item as changed meanwhile.
      return { approved: batch.filter((b) => b.id !== 'i150').map((b) => b.id), changed: batch.some((b) => b.id === 'i150') ? ['i150'] : [], refused: [] };
    });
    expect(sent.map((b) => b.length)).toEqual([100, 100, 50]);
    expect(sent.flat()).toEqual(sel);
    expect(r.approved).toHaveLength(249);
    expect(r.changed).toEqual(['i150']);
  });

  it('keeps what earlier batches did when a later one fails, and reports the rest as not approved', async () => {
    const sel = Array.from({ length: 150 }, (_, i) => it2(`i${i}`, 1));
    let calls = 0;
    const r = await approveInBatches(sel, async (batch) => {
      calls++;
      if (calls === 2) throw new Error('Network down');
      return ok(batch);
    });
    expect(r.approved).toHaveLength(100);
    expect(r.refused).toHaveLength(50);
    expect(r.refused[0]).toEqual({ id: 'i100', reason: 'Network down' });
  });

  it('fails as a whole when the first request fails', async () => {
    await expect(approveInBatches([it2('a', 1)], async () => { throw new Error('Forbidden'); })).rejects.toThrow('Forbidden');
  });

  it('merges results in order', () => {
    expect(mergeBulkResults([
      { approved: ['a'], changed: ['b'], refused: [] },
      { approved: ['c'], changed: [], refused: [{ id: 'd', reason: 'It is draft, not in review' }] },
    ])).toEqual({ approved: ['a', 'c'], changed: ['b'], refused: [{ id: 'd', reason: 'It is draft, not in review' }] });
  });
});
