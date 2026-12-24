/**
 * What the messenger layer asks of a messenger (plan 2026-12-24-006, KTD4).
 * Everything provider-specific stays behind this: the layer knows accounts,
 * chats and messages, and nothing of Telegram.
 */
import type { MessengerProvider } from '@ordi/shared';

/** The account a message came from, as the messenger names it. */
export interface ExternalUser {
  id: string;
  name: string;
  username: string | null;
  /** Its interface language, when the messenger says: "uk", "en-US". */
  language: string | null;
}

/** A private message, read once from what the provider sent and stored like this. */
export interface InboundMessage {
  /** The provider's id of the update: what makes a repeat a repeat. */
  updateId: string;
  user: ExternalUser;
  chatId: string;
  /** text: words. voice: a recording. file: anything else that ordi does not read. */
  kind: 'text' | 'voice' | 'file';
  /** The person's own words, or, forwarded, somebody else's. */
  text: string;
  /** Set when the message is passed on from somebody else. */
  forwardedFrom: { name: string | null } | null;
  /** Somebody else's text the message replies to. */
  quoted: { text: string; from: string | null } | null;
  /** The provider's id of the message it replies to. */
  replyTo: string | null;
}

/** One message as it goes out: marked up, and the same in plain text for when the markup is refused. */
export interface OutboundText { html: string; plain: string }

export interface BotIdentity { id: string; name: string; username: string }

export type SendOutcome =
  | { ok: true; messageId: string | null }
  /** Not sent for certain: try again in this many seconds. */
  | { ok: false; kind: 'retry'; afterSeconds: number | null; error: string }
  /** Turned down for good; `gone`: the account no longer takes messages from the bot. */
  | { ok: false; kind: 'refused'; gone: boolean; error: string }
  | { ok: false; kind: 'unknown'; error: string };

export type PollOutcome =
  | { ok: true; messages: InboundMessage[]; nextOffset: number }
  /** conflict: somebody else reads this bot's messages. token: the token is no longer taken. */
  | { ok: false; kind: 'conflict' | 'token' | 'unreachable'; error: string; afterSeconds: number | null };

export type SetupOutcome = { ok: true } | { ok: false; error: string };

export interface MessengerAdapter {
  provider: MessengerProvider;
  /** Who this token is, or why it is refused, in words for whoever pasted it. */
  identify(token: string): Promise<{ ok: true; bot: BotIdentity } | { ok: false; error: string }>;
  /** Where a person opens the bot, with a link code if there is one. */
  openUrl(bot: { username: string }, code?: string): string;
  /** Prepares the bot to be asked for its messages: nothing is pushed to us any more. `drop`: forget what piled up before. */
  usePolling(token: string, opts: { drop: boolean }): Promise<SetupOutcome>;
  /** Has the bot's messages sent to `url`, each with `secret`. */
  useWebhook(token: string, url: string, secret: string, opts: { drop: boolean }): Promise<SetupOutcome>;
  /** Whether the messenger still sends to `url`, and what it says of the last tries. */
  checkWebhook(token: string, url: string): Promise<{ ok: true } | { ok: false; kind: 'conflict' | 'token' | 'refused' | 'unreachable'; error: string }>;
  /** The messages from `offset` on; waits for one when there is none. */
  poll(token: string, offset: number, signal: AbortSignal): Promise<PollOutcome>;
  /** The private message in an update, or null for anything ordi stays silent about. */
  read(update: unknown): InboundMessage | null;
  /** An answer's Markdown as messages the provider takes. `appUrl`: where a relative link leads. */
  render(markdown: string, appUrl: string): OutboundText[];
  send(token: string, chatId: string, text: OutboundText): Promise<SendOutcome>;
  /** Shows that an answer is being written. Never fails: it is a courtesy. */
  typing(token: string, chatId: string): Promise<void>;
}
