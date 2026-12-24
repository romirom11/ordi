import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inboxCountFollowsContent } from './inboxContent';

/** A mounted query whose reads the test answers one by one. */
function mounted<T>(qc: QueryClient, queryKey: unknown[]) {
  const reads: Array<(v: T) => void> = [];
  const observer = new QueryObserver<T>(qc, { queryKey, retry: false, queryFn: () => new Promise<T>((resolve) => { reads.push(resolve); }) });
  const unsubscribe = observer.subscribe(() => {});
  return { reads, unsubscribe };
}

describe('the Inbox count follows the content lists', () => {
  let qc: QueryClient;
  let stop: () => void;
  const settle = () => vi.advanceTimersByTimeAsync(250);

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
    const count = mounted<{ total: number }>(qc, ['inbox', 'count']);
    const review = mounted<Array<{ id: string }>>(qc, ['content-items', 'review']);
    count.reads[0]!({ total: 2 });
    review.reads[0]!([{ id: 'a' }, { id: 'b' }]);
    await settle();
    // The first read of a list is not a change.
    expect(count.reads).toHaveLength(1);

    // One was approved: the list is refreshed and comes back shorter.
    void qc.invalidateQueries({ queryKey: ['content-items'] });
    review.reads[1]!([{ id: 'b' }]);
    await settle();
    expect(count.reads).toHaveLength(2);
    count.reads[1]!({ total: 1 });

    // Refreshed again with nothing new.
    void qc.invalidateQueries({ queryKey: ['content-items'] });
    review.reads[2]!([{ id: 'b' }]);
    await settle();
    expect(count.reads).toHaveLength(2);
    count.unsubscribe();
    review.unsubscribe();
  });

  it('reads it once for several lists that change together, and leaves other lists alone', async () => {
    const count = mounted<{ total: number }>(qc, ['inbox', 'count']);
    const review = mounted<string[]>(qc, ['content-items', 'review']);
    const queue = mounted<{ yours: string[] }>(qc, ['content-items', 'publish-queue']);
    const tasks = mounted<string[]>(qc, ['tasks']);
    count.reads[0]!({ total: 3 });
    review.reads[0]!(['a']);
    queue.reads[0]!({ yours: ['b'] });
    tasks.reads[0]!(['t1']);
    await settle();

    void qc.invalidateQueries({ queryKey: ['content-items'] });
    void qc.invalidateQueries({ queryKey: ['tasks'] });
    review.reads[1]!([]);
    queue.reads[1]!({ yours: [] });
    await settle();
    expect(count.reads).toHaveLength(2);
    count.reads[1]!({ total: 1 });

    tasks.reads[1]!(['t1', 't2']);
    await settle();
    expect(count.reads).toHaveLength(2);
    for (const q of [count, review, queue, tasks]) q.unsubscribe();
  });

  it('stops when told to', async () => {
    const count = mounted<{ total: number }>(qc, ['inbox', 'count']);
    const review = mounted<string[]>(qc, ['content-items', 'review']);
    count.reads[0]!({ total: 1 });
    review.reads[0]!(['a']);
    await settle();
    stop();
    void qc.invalidateQueries({ queryKey: ['content-items'] });
    review.reads[1]!([]);
    await settle();
    expect(count.reads).toHaveLength(1);
    count.unsubscribe();
    review.unsubscribe();
  });
});
