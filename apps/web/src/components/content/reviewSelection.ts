/**
 * The Inbox review queue's selection and bulk approval, kept apart from the
 * component so the rules are tested on their own (plan 2026-11-30-001, R13).
 *
 * A tick holds the version the reviewer saw when they ticked it, and that is
 * the version sent: an item refreshed to a newer version is unticked and
 * marked as changed, so nothing is approved at a version nobody read. The
 * API takes at most 100 items a request, so a larger selection goes out in
 * batches whose answers are put together as one.
 */

/** The ticked items: id → the version shown when the box was ticked. */
export type Picked = ReadonlyMap<string, number>;

export interface BulkResult { approved: string[]; changed: string[]; refused: Array<{ id: string; reason: string }> }

/** The most items the bulk-approve route takes in one request. */
export const BULK_APPROVE_LIMIT = 100;

/**
 * The selection against the items as they are now. An item that left the
 * queue is dropped; one whose version moved on is dropped and named in
 * `changed`. Returns the same map when nothing moved, so a caller can skip
 * the state update.
 */
export function reconcilePicked(picked: Picked, items: ReadonlyArray<{ id: string; version: number }>): { picked: Picked; changed: string[] } {
  const current = new Map(items.map((i) => [i.id, i.version]));
  const changed: string[] = [];
  let dropped = false;
  for (const [id, version] of picked) {
    const now = current.get(id);
    if (now === undefined) dropped = true;
    else if (now !== version) changed.push(id);
  }
  if (!dropped && !changed.length) return { picked, changed };
  const next = new Map<string, number>();
  for (const [id, version] of picked) if (current.get(id) === version) next.set(id, version);
  return { picked: next, changed };
}

/** Tick or untick items, each at the version it is shown at. */
export function togglePicked(picked: Picked, items: ReadonlyArray<{ id: string; version: number }>, on: boolean): Picked {
  const next = new Map(picked);
  for (const it of items) { if (on) next.set(it.id, it.version); else next.delete(it.id); }
  return next;
}

/** `xs` in runs of at most `size`. */
export function toBatches<T>(xs: readonly T[], size = BULK_APPROVE_LIMIT): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += size) out.push(xs.slice(i, i + size));
  return out;
}

export function mergeBulkResults(results: readonly BulkResult[]): BulkResult {
  return {
    approved: results.flatMap((r) => r.approved),
    changed: results.flatMap((r) => r.changed),
    refused: results.flatMap((r) => r.refused),
  };
}

/**
 * Send the selection in batches, one after another, and answer with one
 * result. A batch that fails does not lose the ones before it: its items and
 * the ones not yet sent are reported refused with the error's message.
 */
export async function approveInBatches(
  sel: ReadonlyArray<{ id: string; version: number }>,
  send: (batch: Array<{ id: string; version: number }>) => Promise<BulkResult>,
  size = BULK_APPROVE_LIMIT,
): Promise<BulkResult> {
  const batches = toBatches(sel.map((i) => ({ id: i.id, version: i.version })), size);
  const results: BulkResult[] = [];
  for (let b = 0; b < batches.length; b++) {
    try {
      results.push(await send(batches[b]!));
    } catch (e) {
      // Nothing sent yet: the error is the whole answer, as for a single request.
      if (!results.length) throw e;
      const reason = e instanceof Error ? e.message : String(e);
      results.push({ approved: [], changed: [], refused: batches.slice(b).flat().map((i) => ({ id: i.id, reason })) });
      break;
    }
  }
  return mergeBulkResults(results);
}
