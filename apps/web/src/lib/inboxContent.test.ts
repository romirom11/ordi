import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inboxCountFollowsContent, readInboxCountSoon } from './inboxContent';

/** A mounted query whose reads the test answers one by one. */
function mounted<T>(qc: QueryClient, queryKey: unknown[]) {
  const reads: Array<(v: T) => void> = [];
  const observer = new QueryObserver<T>(qc, { queryKey, retry: false, queryFn: () => new Promise<T>((resolve) => { reads.push(resolve); }) });
  const unsubscribe = observer.subscribe(() => {});
  return { reads, unsubscribe };
}

type Count = { review?: number; toPublish?: number; total: number };
type Queue = { due: Array<{ id: string }>; yours: string[] };

describe('the Inbox count and the content lists follow each other', () => {
  let qc: QueryClient;
  let stop: () => void;
  const settle = () => vi.advanceTimersByTimeAsync(250);
  const count = () => mounted<Count>(qc, ['inbox', 'count']);
  const reviewList = () => mounted<Array<{ id: string }>>(qc, ['content-items', 'review']);
  /** What the minute's poll, or a live event, does. */
  const askCount = () => { void qc.invalidateQueries({ queryKey: ['inbox', 'count'] }); };
  const refreshLists = () => { void qc.invalidateQueries({ queryKey: ['content-items'] }); };

  beforeEach(() => {
    vi.useFakeTimers();
    qc = new QueryClient();
    stop = inboxCountFollowsContent(qc);
  });
  afterEach(() => {
    stop();
    qc.clear();
    vi.useRealTimers();
  });

  it('reads the count again when a list comes back different, and not when it comes back the same', async () => {
    const c = count();
    const review = reviewList();
    c.reads[0]!({ review: 2, total: 2 });
    review.reads[0]!([{ id: 'a' }, { id: 'b' }]);
    await settle();
    // The first read of a list is not a change.
    expect(c.reads).toHaveLength(1);

    // One was approved here: the list is refreshed and comes back shorter.
    refreshLists();
    review.reads[1]!([{ id: 'b' }]);
    await settle();
    expect(c.reads).toHaveLength(2);
    // The count says what the list shows already: the list is not read a third time.
    c.reads[1]!({ review: 1, total: 1 });
    await settle();
    expect(review.reads).toHaveLength(2);

    // Refreshed again with nothing new.
    refreshLists();
    review.reads[2]!([{ id: 'b' }]);
    await settle();
    expect(c.reads).toHaveLength(2);
    c.unsubscribe();
    review.unsubscribe();
  });

  it('reads it once for several lists that change together, and leaves other lists alone', async () => {
    const c = count();
    const review = mounted<string[]>(qc, ['content-items', 'review']);
    const plan = mounted<string[]>(qc, ['content-items', { brandId: 'b1' }]);
    const tasks = mounted<string[]>(qc, ['tasks']);
    c.reads[0]!({ review: 1, total: 3 });
    review.reads[0]!(['a']);
    plan.reads[0]!(['a', 'x']);
    tasks.reads[0]!(['t1']);
    await settle();

    refreshLists();
    void qc.invalidateQueries({ queryKey: ['tasks'] });
    review.reads[1]!([]);
    plan.reads[1]!(['x']);
    await settle();
    expect(c.reads).toHaveLength(2);
    c.reads[1]!({ review: 0, total: 2 });

    tasks.reads[1]!(['t1', 't2']);
    await settle();
    expect(c.reads).toHaveLength(2);
    for (const q of [c, review, plan, tasks]) q.unsubscribe();
  });

  it('reads it once for a burst of live events', async () => {
    const c = count();
    c.reads[0]!({ review: 5, total: 5 });
    await settle();
    // A bulk approval tells of its publications one by one.
    for (let n = 0; n < 5; n++) {
      readInboxCountSoon(qc);
      await vi.advanceTimersByTimeAsync(50);
    }
    expect(c.reads).toHaveLength(1);
    await settle();
    expect(c.reads).toHaveLength(2);
    c.unsubscribe();
  });

  it('reads the review list again when the count tells of a change the list has not shown, and stops there', async () => {
    const c = count();
    const review = reviewList();
    c.reads[0]!({ review: 2, total: 2 });
    review.reads[0]!([{ id: 'a' }, { id: 'b' }]);
    await settle();

    // Somebody else approved one; no live event reached this reader, only the minute's poll.
    askCount();
    c.reads[1]!({ review: 1, total: 1 });
    await settle();
    expect(review.reads).toHaveLength(2);
    // The list comes back different, so the count is asked once more; it says the same, and that is the end.
    review.reads[1]!([{ id: 'b' }]);
    await settle();
    expect(c.reads).toHaveLength(3);
    c.reads[2]!({ review: 1, total: 1 });
    await settle();
    await settle();
    expect(review.reads).toHaveLength(2);
    expect(c.reads).toHaveLength(3);
    c.unsubscribe();
    review.unsubscribe();
  });

  it('does not go round when the list comes back the same as it was', async () => {
    const c = count();
    const review = reviewList();
    c.reads[0]!({ review: 2, total: 2 });
    review.reads[0]!([{ id: 'a' }, { id: 'b' }]);
    await settle();

    // The count and the list disagree and go on doing so (the list is capped, say).
    askCount();
    c.reads[1]!({ review: 3, total: 3 });
    await settle();
    expect(review.reads).toHaveLength(2);
    review.reads[1]!([{ id: 'a' }, { id: 'b' }]);
    await settle();
    await settle();
    // The same list asked for nothing: the count was not read again, nor the list.
    expect(c.reads).toHaveLength(2);
    expect(review.reads).toHaveLength(2);

    // The next poll brings the same number: the list is left alone.
    askCount();
    c.reads[2]!({ review: 3, total: 3 });
    await settle();
    await settle();
    expect(review.reads).toHaveLength(2);
    expect(c.reads).toHaveLength(3);
    c.unsubscribe();
    review.unsubscribe();
  });

  it('reads the publish queue again for a change in what is to publish, and only that list', async () => {
    const c = count();
    const review = reviewList();
    const queue = mounted<Queue>(qc, ['content-items', 'publish-queue']);
    c.reads[0]!({ review: 1, toPublish: 1, total: 2 });
    review.reads[0]!([{ id: 'a' }]);
    // Two are due, one of them this reader's.
    queue.reads[0]!({ due: [{ id: 'p' }, { id: 'q' }], yours: ['p'] });
    await settle();

    askCount();
    c.reads[1]!({ review: 1, toPublish: 2, total: 3 });
    await settle();
    expect(queue.reads).toHaveLength(2);
    expect(review.reads).toHaveLength(1);
    for (const q of [c, review, queue]) q.unsubscribe();
  });

  it('asks for no list on the first count, or from an API that does not count publications', async () => {
    const c = count();
    const review = reviewList();
    review.reads[0]!([{ id: 'a' }]);
    c.reads[0]!({ total: 4 });
    await settle();
    askCount();
    c.reads[1]!({ total: 5 });
    await settle();
    expect(review.reads).toHaveLength(1);
    c.unsubscribe();
    review.unsubscribe();
  });

  it('stops when told to', async () => {
    const c = count();
    const review = reviewList();
    c.reads[0]!({ review: 1, total: 1 });
    review.reads[0]!([{ id: 'a' }]);
    await settle();
    stop();
    refreshLists();
    review.reads[1]!([]);
    await settle();
    expect(c.reads).toHaveLength(1);
    c.unsubscribe();
    review.unsubscribe();
  });
});
