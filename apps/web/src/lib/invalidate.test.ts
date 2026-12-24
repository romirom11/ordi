import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { invalidateChanged } from './invalidate';

const KEY = ['assistant', 'conversation', 'c1'];
const settle = () => new Promise((r) => setTimeout(r, 5));

/** A mounted query whose reads the test answers one by one. */
function mounted(qc: QueryClient, queryKey = KEY) {
  const reads: Array<{ resolve: (v: string) => void; reject: (e: Error) => void }> = [];
  const observer = new QueryObserver<string>(qc, {
    queryKey, retry: false, queryFn: () => new Promise<string>((resolve, reject) => { reads.push({ resolve, reject }); }),
  });
  const unsubscribe = observer.subscribe(() => {});
  return { reads, observer, unsubscribe };
}

describe('invalidateChanged', () => {
  it('reads again after a first read the change overtook', async () => {
    const qc = new QueryClient();
    const { reads, observer, unsubscribe } = mounted(qc);
    expect(reads).toHaveLength(1);
    // Two events while it is on its way: one more read, not two.
    invalidateChanged(qc, ['assistant']);
    invalidateChanged(qc, ['assistant']);
    reads[0]!.resolve('no answer yet');
    await settle();
    expect(reads).toHaveLength(2);
    reads[1]!.resolve('the answer');
    await settle();
    expect(observer.getCurrentResult().data).toBe('the answer');
    expect(reads).toHaveLength(2);
    unsubscribe();
    qc.clear();
  });

  it('refreshes a loaded query at once, and leaves other keys alone', async () => {
    const qc = new QueryClient();
    const mine = mounted(qc);
    const other = mounted(qc, ['tasks']);
    mine.reads[0]!.resolve('old');
    await settle();
    invalidateChanged(qc, ['assistant']);
    expect(mine.reads).toHaveLength(2);
    other.reads[0]!.resolve('tasks');
    await settle();
    expect(other.reads).toHaveLength(1);
    mine.unsubscribe();
    other.unsubscribe();
    qc.clear();
  });

  it('leaves a first read that fails to its own error', async () => {
    const qc = new QueryClient();
    const { reads, observer, unsubscribe } = mounted(qc);
    invalidateChanged(qc);
    reads[0]!.reject(new Error('gone'));
    await settle();
    expect(reads).toHaveLength(1);
    expect(observer.getCurrentResult().status).toBe('error');
    unsubscribe();
    qc.clear();
  });
});
