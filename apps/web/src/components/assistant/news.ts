/**
 * Where each conversation stands, and what the launcher and the sidebar's
 * header say about them without being asked: an approval waits, an answer
 * the person has not seen, one that failed, or a turn is running, the one
 * that needs them most first; then, on the launcher and quietly, that ordi
 * noticed something they have not seen.
 */
import type { AssistantConversation, AssistantConversationMatch } from '../../lib/queries';

/** idle: nothing to say. waiting: its turn has not started, or Claude's limit holds it. */
export type ConversationState = 'approval' | 'answer' | 'failed' | 'working' | 'waiting' | 'idle';

export function conversationState(c: AssistantConversation): ConversationState {
  if (c.pendingApprovals > 0) return 'approval';
  if (c.failed) return 'failed';
  if (c.unread) return 'answer';
  if (c.activeRun) return c.activeRun.status === 'queued' || c.activeRun.status === 'waiting_quota' ? 'waiting' : 'working';
  return 'idle';
}

/** Something happened in it that the person has not dealt with. A failure they saw is only its state. */
function needsPerson(c: AssistantConversation): boolean {
  return c.pendingApprovals > 0 || c.unread;
}

/** Those that need the person first, then the most recent. */
export function byNeed(list: readonly AssistantConversation[]): AssistantConversation[] {
  return [...list].sort((a, b) => Number(needsPerson(b)) - Number(needsPerson(a)) || b.lastMessageAt.localeCompare(a.lastMessageAt));
}

/** What a search found, each as the lists know it now: a result says where a conversation stood when it was searched. */
export function withLiveState(hits: readonly AssistantConversationMatch[], lists: readonly AssistantConversation[]): AssistantConversationMatch[] {
  const live = new Map(lists.map((c) => [c.id, c]));
  return hits.map((hit) => {
    const now = live.get(hit.id);
    if (!now) return hit;
    const { activeRun, unread, failed, pendingApprovals, lastMessageAt } = now;
    return { ...hit, activeRun, unread, failed, pendingApprovals, lastMessageAt };
  });
}

export interface AssistantNews {
  state: 'approval' | 'answer' | 'failed' | 'working' | 'suggestion' | 'idle';
  /** How many: approvals waiting, conversations in that state, or unseen suggestions. */
  count: number;
  /** The conversation to show on opening the assistant. None for a running turn, which needs nobody, or a suggestion, which stands above a new one. */
  conversationId: string | null;
}

export const NO_NEWS: AssistantNews = { state: 'idle', count: 0, conversationId: null };

export function assistantNews(list: readonly AssistantConversation[], unseenSuggestions = 0): AssistantNews {
  const waiting = list.filter((c) => c.pendingApprovals > 0);
  if (waiting.length) return { state: 'approval', count: waiting.reduce((n, c) => n + c.pendingApprovals, 0), conversationId: waiting[0]!.id };
  for (const state of ['answer', 'failed'] as const) {
    const unseen = list.filter((c) => c.unread && c.failed === (state === 'failed'));
    if (unseen.length) return { state, count: unseen.length, conversationId: unseen[0]!.id };
  }
  const running = list.filter((c) => c.activeRun).length;
  if (running) return { state: 'working', count: running, conversationId: null };
  if (unseenSuggestions > 0) return { state: 'suggestion', count: unseenSuggestions, conversationId: null };
  return NO_NEWS;
}

/** What goes on in the conversations other than the one on screen. */
export function newsElsewhere(list: readonly AssistantConversation[], shownId: string | null): AssistantNews {
  return assistantNews(list.filter((c) => c.id !== shownId));
}
