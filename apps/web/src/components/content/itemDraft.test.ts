import { describe, it, expect } from 'vitest';
import type { ContentItem } from '../../lib/queries';
import { followItem, isItemLost, isItemReceipt, itemChanges, itemDirty, startItemDraft, withdrawsApproval } from './itemDraft';

function item(version: number, extra: Partial<ContentItem> = {}): ContentItem {
  return {
    id: 'i1', brand: { id: 'b1', name: 'Ordi', color: '#1f6feb', projectId: 'p1' },
    account: { id: 'a1', handle: '@ordi', archived: false, network: { id: 'n1', kind: 'x', name: 'X', charLimit: 280 } },
    type: 'thread', status: 'draft', pausedFrom: null, returned: false,
    publishAt: '2026-12-01T07:30:00.000Z', timezone: 'Europe/Kyiv', topic: 'Launch', mediaNote: null, blocker: null,
    sources: [], targetUrl: null, publishedUrl: null, publishedAt: null, assignee: null, rubric: null,
    ideaId: null, siblingOf: null, externalKey: null, parts: [{ body: 'One' }, { body: 'Two' }],
    createdBy: 'u1', createdAt: '2026-11-30T10:00:00.000Z', updatedAt: '2026-11-30T10:00:00.000Z', version,
    access: { edit: true, review: false, delete: true, admin: false, comment: true },
    ...extra,
  };
}

describe('the publication draft', () => {
  it('starts clean and sends only what changed', () => {
    const s = startItemDraft(item(1));
    expect(itemDirty(s)).toBe(false);
    const d = { ...s.draft, topic: 'Launch day', blocker: '  ', parts: [{ body: 'One' }, { body: 'Two!' }, { body: '' }] };
    expect(itemChanges(s.base, d)).toEqual({ topic: 'Launch day', parts: [{ body: 'One' }, { body: 'Two!' }] });
  });

  it('sends cleared fields as null and ignores the same instant written another way', () => {
    const s = startItemDraft(item(1, { blocker: 'Waiting for numbers', assignee: { id: 'u2', name: 'Ann', actorType: 'user' } }));
    const d = { ...s.draft, blocker: '', assigneeId: '', publishAt: '2026-12-01T09:30:00+02:00' };
    expect(itemChanges(s.base, d)).toEqual({ blocker: null, assigneeId: null });
  });

  it('shows one empty part for a publication without text, which is not a change', () => {
    const s = startItemDraft(item(1, { parts: [] }));
    expect(s.draft.parts).toEqual([{ body: '' }]);
    expect(itemDirty(s)).toBe(false);
  });

  it('follows the server while clean and keeps the typing when dirty', () => {
    const s = startItemDraft(item(1));
    expect(followItem(s, item(2, { topic: 'New' })).draft.topic).toBe('New');
    const dirty = { ...s, draft: { ...s.draft, topic: 'Mine' } };
    const after = followItem(dirty, item(2, { topic: 'Theirs' }));
    expect(after.draft.topic).toBe('Mine');
    expect(after.base.version).toBe(1);
  });

  it('knows which changes withdraw an approval', () => {
    const approved = item(3, { status: 'approved' });
    expect(withdrawsApproval(approved, { topic: 'x' })).toBe(false);
    expect(withdrawsApproval(approved, { publishAt: null })).toBe(true);
    expect(withdrawsApproval(item(3, { status: 'paused', pausedFrom: 'approved' }), { parts: [] })).toBe(true);
    expect(withdrawsApproval(item(3), { parts: [] })).toBe(false);
  });
});

describe('when the reader loses the publication', () => {
  it('tells a receipt from a card', () => {
    expect(isItemReceipt({ ok: true, id: 'i1', status: 'draft' })).toBe(true);
    expect(isItemReceipt(item(2))).toBe(false);
  });

  it('treats a 404 or a 403 as lost, and nothing else', () => {
    expect(isItemLost({ status: 404 })).toBe(true);
    expect(isItemLost({ status: 403 })).toBe(true);
    expect(isItemLost({ status: 409 })).toBe(false);
    expect(isItemLost({ status: 500 })).toBe(false);
    expect(isItemLost(null)).toBe(false);
    expect(isItemLost(undefined)).toBe(false);
  });
});
