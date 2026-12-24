/**
 * What the launcher says without being opened, over every conversation of
 * the person: an approval waits, an answer they have not seen, or a turn is
 * running, the one that needs them most first; then, quietly, that ordi
 * noticed something they have not seen.
 */
import type { AssistantConversation } from '../../lib/queries';

export interface AssistantNews {
  state: 'approval' | 'answer' | 'working' | 'suggestion' | 'idle';
  /** How many: approvals waiting, conversations with a new answer, or unseen suggestions. */
  count: number;
  /** The conversation it is about, which opening the assistant shows. A suggestion has none: it stands above a new one. */
  conversationId: string | null;
}

export const NO_NEWS: AssistantNews = { state: 'idle', count: 0, conversationId: null };

export function assistantNews(list: readonly AssistantConversation[], unseenSuggestions = 0): AssistantNews {
  const waiting = list.filter((c) => c.pendingApprovals > 0);
  if (waiting.length) return { state: 'approval', count: waiting.reduce((n, c) => n + c.pendingApprovals, 0), conversationId: waiting[0]!.id };
  const answered = list.filter((c) => c.unread);
  if (answered.length) return { state: 'answer', count: answered.length, conversationId: answered[0]!.id };
  const running = list.find((c) => c.activeRun);
  if (running) return { state: 'working', count: 1, conversationId: running.id };
  if (unseenSuggestions > 0) return { state: 'suggestion', count: unseenSuggestions, conversationId: null };
  return NO_NEWS;
}
