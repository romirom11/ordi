/**
 * The Inbox count includes the publications a person reviews and publishes
 * (GET /inbox/count: `review`, `toPublish`). The app reads those as lists
 * under ['content-items'], and many places refresh them: an approval in the
 * Inbox, a post marked published, an edit or a pause in the plan, the queue's
 * own poll when a time comes. So that none of them has to know about the
 * badge, the two follow each other here:
 *
 * - a content list that was already read comes back different: the count is
 *   read again;
 * - the count comes back with another number than before, and the Inbox's
 *   list for it does not show that number: the list is read again. Not every
 *   reader hears of a change in the stream (a guest of a project hears of
 *   none, and nobody of a pause), and the review list does not poll.
 *
 * Neither can keep the other going: a list that comes back the same asks
 * for nothing, and neither does a count with the numbers it had.
 */
import type { Query, QueryClient, QueryKey } from '@tanstack/react-query';
import type { InboxCount } from './inbox';
import { invalidateChanged } from './invalidate';
import type { ContentItem, PublishQueue } from './queries';

/** Several changes come within moments of each other, a bulk approval's one by one: one read of the count for all of them. */
const SETTLE_MS = 200;

const waiting = new WeakMap<QueryClient, ReturnType<typeof setTimeout>>();

/** Reads the count again once things have been quiet for a moment. For a change the server announced, or one a list showed. */
export function readInboxCountSoon(qc: QueryClient): void {
  clearTimeout(waiting.get(qc));
  waiting.set(qc, setTimeout(() => { waiting.delete(qc); invalidateChanged(qc, ['inbox', 'count']); }, SETTLE_MS));
}

/** The Inbox's two lists from the content plan, and how many publications each shows (pages/Inbox.tsx). */
const LISTS: ReadonlyArray<{ field: 'review' | 'toPublish'; key: QueryKey; shows: (data: unknown) => number }> = [
  { field: 'review', key: ['content-items', 'review'], shows: (data) => (data as ContentItem[]).length },
  {
    field: 'toPublish', key: ['content-items', 'publish-queue'],
    shows: (data) => { const queue = data as PublishQueue; return queue.due.filter((i) => queue.yours.includes(i.id)).length; },
  },
];

/** Starts following; the function returned stops. */
export function inboxCountFollowsContent(qc: QueryClient): () => void {
  const lists = new WeakMap<Query, unknown>();
  const counts = new WeakMap<Query, InboxCount>();
  const cache = qc.getQueryCache();
  const unsubscribe = cache.subscribe((event) => {
    // What the server answered, not what a screen wrote into the cache meanwhile.
    if (event.type !== 'updated' || event.action.type !== 'success' || event.action.manual) return;
    const { query } = event;
    if (query.queryKey[0] === 'content-items') {
      const before = lists.get(query);
      const now: unknown = query.state.data;
      lists.set(query, now);
      // A first read is no change, and an answer equal to the last keeps its object (structural sharing).
      if (before !== undefined && before !== now) readInboxCountSoon(qc);
    } else if (query.queryKey[0] === 'inbox' && query.queryKey[1] === 'count') {
      const before = counts.get(query);
      const now = query.state.data as InboxCount;
      counts.set(query, now);
      if (!before) return;
      for (const { field, key, shows } of LISTS) {
        if (now[field] === undefined || now[field] === before[field]) continue;
        const shown: unknown = cache.find({ queryKey: key, exact: true })?.state.data;
        // Read already and showing as many: it was the list that told the count.
        if (shown !== undefined && shows(shown) !== now[field]) invalidateChanged(qc, key);
      }
    }
  });
  return () => {
    clearTimeout(waiting.get(qc));
    waiting.delete(qc);
    unsubscribe();
  };
}
