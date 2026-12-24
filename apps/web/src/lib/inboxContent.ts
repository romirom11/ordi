/**
 * The Inbox count includes the publications a person reviews and publishes
 * (GET /inbox/count: `review`, `toPublish`). The app reads those as lists
 * under ['content-items'], and many places refresh them: an approval in the
 * Inbox, a post marked published, an edit or a pause in the plan, the queue's
 * own poll when a time comes. So that none of them has to know about the
 * badge, the count follows the lists: when one that was already read comes
 * back different, the count is read again.
 */
import type { Query, QueryClient } from '@tanstack/react-query';
import { invalidateChanged } from './invalidate';

/** Several lists come back within moments of each other: one read of the count for all of them. */
const SETTLE_MS = 200;

/** Starts following; the function returned stops. */
export function inboxCountFollowsContent(qc: QueryClient): () => void {
  const shown = new WeakMap<Query, unknown>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const unsubscribe = qc.getQueryCache().subscribe((event) => {
    // What the server answered, not what a screen wrote into the cache meanwhile.
    if (event.type !== 'updated' || event.action.type !== 'success' || event.action.manual) return;
    if (event.query.queryKey[0] !== 'content-items') return;
    const before = shown.get(event.query);
    const now: unknown = event.query.state.data;
    shown.set(event.query, now);
    // A first read is no change, and an answer equal to the last keeps its object (structural sharing).
    if (before === undefined || before === now) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; invalidateChanged(qc, ['inbox', 'count']); }, SETTLE_MS);
  });
  return () => {
    if (timer) clearTimeout(timer);
    unsubscribe();
  };
}
