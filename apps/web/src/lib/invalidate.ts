import type { Query, QueryClient, QueryKey } from '@tanstack/react-query';

/** First reads that already have a second one waiting behind them. */
const readAgain = new WeakSet<Query>();

/**
 * Marks what `queryKey` matches as out of date and reads it again, for a
 * change the server announced. TanStack Query ignores an invalidation while a
 * query is being read for the first time, and that read may have been taken
 * just before the change: the screen would then keep the old state until
 * something else refreshed it. So such a query is read once more when its
 * first read lands. Without `queryKey`, everything.
 */
export function invalidateChanged(qc: QueryClient, queryKey?: QueryKey): void {
  const firstReads = qc.getQueryCache().findAll({
    queryKey,
    predicate: (q) => q.state.data === undefined && q.state.fetchStatus !== 'idle' && !readAgain.has(q),
  });
  for (const query of firstReads) {
    const landed = query.promise;
    if (!landed) continue;
    readAgain.add(query);
    void landed.then(
      () => { readAgain.delete(query); void qc.invalidateQueries({ queryKey: query.queryKey, exact: true }); },
      () => { readAgain.delete(query); },
    );
  }
  void qc.invalidateQueries({ queryKey });
}
