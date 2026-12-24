import { describe, it, expect } from 'vitest';
import { EVENT_TYPES, INTERNAL_EVENT_TYPES } from '@ordi/shared';
import { HANDLED_EVENTS } from './sseEvents';

describe('the live-stream allowlist', () => {
  it('follows every content event the API emits, so the plan, the card and the review queue refresh', () => {
    // content.digest_due and content.publish_due are jobs for the notifications consumer: the API never
    // streams them (event-audience.ts), and the person hears through notification.created.
    const content = EVENT_TYPES.filter((t) => t.startsWith('content.') && !INTERNAL_EVENT_TYPES.includes(t));
    expect(content.length).toBeGreaterThan(0);
    for (const t of content) expect(HANDLED_EVENTS.has(t)).toBe(true);
  });

  it('follows every pull request event, so the task and the project settings show a review as it goes', () => {
    const pullRequests = EVENT_TYPES.filter((t) => t.startsWith('pull_request.'));
    expect(pullRequests).toContain('pull_request.reviewed');
    for (const t of pullRequests) expect(HANDLED_EVENTS.has(t), t).toBe(true);
  });
});
