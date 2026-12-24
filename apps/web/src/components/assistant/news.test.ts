import { describe, expect, it } from 'vitest';
import type { AssistantConversation } from '../../lib/queries';
import { NO_NEWS, assistantNews } from './news';

const conv = (id: string, over: Partial<AssistantConversation> = {}): AssistantConversation => ({
  id, title: '', preview: '', archived: false, lastMessageAt: '', createdAt: '', activeRun: null, unread: false, pendingApprovals: 0, version: 1, ...over,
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
    expect(assistantNews([working])).toMatchObject({ state: 'working', conversationId: 'w' });
    expect(assistantNews([working, answered])).toMatchObject({ state: 'answer', count: 1, conversationId: 'n' });
    expect(assistantNews([working, answered, asking, conv('q', { pendingApprovals: 1 })])).toEqual({ state: 'approval', count: 3, conversationId: 'p' });
  });

  it('mentions what ordi noticed only when nothing of the assistant\'s own is going on', () => {
    expect(assistantNews([conv('a')], 2)).toEqual({ state: 'suggestion', count: 2, conversationId: null });
    expect(assistantNews([conv('w', { activeRun: { id: 'r', status: 'running' } })], 2)).toMatchObject({ state: 'working' });
    expect(assistantNews([conv('n', { unread: true })], 2)).toMatchObject({ state: 'answer', count: 1 });
  });
});
