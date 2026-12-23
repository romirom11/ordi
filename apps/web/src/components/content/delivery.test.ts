import { describe, expect, it } from 'vitest';
import type { ContentDelivery } from '../../lib/queries';
import { deliveryPoll, publishedByHand } from './delivery';

const of = (state: ContentDelivery['state'], sent = 0) => ({ delivery: { state, sent } as ContentDelivery });

describe('who publishes it', () => {
  it('offers the text to post by hand only when ordi neither sends it nor may have sent it', () => {
    expect(publishedByHand({ delivery: null })).toBe(true);
    expect(publishedByHand({})).toBe(true);
    expect(publishedByHand(of('manual'))).toBe(true);
    expect(publishedByHand(of('failed'))).toBe(true);
    expect(publishedByHand(of('failed', 1))).toBe(false);
    for (const s of ['scheduled', 'sending', 'waiting', 'unknown'] as const) expect(publishedByHand(of(s)), s).toBe(false);
  });

  it('follows a sending closely, a waiting one less, and nothing else', () => {
    expect(deliveryPoll([of('manual'), of('sending'), of('waiting')])).toBe(2_000);
    expect(deliveryPoll([of('scheduled')], 60_000)).toBe(20_000);
    expect(deliveryPoll([of('failed'), {}])).toBe(false);
    expect(deliveryPoll([], 60_000)).toBe(60_000);
  });
});
