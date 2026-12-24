/**
 * The Inbox review queue's selection and bulk approval, kept apart from the
 * component so the rules are tested on their own (plan 2026-11-30-001, R13).
 *
 * The queue shows a post as one row, so a post can be ticked only after its
 * row was opened, at the version it was opened at. A tick holds that version,
 * and that is the version sent: a post refreshed to a newer version loses its
 * tick and counts as unopened again, marked as changed, so nothing is approved
 * at a version nobody read. A post the API refused as changed stays closed
 * until its newer version has arrived: the text held meanwhile is the old one.
 * The API takes at most 100 items a request, so a larger selection goes out in
 * batches whose answers are put together as one.
 */

/** The ticked items: id → the version shown when the box was ticked. */
export type Picked = ReadonlyMap<string, number>;

/** The posts whose row was opened: id → the version whose text was shown. */
export type Opened = ReadonlyMap<string, number>;

/** Whether the reviewer opened this post at the version now shown: only then may it be ticked or approved. */
export const wasOpened = (opened: Opened, item: { id: string; version: number }): boolean => opened.get(item.id) === item.version;

export interface BulkResult { approved: string[]; changed: string[]; refused: Array<{ id: string; reason: string }> }

/**
 * Posts the API refused to approve because they had changed: id → the version
 * that was refused. The page still holds that old text until the queue is
 * loaded again, so until a newer version arrives such a post cannot be opened
 * as read, and its "changed" mark stays.
 */
export type Refused = ReadonlyMap<string, number>;

/** Whether the text the page holds for this post is the one the API refused as out of date. */
export const awaitsNewer = (refused: Refused, item: { id: string; version: number }): boolean => {
  const version = refused.get(item.id);
  return version !== undefined && item.version <= version;
};

/** Remember the versions the API refused as changed. */
export function withRefused(refused: Refused, sent: ReadonlyArray<{ id: string; version: number }>, changed: readonly string[]): Refused {
  if (!changed.length) return refused;
  const next = new Map(refused);
  for (const s of sent) if (changed.includes(s.id)) next.set(s.id, Math.max(s.version, next.get(s.id) ?? s.version));
  return next;
}

/**
 * The refused versions against the items as they are now: one whose newer
 * version has arrived, or that left the queue, is forgotten. Returns the same
 * map when nothing moved.
 */
export function reconcileRefused(refused: Refused, items: ReadonlyArray<{ id: string; version: number }>): Refused {
  const current = new Map(items.map((i) => [i.id, i.version]));
  const next = new Map<string, number>();
  for (const [id, version] of refused) {
    const now = current.get(id);
    if (now !== undefined && now <= version) next.set(id, version);
  }
  return next.size === refused.size ? refused : next;
}

/** The most items the bulk-approve route takes in one request. */
export const BULK_APPROVE_LIMIT = 100;

/**
 * Ticks (or opened rows: the shape is the same) against the items as they are
 * now. An item that left the queue is dropped; one whose version moved on is
 * dropped and named in `changed`. Returns the same map when nothing moved, so
 * a caller can skip the state update.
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

/**
 * What was opened and what was ticked, against the items as they are now. A
 * post whose version moved on is neither any more and is named in `changed`,
 * ticked or not: what the reviewer read is not what is there. Returns the
 * same maps when nothing moved.
 */
export function reconcileReview(
  state: { opened: Opened; picked: Picked },
  items: ReadonlyArray<{ id: string; version: number }>,
): { opened: Opened; picked: Picked; changed: string[] } {
  const opened = reconcilePicked(state.opened, items);
  const picked = reconcilePicked(state.picked, items);
  return { opened: opened.picked, picked: picked.picked, changed: [...new Set([...opened.changed, ...picked.changed])] };
}

/**
 * Tick or untick items, each at the version it is shown at. A post that was
 * not opened at that version is left unticked.
 */
export function togglePicked(picked: Picked, items: ReadonlyArray<{ id: string; version: number }>, on: boolean, opened: Opened): Picked {
  const next = new Map(picked);
  for (const it of items) {
    if (!on) next.delete(it.id);
    else if (wasOpened(opened, it)) next.set(it.id, it.version);
  }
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
