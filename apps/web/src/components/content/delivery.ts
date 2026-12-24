/**
 * Who publishes an approved publication: ordi, or a person by hand (plan
 * 2026-12-24-004, U5). Kept apart from DeliveryStatus.tsx for its unit test.
 */
import type { ContentItem } from '../../lib/queries';

type WithDelivery = Pick<ContentItem, 'delivery'>;

/**
 * Whether the reader is offered the text to post and the field for the link.
 * Not while ordi sends it, will by itself, or may have: posting it by hand
 * then puts it out twice.
 */
export function publishedByHand({ delivery: d }: WithDelivery): boolean {
  return !d || d.state === 'manual' || (d.state === 'failed' && d.sent === 0);
}

/** How soon to read a publication again to follow its sending; false when nothing is under way. */
export function deliveryPoll(items: ReadonlyArray<WithDelivery>, idle: number | false = false): number | false {
  const states = new Set(items.map((i) => i.delivery?.state));
  if (states.has('sending')) return 2_000;
  if (states.has('waiting') || states.has('scheduled')) return 20_000;
  return idle;
}
