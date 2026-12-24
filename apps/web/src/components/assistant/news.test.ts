import { describe, expect, it } from 'vitest';
import type { AssistantConversation } from '../../lib/queries';
import { NO_NEWS, assistantNews, byNeed, conversationState, newsElsewhere, withLiveState } from './news';

const conv = (id: string, over: Partial<AssistantConversation> = {}): AssistantConversation => ({
  id, title: '', preview: '', archived: false, lastMessageAt: '', createdAt: '', activeRun: null, unread: false, failed: false, pendingApprovals: 0, version: 1, ...over,
});

describe('what the launcher says', () => {
  it('is quiet when nothing waits', () => {
    expect(assistantNews([])).toEqual(NO_NEWS);
    expect(assistantNews([conv('a')])).toEqual(NO_NEWS);
  });

  it('puts an approval before a new answer, and an answer before work in progress', () => {
    const working = conv('w', { activeRun: { id: 'r', status: 'running' } });
    const answered = conv('n', { unread: true });
    const asking = conv('p', { pendingApprovals: 2, unread: true });
    expect(assistantNews([working])).toMatchObject({ state: 'working', count: 1 });
    expect(assistantNews([working, answered])).toMatchObject({ state: 'answer', count: 1, conversationId: 'n' });
    expect(assistantNews([working, answered, asking, conv('q', { pendingApprovals: 1 })])).toEqual({ state: 'approval', count: 3, conversationId: 'p' });
  });

  it('says that an answer failed apart from a new one, and only until it is seen', () => {
    const failed = conv('f', { failed: true, unread: true });
    expect(assistantNews([failed])).toEqual({ state: 'failed', count: 1, conversationId: 'f' });
    expect(assistantNews([failed, conv('n', { unread: true })])).toMatchObject({ state: 'answer', count: 1, conversationId: 'n' });
    expect(assistantNews([conv('f', { failed: true })])).toEqual(NO_NEWS);
  });

  it('sends nobody to a conversation that is only working: opening stays where they were', () => {
    expect(assistantNews([conv('w', { activeRun: { id: 'r', status: 'running' } })]).conversationId).toBeNull();
  });

  it('mentions what ordi noticed only when nothing of the assistant\'s own is going on', () => {
    expect(assistantNews([conv('a')], 2)).toEqual({ state: 'suggestion', count: 2, conversationId: null });
    expect(assistantNews([conv('w', { activeRun: { id: 'r', status: 'running' } })], 2)).toMatchObject({ state: 'working' });
    expect(assistantNews([conv('n', { unread: true })], 2)).toMatchObject({ state: 'answer', count: 1 });
  });
});

describe('where a conversation stands', () => {
  it('names the state that matters most', () => {
    const activeRun = { id: 'r', status: 'running' };
    expect(conversationState(conv('a'))).toBe('idle');
    expect(conversationState(conv('a', { activeRun }))).toBe('working');
    expect(conversationState(conv('a', { activeRun: { id: 'r', status: 'claimed' } }))).toBe('working');
    expect(conversationState(conv('a', { unread: true, activeRun }))).toBe('answer');
    expect(conversationState(conv('a', { unread: true, failed: true }))).toBe('failed');
    expect(conversationState(conv('a', { failed: true }))).toBe('failed');
    expect(conversationState(conv('a', { unread: true, failed: true, pendingApprovals: 1 }))).toBe('approval');
  });

  it('does not say a turn is at work before it has started', () => {
    expect(conversationState(conv('a', { activeRun: { id: 'r', status: 'queued' } }))).toBe('waiting');
    expect(conversationState(conv('a', { activeRun: { id: 'r', status: 'waiting_quota' } }))).toBe('waiting');
  });
});

describe('the list', () => {
  it('puts those that need the person first, then the most recent; working and seen failures keep their place in time', () => {
    const list = [
      conv('new', { lastMessageAt: '2026-12-24T10:00:00.000Z' }),
      conv('working', { lastMessageAt: '2026-12-24T09:00:00.000Z', activeRun: { id: 'r', status: 'running' } }),
      conv('seen-failure', { lastMessageAt: '2026-12-24T08:00:00.000Z', failed: true }),
      conv('answered', { lastMessageAt: '2026-12-22T10:00:00.000Z', unread: true }),
      conv('asking', { lastMessageAt: '2026-12-23T10:00:00.000Z', pendingApprovals: 1 }),
    ];
    expect(byNeed(list).map((c) => c.id)).toEqual(['asking', 'answered', 'new', 'working', 'seen-failure']);
  });
});

describe('what the header says of the other conversations', () => {
  it('leaves out the one on screen', () => {
    const shown = conv('shown', { unread: true });
    const other = conv('other', { activeRun: { id: 'r', status: 'running' } });
    expect(newsElsewhere([shown], 'shown')).toEqual(NO_NEWS);
    expect(newsElsewhere([shown, other], 'shown')).toMatchObject({ state: 'working' });
    // In a new conversation, or in the list, every one of them is another.
    expect(newsElsewhere([shown, other], null)).toMatchObject({ state: 'answer', conversationId: 'shown' });
  });
});

describe('what a search found', () => {
  it('shows where each stands now, and keeps what was found', () => {
    const match = { messageId: 'm', snippet: 'walrus' };
    const hit = { ...conv('a', { title: 'Then', activeRun: { id: 'r', status: 'running' } }), match };
    const gone = { ...conv('b'), match: null };
    expect(withLiveState([hit, gone], [conv('a', { title: 'Now', unread: true, lastMessageAt: 'later' })]))
      .toEqual([{ ...conv('a', { title: 'Then', unread: true, lastMessageAt: 'later' }), match }, gone]);
  });
});
