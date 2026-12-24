/**
 * Where an Inbox row leads. A mention must open exactly where its bell row
 * does (lib/notifications.ts), and a task row the task itself.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  approvalLink, foldRows, inboxSectionOrder, loadFoldedSections, mentionLink, noticedCount, saveFoldedSections, taskLink, type InboxMention, type InboxSectionKey,
} from './inbox';

const mention = (payload: Partial<InboxMention['payload']>, type = 'comment.mentioned'): InboxMention => ({
  id: 'n1', type, at: 'x', readAt: null, ref: 'ORD-1', title: 'T', actorName: 'Olena',
  payload: { taskId: null, projectId: null, pageId: null, spaceId: null, ...payload },
});

describe('inbox links', () => {
  it('opens the task a question or a stopped run is on', () => {
    expect(taskLink({ id: 't1', projectId: 'p1', ref: 'ORD-1', title: 'T' })).toBe('/projects/p1/tasks/t1');
  });

  it('opens a mention where the bell does: the task, or the KB page', () => {
    expect(mentionLink(mention({ taskId: 't1', projectId: 'p1' }))).toBe('/projects/p1/tasks/t1');
    expect(mentionLink(mention({ pageId: 'pg1', spaceId: 'sp1' }, 'page.mentioned'))).toBe('/kb/sp1/pg1');
  });

  it('sends a leave approval to where it is decided', () => {
    expect(approvalLink('e1')).toBe('/people/e1');
    expect(approvalLink(null)).toBe('/people?tab=leave');
  });
});

describe('inbox sections', () => {
  const drawn = (...keys: InboxSectionKey[]) => new Set(keys);

  it('lists only the sections drawn, people and agents who wait first', () => {
    expect(inboxSectionOrder(drawn('noticed', 'reports', 'review', 'publish', 'waiting'), true))
      .toEqual(['waiting', 'review', 'publish', 'noticed', 'reports']);
  });

  it('puts what ordi noticed first when nobody waits', () => {
    expect(inboxSectionOrder(drawn('mentions', 'noticed', 'stopped'), false)).toEqual(['noticed', 'stopped', 'mentions']);
    expect(inboxSectionOrder(drawn('mentions'), false)).toEqual(['mentions']);
  });
});

describe('rows of a section', () => {
  it('shows five and keeps the rest behind "Show N more"', () => {
    expect(foldRows(12, false)).toEqual({ shown: 5, more: 7 });
    expect(foldRows(12, true)).toEqual({ shown: 12, more: 7 });
  });

  it('shows a short section whole', () => {
    expect(foldRows(0, false)).toEqual({ shown: 0, more: 0 });
    expect(foldRows(5, false)).toEqual({ shown: 5, more: 0 });
  });

  it('never hides a single row behind a button of the same height', () => {
    expect(foldRows(6, false)).toEqual({ shown: 6, more: 0 });
    expect(foldRows(7, false)).toEqual({ shown: 5, more: 2 });
  });
});

describe('the count beside "ordi noticed"', () => {
  it("is today's while there are any", () => {
    expect(noticedCount({ today: [1, 2, 3], moreTotal: 43 })).toBe(3);
  });

  it('is the older ones once today\'s are decided, never a zero on a section that is drawn', () => {
    expect(noticedCount({ today: [], moreTotal: 43 })).toBe(43);
    expect(noticedCount({ today: [], moreTotal: 0 })).toBeNull();
    expect(noticedCount(undefined)).toBeNull();
  });
});

describe('folded sections', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('are remembered on the device', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } });
    expect(loadFoldedSections()).toEqual({});
    saveFoldedSections({ review: true, noticed: false });
    expect(loadFoldedSections()).toEqual({ review: true, noticed: false });
  });

  it('are all open where nothing can be stored, or what is stored is not theirs', () => {
    expect(loadFoldedSections()).toEqual({});
    vi.stubGlobal('localStorage', { getItem: () => '["review"]', setItem: () => { throw new Error('private mode'); } });
    expect(loadFoldedSections()).toEqual({});
    expect(() => saveFoldedSections({ review: true })).not.toThrow();
  });
});
