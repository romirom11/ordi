import { describe, it, expect } from 'vitest';
import { EVENT_TYPES } from '@ordi/shared';
import { HANDLED_EVENTS } from './sseEvents';

describe('the live-stream allowlist', () => {
  it('follows every content event the API emits, so the plan, the card and the review queue refresh', () => {
    const content = EVENT_TYPES.filter((t) => t.startsWith('content.'));
    expect(content.length).toBeGreaterThan(0);
    for (const t of content) expect(HANDLED_EVENTS.has(t)).toBe(true);
  });
});
