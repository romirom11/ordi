/**
 * Where a turn asked for in a messenger is handed to the messenger layer
 * (plan 2026-12-24-006, KTD4). The messengers domain registers these when its
 * routes load, so the assistant does not import it back.
 */
import type { DbOrTx, RunRow } from '../agents/runs';
import type { TurnRefusal } from './settings';

export interface ChannelAnswer {
  run: RunRow;
  conversationId: string;
  ownerId: string;
  /** The thread of the chat it was asked for in, or null. */
  thread: string | null;
  /** sent, failed or cancelled, as the panel's message. */
  status: string;
  text: string;
}

/** Messages that waited for a turn which may not start: they were dropped, and the person hears why. */
export interface ChannelRefused {
  conversationId: string;
  ownerId: string;
  /** The last of the messages, and the thread it was written in, if any. */
  messageId: string;
  thread: string | null;
  refusal: TurnRefusal;
}

export interface ChannelHooks {
  /** Why this person may no longer be answered there, or null. */
  accessRefusal(channel: string, ownerId: string, conversationId: string): Promise<string | null>;
  /** The answer, in the transaction that stores it: it waits to be sent, or it was never written. */
  answered(tx: DbOrTx, channel: string, answer: ChannelAnswer): Promise<void>;
  /** The reason, in the transaction that drops the messages; nothing when the person may not be answered there either. */
  refused(tx: DbOrTx, channel: string, refused: ChannelRefused): Promise<void>;
  /** The thread the approval of this proposal was asked in, or null: the assistant goes on there. */
  approvalThread(channel: string, proposalId: string): Promise<string | null>;
  /** Something may be waiting to go out. */
  wake(): void;
}

let hooks: ChannelHooks | null = null;

export function registerChannelHooks(h: ChannelHooks): void {
  hooks = h;
}

export function channelHooks(): ChannelHooks | null {
  return hooks;
}
