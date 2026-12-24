/**
 * A publication ordi is sending holds still (plan 2026-12-24-004, KD6). The
 * claim takes the item's row lock before it writes the delivery, and every
 * write to a publication asks here after it took that lock: whichever comes
 * second sees the other. Kept apart from deliveries.ts, which items.ts would
 * otherwise import in a circle.
 */
import { getDb, schema, and, inArray, or, eq, sql } from '@ordi/db';
import { err } from '../../lib/errors';

const { contentDeliveries } = schema;
type Tx = Parameters<Parameters<ReturnType<typeof getDb>['db']['transaction']>[0]>[0];

/**
 * Something of it is in the channel, or may be: being sent, of an unknown
 * outcome, or stopped after a part. One that waits or failed with nothing
 * sent is free to change; its approval then no longer stands and it is not sent.
 */
const HELD = or(
  inArray(contentDeliveries.status, ['sending', 'unknown']),
  and(inArray(contentDeliveries.status, ['waiting', 'failed']), sql`jsonb_array_length(${contentDeliveries.sent}) > 0`),
);

/** Refuses a write to publications ordi is sending. Call it inside the transaction, after their rows were written or locked. */
export async function assertNotSending(tx: Pick<Tx, 'select'>, itemIds: string[]): Promise<void> {
  if (!itemIds.length) return;
  const [held] = await tx.select({ status: contentDeliveries.status }).from(contentDeliveries)
    .where(and(inArray(contentDeliveries.itemId, itemIds), HELD)).limit(1);
  if (!held) return;
  throw err.domain(held.status === 'sending'
    ? 'ordi is publishing this right now: try again in a minute'
    : 'Part of this may already be in the channel: settle what happened to it on its card first', { delivery: held.status });
}

/** The same for a hand-made "it is published": only a request on its way stands against it. */
export async function assertNotOnItsWay(tx: Pick<Tx, 'select'>, itemId: string): Promise<void> {
  const [busy] = await tx.select({ id: contentDeliveries.id }).from(contentDeliveries)
    .where(and(eq(contentDeliveries.itemId, itemId), eq(contentDeliveries.status, 'sending'))).limit(1);
  if (busy) throw err.domain('ordi is publishing this right now: try again in a minute', { delivery: 'sending' });
}
