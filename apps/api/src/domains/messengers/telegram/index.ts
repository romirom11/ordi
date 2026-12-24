/**
 * Telegram as a messenger (plan 2026-12-24-006): the Bot API as documented
 * at core.telegram.org/bots/api, read and written for the messenger layer.
 *
 * Only a private chat with a person is read. A message in a group, a channel
 * or from a bot is nothing: it is neither stored nor answered (KD10).
 */
import { telegramCall, telegramFile, type TelegramFailure } from '../../../lib/telegram-api';
import type { Button, Inbound, InboundMessage, InboundPress, MessengerAdapter, OutboundText, Recording, SendOutcome, SetupOutcome } from '../adapter';
import { composeTelegram, renderTelegram } from './render';

/** How long Telegram holds a request for messages open, and how much longer we wait for it. */
const LONG_POLL_SECONDS = 25;
/** The most updates one answer holds. */
const PAGE = 100;
const ALLOWED = ['message', 'callback_query'];
const COMMANDS = { new: '/new', stop: '/stop', help: '/help', suggestionsOn: '/suggestions_on', suggestionsOff: '/suggestions_off' };
const TOKEN_REFUSED = 'Telegram no longer accepts the bot\'s token';

interface TgUser { id: number; is_bot: boolean; first_name?: string; last_name?: string; username?: string; language_code?: string }
interface TgChat { id: number; type: string; title?: string }
interface TgOrigin { type: string; sender_user?: TgUser; sender_user_name?: string; sender_chat?: TgChat; chat?: TgChat }
interface TgMessage {
  message_id: number; from?: TgUser; chat: TgChat; text?: string; caption?: string;
  forward_origin?: TgOrigin; reply_to_message?: TgMessage; quote?: { text: string };
  /** A reply to a message of another chat. */
  external_reply?: { origin?: TgOrigin };
  voice?: TgSound; audio?: TgSound; video_note?: TgSound;
}
/** A round video has no mime_type: it is always MP4. */
interface TgSound { file_id: string; duration?: number; mime_type?: string; file_size?: number }
/** `message` may be one Telegram no longer has: then only its id and chat are there. */
interface TgPress { id: string; from: TgUser; message?: Pick<TgMessage, 'message_id' | 'chat'>; data?: string }
interface TgUpdate { update_id: number; message?: TgMessage; callback_query?: TgPress }

const nameOf = (u: TgUser | undefined): string | null => (u ? [u.first_name, u.last_name].filter(Boolean).join(' ') || (u.username ? `@${u.username}` : null) : null);
const originName = (o: TgOrigin | undefined): string | null => nameOf(o?.sender_user) ?? o?.sender_user_name ?? o?.chat?.title ?? o?.sender_chat?.title ?? null;

/**
 * Somebody else's text a message answers: a passage of another chat, or a
 * message forwarded into this one. What the bot itself said is not quoted
 * (the conversation holds it), unless the person marked a passage of it.
 */
function quotedBy(m: TgMessage): InboundMessage['quoted'] {
  if (m.external_reply) return m.quote?.text ? { text: m.quote.text, from: originName(m.external_reply.origin) } : null;
  const to = m.reply_to_message;
  if (!to) return null;
  const text = m.quote?.text ?? (to.from?.is_bot ? null : to.text ?? to.caption);
  return text ? { text, from: to.forward_origin ? originName(to.forward_origin) : to.from?.is_bot ? null : nameOf(to.from) } : null;
}

const account = (u: TgUser): InboundMessage['user'] => ({ id: String(u.id), name: nameOf(u) ?? '', username: u.username ?? null, language: u.language_code ?? null });

function recordingOf(m: TgMessage): Recording | null {
  const sound = m.voice ?? m.video_note ?? m.audio;
  if (!sound?.file_id) return null;
  return {
    file: sound.file_id, mime: sound.mime_type ?? (m.voice ? 'audio/ogg' : m.video_note ? 'video/mp4' : ''),
    seconds: sound.duration ?? 0, bytes: sound.file_size ?? null, spoken: !m.audio,
  };
}

function readPress(updateId: number, press: TgPress): InboundPress | null {
  const { message, data } = press;
  if (!press.id || !data || !press.from || press.from.is_bot || message?.chat?.type !== 'private') return null;
  return { updateId: String(updateId), kind: 'press', chatId: String(message.chat.id), user: account(press.from), pressId: press.id, button: data, messageId: String(message.message_id) };
}

function read(raw: unknown): Inbound | null {
  const update = raw as TgUpdate | null;
  if (typeof update?.update_id === 'number' && update.callback_query) return readPress(update.update_id, update.callback_query);
  const m = update?.message;
  if (typeof update?.update_id !== 'number' || !m?.from || m.from.is_bot || m.chat?.type !== 'private') return null;
  const words = m.text ?? m.caption ?? '';
  const recording = recordingOf(m);
  const kind = recording ? 'voice' : m.text !== undefined ? 'text' : 'file';
  return {
    updateId: String(update.update_id), chatId: String(m.chat.id), kind, text: words,
    user: account(m.from),
    ...(recording ? { recording } : {}),
    forwardedFrom: m.forward_origin ? { name: originName(m.forward_origin) } : null,
    quoted: quotedBy(m),
    replyTo: m.reply_to_message ? String(m.reply_to_message.message_id) : null,
  };
}

const setupError = (f: TelegramFailure): SetupOutcome => ({ ok: false, error: f.kind === 'refused' ? `Telegram refused it: ${f.error}` : 'Telegram could not be reached. Try again in a minute.' });

const keyboard = (buttons: Button[][]) => ({ inline_keyboard: buttons.map((row) => row.map((b) => ({ text: b.text, callback_data: b.id }))) });

/** One message sent or changed: marked up, and, refused for its markup, so not done, the same words without it. */
async function post(token: string, method: 'sendMessage' | 'editMessageText', text: OutboundText, rest: Record<string, unknown>) {
  const call = (body: Record<string, unknown>) => telegramCall<{ message_id?: number }>(token, method, { link_preview_options: { is_disabled: true }, ...rest, ...body });
  const res = await call({ text: text.html, parse_mode: 'HTML' });
  return !res.ok && res.kind === 'refused' && res.code === 400 && /parse|entit|tag/i.test(res.error) ? call({ text: text.plain }) : res;
}

export const telegram: MessengerAdapter = {
  provider: 'telegram',
  modes: ['polling', 'webhook'],
  webhookPath: '/api/v1/messengers/telegram/webhook',
  threads: false,
  commands: { en: COMMANDS, uk: COMMANDS },

  async identify(token) {
    const res = await telegramCall<TgUser>(token, 'getMe');
    if (res.ok) return { ok: true, bot: { id: String(res.result.id), name: res.result.first_name ?? '', username: res.result.username ?? '' } };
    if (res.kind !== 'refused') return { ok: false, error: 'Telegram could not be reached. Try again in a minute.' };
    return { ok: false, error: res.code === 429 ? 'Telegram asks to wait before trying again.' : 'Telegram does not know this bot token. Copy it again from @BotFather.' };
  },

  openUrl: (bot, code) => `https://t.me/${bot.username}${code ? `?start=${encodeURIComponent(code)}` : ''}`,

  async usePolling(token, { drop }) {
    // Telegram answers getUpdates with a 409 while a webhook is set.
    const res = await telegramCall(token, 'deleteWebhook', { drop_pending_updates: drop });
    return res.ok ? { ok: true } : setupError(res);
  },

  async useWebhook(token, url, secret, { drop }) {
    const res = await telegramCall(token, 'setWebhook', { url, secret_token: secret, allowed_updates: ALLOWED, drop_pending_updates: drop, max_connections: 10 });
    return res.ok ? { ok: true } : setupError(res);
  },

  async checkWebhook(token, url) {
    const res = await telegramCall<{ url?: string; pending_update_count?: number; last_error_message?: string; last_error_date?: number }>(token, 'getWebhookInfo');
    if (!res.ok) return res.kind === 'refused' && res.code !== 429 ? { ok: false, kind: 'token', error: TOKEN_REFUSED } : { ok: false, kind: 'unreachable', error: res.error };
    // Told in whole seconds: taken as the end of its second, so it is never read as earlier than it was.
    const failed = res.result.last_error_date;
    const backlog = { waiting: res.result.pending_update_count ?? 0, failedAt: failed ? new Date((failed + 1) * 1000) : null };
    if (res.result.url !== url) return { ok: false, backlog, kind: 'conflict', error: res.result.url ? 'The bot sends its messages to another address' : 'The bot sends its messages nowhere: its webhook was removed' };
    // Kept by Telegram after it works again: only a recent one is news.
    const lately = (failed ?? 0) * 1000 > Date.now() - 10 * 60_000;
    return lately && res.result.last_error_message ? { ok: false, backlog, kind: 'refused', error: res.result.last_error_message.slice(0, 300) } : { ok: true, backlog };
  },

  async poll(token, offset, signal) {
    const res = await telegramCall<TgUpdate[]>(token, 'getUpdates', { offset, limit: PAGE, timeout: LONG_POLL_SECONDS, allowed_updates: ALLOWED }, { timeoutMs: (LONG_POLL_SECONDS + 15) * 1000, signal });
    if (res.ok) {
      const ids = res.result.map((u) => u.update_id);
      return { ok: true, messages: res.result.map(read).filter((m): m is Inbound => !!m), nextOffset: ids.length ? Math.max(...ids) + 1 : offset, more: ids.length >= PAGE };
    }
    if (res.kind !== 'refused') return { ok: false, kind: 'unreachable', error: res.error, afterSeconds: null };
    if (res.code === 409) return { ok: false, kind: 'conflict', error: res.error, afterSeconds: null };
    if (res.code === 401 || res.code === 404) return { ok: false, kind: 'token', error: TOKEN_REFUSED, afterSeconds: null };
    return { ok: false, kind: 'unreachable', error: res.error, afterSeconds: res.retryAfter };
  },

  read,
  fetchFile: telegramFile,
  render: renderTelegram,
  compose: composeTelegram,

  async send(token, chatId, text, buttons): Promise<SendOutcome> {
    const res = await post(token, 'sendMessage', text, { chat_id: chatId, ...(buttons?.length ? { reply_markup: keyboard(buttons) } : {}) });
    if (res.ok) return { ok: true, messageId: res.result?.message_id ? String(res.result.message_id) : null };
    if (res.kind === 'not_connected') return { ok: false, kind: 'retry', afterSeconds: null, error: res.error };
    if (res.kind === 'unknown') return { ok: false, kind: 'unknown', error: res.error };
    if (res.retryAfter !== null) return { ok: false, kind: 'retry', afterSeconds: res.retryAfter, error: res.error };
    return { ok: false, kind: 'refused', gone: res.code === 403, error: res.error };
  },

  async edit(token, chatId, messageId, text, buttons) {
    const res = await post(token, 'editMessageText', text, { chat_id: chatId, message_id: Number(messageId), reply_markup: keyboard(buttons) });
    if (res.ok || (res.kind === 'refused' && /not modified/i.test(res.error))) return { ok: true };
    if (res.kind === 'refused' && res.retryAfter === null) return { ok: false, kind: 'gone', error: res.error };
    return { ok: false, kind: 'again', afterSeconds: res.kind === 'refused' ? res.retryAfter : null, error: res.error };
  },

  async dropButtons(token, chatId, messageId) {
    await telegramCall(token, 'editMessageReplyMarkup', { chat_id: chatId, message_id: Number(messageId), reply_markup: keyboard([]) }, { timeoutMs: 5_000 }).catch(() => {});
  },

  async answerPress(token, pressId, text) {
    await telegramCall(token, 'answerCallbackQuery', { callback_query_id: pressId, ...(text ? { text: text.slice(0, 200) } : {}) }, { timeoutMs: 5_000 }).catch(() => {});
  },

  async typing(token, chatId) {
    await telegramCall(token, 'sendChatAction', { chat_id: chatId, action: 'typing' }, { timeoutMs: 5_000 }).catch(() => {});
  },
};
