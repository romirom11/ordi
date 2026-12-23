import { describe, expect, it } from 'vitest';
import { publishTarget } from './publishTarget';

const snap = (over: Partial<Parameters<typeof publishTarget>[0]> = {}) => ({ parts: [{ body: 'Hello & bye' }], targetUrl: null, assets: [], ...over });

describe('where a person publishes by hand', () => {
  it('opens the post it answers first', () => {
    expect(publishTarget(snap({ targetUrl: 'https://x.com/a/status/1' }), 'x', 'https://x.com/me')).toEqual({ url: 'https://x.com/a/status/1', kind: 'target' });
  });

  it('fills the composer with a single part, and with neither a thread nor media', () => {
    expect(publishTarget(snap(), 'x', 'https://x.com/me')).toEqual({ url: 'https://x.com/intent/post?text=Hello%20%26%20bye', kind: 'composer' });
    expect(publishTarget(snap({ parts: [{ body: 'a' }, { body: 'b' }] }), 'x', 'https://x.com/me')).toEqual({ url: 'https://x.com/me', kind: 'network' });
    expect(publishTarget(snap({ assets: ['v1'] }), 'threads', null)).toEqual({ url: 'https://www.threads.net/', kind: 'network' });
  });

  it('goes to the account, else the network, and nowhere for a network ordi does not know', () => {
    expect(publishTarget(snap(), 'telegram', 'https://t.me/solovei')).toEqual({ url: 'https://t.me/solovei', kind: 'network' });
    expect(publishTarget(snap(), 'linkedin', null)).toEqual({ url: 'https://www.linkedin.com/feed/', kind: 'network' });
    expect(publishTarget(snap(), 'other', null)).toBeNull();
    expect(publishTarget(snap(), 'other', 'javascript:alert(1)')).toBeNull();
  });
});
