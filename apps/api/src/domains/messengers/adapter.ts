/**
 * What the messenger layer asks of a messenger (plan 2026-12-24-006, KTD4).
 * Everything provider-specific stays behind this: the layer knows accounts,
 * chats and messages, and nothing of Telegram or Slack.
 */
import type { MessengerMode, MessengerProvider, TranscriptionReason } from '@ordi/shared';
import type { BotLocale } from './words';

/** The account a message came from, as the messenger names it. */
export interface ExternalUser {
  id: string;
  name: string;
  username: string | null;
  /** Its interface language, when the messenger says: "uk", "en-US". */
  language: string | null;
}

export interface Recording {
  /** The messenger's id of the file: it opens nothing without the bot's token. */
  file: string;
  mime: string;
  seconds: number;
  /** Null when the messenger does not say. */
  bytes: number | null;
  /** Spoken into the chat. Otherwise a sound file, with whoever it was that spoke in it. */
  spoken: boolean;
}

/** The words, empty when there were none, or why there are none. */
export type Heard = { text: string } | { failed: TranscriptionReason | 'not_fetched' };

/** A private message, read once from what the provider sent and stored like this. */
export interface InboundMessage {
  /** The provider's id of the update: what makes a repeat a repeat. */
  updateId: string;
  /** A number that grows with each update of the chat. Left out where `updateId` is one. */
  place?: string;
  user: ExternalUser;
  chatId: string;
  /** Where chats have threads: the message its thread hangs on; null outside of any. The answer goes there, and a thread keeps to one conversation. */
  thread?: string | null;
  /** Where chats have threads: the provider's id of this message, for one that may start under it. */
  messageId?: string;
  /** text: words. voice: a recording. file: anything else that ordi does not read. */
  kind: 'text' | 'voice' | 'file';
  /** Where the sound of a voice is, and what the messenger says of it. */
  recording?: Recording;
  /** What was heard in it, once it was listened to (voices.ts). */
  heard?: Heard;
  /** The person's own words, or, forwarded, somebody else's. A command is /new, /stop, /help, /suggestions_on or /suggestions_off here, however it is written there. */
  text: string;
  /** Set when the message is passed on from somebody else. */
  forwardedFrom: { name: string | null } | null;
  /** Somebody else's text the message replies to. */
  quoted: { text: string; from: string | null } | null;
  /** The provider's id of the message it replies to. */
  replyTo: string | null;
}

/** A press of a button under one of the bot's messages. */
export interface InboundPress {
  updateId: string;
  place?: string;
  user: ExternalUser;
  chatId: string;
  kind: 'press';
  /** The provider's id of the press: what is answered, so the button stops waiting. */
  pressId: string;
  /** The button's own id, as it was sent. */
  button: string;
  /** The provider's id of the message the button stands under. */
  messageId: string;
  /** Set by ordi: it may have waited at the messenger for long, while ordi did not fetch. */
  late?: true;
}
export type Inbound = InboundMessage | InboundPress;

/**
 * One message as it goes out: in the messenger's own markup (Telegram's HTML,
 * Slack's mrkdwn, stored under the same name), and the same in plain text for
 * when the markup is refused.
 */
export interface OutboundText { html: string; plain: string }

/** A message ordi composes itself: lines of plain text, with no markup in it to be read. */
export interface Span { text: string; bold?: boolean; italic?: boolean; href?: string }
export type Line = Span[];

/** `id` comes back with the press. */
export interface Button { text: string; id: string }

export interface BotIdentity { id: string; name: string; username: string }

export type SendOutcome =
  | { ok: true; messageId: string | null }
  /** Not sent for certain: try again in this many seconds. */
  | { ok: false; kind: 'retry'; afterSeconds: number | null; error: string }
  /** Turned down for good; `gone`: the account no longer takes messages from the bot. */
  | { ok: false; kind: 'refused'; gone: boolean; error: string }
  | { ok: false; kind: 'unknown'; error: string };

export type EditOutcome =
  | { ok: true }
  /** It is not there to be changed any more: deleted, or the chat is closed to the bot. */
  | { ok: false; kind: 'gone'; error: string }
  /** Not known to be done, and harmless to do again. */
  | { ok: false; kind: 'again'; afterSeconds: number | null; error: string };

export type PollOutcome =
  /** `more`: as many as fit in one answer, so others may wait behind them. */
  | { ok: true; messages: Inbound[]; nextOffset: number; more: boolean }
  /** conflict: somebody else reads this bot's messages. token: the token is no longer taken. */
  | { ok: false; kind: 'conflict' | 'token' | 'unreachable'; error: string; afterSeconds: number | null };

export interface WebhookBacklog { waiting: number; failedAt: Date | null }

/** too_large: more than was asked for, whatever the messenger had announced. */
export type FileOutcome = { ok: true; bytes: Uint8Array } | { ok: false; kind: 'too_large' | 'failed' };

export type SetupOutcome = { ok: true } | { ok: false; error: string };

export interface MessengerAdapter {
  provider: MessengerProvider;
  /** How its messages can be fetched. */
  modes: readonly MessengerMode[];
  /** Where it sends updates to, under API_URL. */
  webhookPath: string;
  /** Whether a message can be answered in a thread of its own. */
  threads: boolean;
  /** How a person writes each command there, as the bot's own lines name it. */
  commands: Record<BotLocale, { new: string; stop: string; help: string; suggestionsOn: string; suggestionsOff: string }>;
  /** The bot's token, for a messenger whose app is connected elsewhere in ordi, or why there is none to use. Left out where an admin pastes it. */
  installed?(): Promise<{ ok: true; token: string } | { ok: false; error: string }>;
  /** Who this token is, or why it is refused, in words for whoever pasted it. */
  identify(token: string): Promise<{ ok: true; bot: BotIdentity } | { ok: false; error: string }>;
  /** Where a person opens the bot, with a link code if there is one. */
  openUrl(bot: Pick<BotIdentity, 'id' | 'username'>, code?: string): string;
  /** Prepares the bot to be asked for its messages: nothing is pushed to us any more. `drop`: forget what piled up before. */
  usePolling(token: string, opts: { drop: boolean }): Promise<SetupOutcome>;
  /** Has the bot's messages sent to `url`, each with `secret`. */
  useWebhook(token: string, url: string, secret: string, opts: { drop: boolean }): Promise<SetupOutcome>;
  /**
   * Whether the messenger still sends to `url`, and what it says of the last
   * tries. `backlog`: how many updates wait there, and when a delivery last
   * failed; left out when it could not be asked.
   */
  checkWebhook(token: string, url: string): Promise<({ ok: true } | { ok: false; kind: 'conflict' | 'token' | 'refused' | 'unreachable'; error: string }) & { backlog?: WebhookBacklog }>;
  /** The messages from `offset` on; waits for one when there is none. */
  poll(token: string, offset: number, signal: AbortSignal): Promise<PollOutcome>;
  /** The private message or press in an update to this bot, or null for anything ordi stays silent about. */
  read(update: unknown, bot: Pick<BotIdentity, 'id'>): Inbound | null;
  /** A file somebody sent, held in memory; not one byte beyond `maxBytes`. */
  fetchFile(token: string, file: string, maxBytes: number, signal?: AbortSignal): Promise<FileOutcome>;
  /** An answer's Markdown as messages the provider takes. `appUrl`: where a relative link leads. */
  render(markdown: string, appUrl: string): OutboundText[];
  /** ordi's own lines as one message. */
  compose(lines: Line[]): OutboundText;
  /** `buttons`: rows of them under the text. `thread`: where in the chat; null: the chat itself. */
  send(token: string, chatId: string, text: OutboundText, buttons?: Button[][], thread?: string | null): Promise<SendOutcome>;
  /** Puts this text and these buttons, or none, in the place of what the message shows. */
  edit(token: string, chatId: string, messageId: string, text: OutboundText, buttons: Button[][]): Promise<EditOutcome>;
  /** Takes the buttons off a message and leaves its text. Never fails: it is a courtesy. */
  dropButtons(token: string, chatId: string, messageId: string): Promise<void>;
  /** Ends the wait a press shows, with a line to read or without. `passing`: the message itself is about to say more. Never fails: it is a courtesy. */
  answerPress(token: string, pressId: string, text?: string, opts?: { passing?: boolean }): Promise<void>;
  /** Shows that an answer is being written, where the messenger has a sign for it. Never fails: it is a courtesy. */
  typing(token: string, chatId: string, at: { thread: string | null; locale: BotLocale }): Promise<void>;
}
