/**
 * Publishing to a Telegram channel through a bot (plan 2026-12-24-004, U5),
 * by the Bot API as documented at core.telegram.org/bots/api (10.5).
 *
 * - The text goes as plain text, with no parse mode, so what a person
 *   approved is what appears, character for character.
 * - The media go with the first part: as its caption when the text fits one,
 *   otherwise as a post of their own right before it.
 * - The Bot API has no idempotency key. So a request counts as not sent only
 *   when Telegram says so (`ok: false` with a 4xx) or when no connection was
 *   made. A timeout, a dropped connection or a 5xx may have posted: unknown.
 *
 * The token is part of every URL: neither a URL nor an error that could
 * carry one is logged or returned (`clean`).
 */
import { err } from '../../../lib/errors';
import { env } from '../../../env';
import type { ChannelInfo, Publisher, PublishFile, PublishProblem, PublishStep, SendResult, SentMessage } from './types';

const TEXT_LIMIT = 4096;
const CAPTION_LIMIT = 1024;
const ALBUM_LIMIT = 10;
const MB = 1024 * 1024;
const PHOTO_MB = 10;
const FILE_MB = 50;
/** An upload of 50 MB on a slow line; a text takes a second. */
const SEND_TIMEOUT_MS = 180_000;
const ASK_TIMEOUT_MS = 15_000;

interface Answer { ok?: boolean; result?: unknown; error_code?: number; description?: string; parameters?: { retry_after?: number; migrate_to_chat_id?: number } }
interface Message { message_id: number; chat: { id: number; username?: string } }

const clean = (text: string, token: string): string => text.split(token).join('***').slice(0, 500);

async function call(token: string, method: string, body: FormData | Record<string, unknown>, timeoutMs: number): Promise<{ status: number; answer: Answer | null }> {
  const form = body instanceof FormData;
  const res = await fetch(`${env.telegramApiUrl}/bot${token}/${method}`, {
    method: 'POST',
    ...(form ? { body } : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'error',
  });
  const answer = await res.json().catch(() => null) as Answer | null;
  return { status: res.status, answer };
}

/** What a failed fetch says when no connection was made at all, so nothing can have been posted. */
const NOT_CONNECTED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

function neverConnected(e: unknown): boolean {
  const cause = (e as { cause?: { code?: string; errors?: Array<{ code?: string }> } }).cause;
  if (cause?.code && NOT_CONNECTED.has(cause.code)) return true;
  // Several addresses tried, none answered.
  return !!cause?.errors?.length && cause.errors.every((x) => !!x.code && NOT_CONNECTED.has(x.code));
}

/** @name, t.me/name or a numeric id, as the API takes it. */
export function channelRef(input: string): string | null {
  const v = input.trim();
  if (/^-\d{5,20}$/.test(v)) return v;
  const name = /^(?:https?:\/\/)?(?:t\.me|telegram\.me)\/(?:s\/)?([A-Za-z]\w{3,31})\/?$/.exec(v)?.[1] ?? /^@?([A-Za-z]\w{3,31})$/.exec(v)?.[1];
  return name ? `@${name}` : null;
}

function linkOf(m: Message): string | null {
  if (m.chat.username) return `https://t.me/${m.chat.username}/${m.message_id}`;
  // A private channel's link opens for its members: its id without the -100 every channel id starts with.
  const id = /^-100(\d+)$/.exec(String(m.chat.id))?.[1];
  return id ? `https://t.me/c/${id}/${m.message_id}` : null;
}

function kindOf(mime: string): PublishStep['files'][number]['as'] {
  if (mime === 'image/gif') return 'animation';
  if (['image/jpeg', 'image/png', 'image/webp'].includes(mime)) return 'photo';
  if (mime === 'video/mp4') return 'video';
  return 'document';
}

const METHOD = { photo: 'sendPhoto', video: 'sendVideo', animation: 'sendAnimation', document: 'sendDocument' } as const;

function plan(snapshot: { type: string; parts: ReadonlyArray<{ body: string }> }, files: ReadonlyArray<PublishFile | null>): { steps: PublishStep[] } | { problem: PublishProblem } {
  // A repost, a quote and a reply need the post they answer, which a bot in a channel cannot reach.
  if (snapshot.type !== 'post' && snapshot.type !== 'thread') return { problem: { code: 'type', type: snapshot.type } };
  const texts = snapshot.parts.map((p) => p.body);
  for (const [i, text] of texts.entries()) {
    // Code points, as the editor counts. Telegram may count an emoji as two: it then refuses, and says so.
    const length = [...text].length;
    if (length > TEXT_LIMIT) return { problem: { code: 'part_too_long', part: i + 1, length, limit: TEXT_LIMIT } };
  }
  if (files.some((f) => !f)) return { problem: { code: 'file_missing' } };
  const media = (files as PublishFile[]).map((f) => ({ ...f, as: kindOf(f.mime) }));
  if (media.length > ALBUM_LIMIT) return { problem: { code: 'too_many_media', count: media.length, limit: ALBUM_LIMIT } };
  if (media.length > 1) {
    // An album holds photos and videos, or documents alone; a GIF only goes by itself.
    const visual = media.filter((m) => m.as === 'photo' || m.as === 'video').length;
    const documents = media.filter((m) => m.as === 'document').length;
    if (visual !== media.length && documents !== media.length) return { problem: { code: 'mixed_media' } };
  }
  for (const m of media) {
    const limitMb = m.as === 'photo' ? PHOTO_MB : FILE_MB;
    if (m.size > limitMb * MB) return { problem: { code: 'file_too_big', filename: m.filename, limitMb } };
  }
  if (media.reduce((n, m) => n + m.size, 0) > FILE_MB * MB) return { problem: { code: 'media_too_big', limitMb: FILE_MB } };

  const steps: PublishStep[] = [];
  let rest = texts;
  if (media.length) {
    const first = texts[0] ?? '';
    const fits = first.length <= CAPTION_LIMIT;
    steps.push({ method: media.length > 1 ? 'sendMediaGroup' : METHOD[media[0]!.as], text: fits ? first : '', files: media });
    if (fits) rest = texts.slice(1);
  }
  for (const text of rest) if (text.trim()) steps.push({ method: 'sendMessage', text, files: [] });
  return steps.length ? { steps } : { problem: { code: 'empty' } };
}

function requestOf(chatId: string, step: PublishStep, bodies: Uint8Array[]): FormData | Record<string, unknown> {
  if (!step.files.length) return { chat_id: chatId, text: step.text };
  const form = new FormData();
  form.set('chat_id', chatId);
  const blob = (i: number) => new Blob([bodies[i]! as Uint8Array<ArrayBuffer>], { type: step.files[i]!.mime });
  if (step.files.length === 1) {
    const f = step.files[0]!;
    form.set(f.as, blob(0), f.filename);
    if (step.text.trim()) form.set('caption', step.text);
    if (f.as === 'video') form.set('supports_streaming', 'true');
    return form;
  }
  form.set('media', JSON.stringify(step.files.map((f, i) => ({
    type: f.as, media: `attach://file${i}`,
    // One caption in an album reads as the album's: under the first photo, under the last document.
    ...(step.text.trim() && i === (f.as === 'document' ? step.files.length - 1 : 0) ? { caption: step.text } : {}),
    ...(f.as === 'video' ? { supports_streaming: true } : {}),
  }))));
  step.files.forEach((f, i) => form.set(`file${i}`, blob(i), f.filename));
  return form;
}

async function send(token: string, chatId: string, step: PublishStep, bodies: Uint8Array[]): Promise<SendResult> {
  let res: { status: number; answer: Answer | null };
  try {
    res = await call(token, step.method, requestOf(chatId, step, bodies), SEND_TIMEOUT_MS);
  } catch (e) {
    if (neverConnected(e)) return { ok: false, kind: 'retry', afterSeconds: null, error: 'Telegram could not be reached' };
    return { ok: false, kind: 'unknown', error: 'The connection to Telegram broke before it answered' };
  }
  const { status, answer } = res;
  if (answer?.ok === true) {
    const list = (Array.isArray(answer.result) ? answer.result : [answer.result]) as Array<Message | undefined>;
    // A video it still has to process is accepted with no id yet (message_id 0), and appears later or not at all.
    if (!list.length || list.some((m) => !m?.message_id || !m.chat)) return { ok: false, kind: 'unknown', error: 'Telegram accepted it but has not posted it yet: a video can take it a few minutes' };
    return { ok: true, messages: (list as Message[]).map((m): SentMessage => ({ id: String(m.message_id), url: linkOf(m) })) };
  }
  const code = answer?.error_code ?? status;
  const said = clean(answer?.description ?? `HTTP ${status}`, token);
  if (answer?.ok === false && code === 429) return { ok: false, kind: 'retry', afterSeconds: answer.parameters?.retry_after ?? 60, error: said };
  if (answer?.ok === false && code >= 400 && code < 500) return { ok: false, kind: 'refused', error: explain(code, said) };
  return { ok: false, kind: 'unknown', error: `Telegram answered with an error that does not say whether it posted: ${said}` };
}

function explain(code: number, said: string): string {
  if (code === 401 || code === 404) return 'Telegram no longer accepts the bot\'s token: connect the channel again with a new one';
  if (code === 403) return `The bot may no longer post in the channel: make it an administrator who can post messages (${said})`;
  return `Telegram refused it: ${said}`;
}

async function ask<T>(token: string, method: string, params: Record<string, unknown>, onRefused: (said: string, code: number) => string): Promise<T> {
  let res: { status: number; answer: Answer | null };
  try {
    res = await call(token, method, params, ASK_TIMEOUT_MS);
  } catch {
    throw err.domain('Telegram could not be reached. Try again in a minute.');
  }
  if (res.answer?.ok === true) return res.answer.result as T;
  throw err.domain(onRefused(clean(res.answer?.description ?? `HTTP ${res.status}`, token), res.answer?.error_code ?? res.status));
}

async function verify(token: string, channel: string): Promise<ChannelInfo> {
  const ref = channelRef(channel);
  if (!ref) throw err.domain('Name the channel as @channel, a t.me link, or the numeric id of a private channel (-100…)', { field: 'channel' });
  const bot = await ask<{ id: number; username?: string }>(token, 'getMe', {}, (_said, code) => (code === 429
    ? 'Telegram asks to wait before trying again' : 'Telegram does not know this bot token. Copy it again from @BotFather.'));
  const chat = await ask<{ id: number; type: string; title?: string; username?: string }>(token, 'getChat', { chat_id: ref },
    (said) => `The bot cannot see ${ref}. Add @${bot.username} to the channel as an administrator, then try again (${said}).`);
  if (chat.type !== 'channel') throw err.domain(`${ref} is not a channel`, { field: 'channel' });
  const member = await ask<{ status: string; can_post_messages?: boolean }>(token, 'getChatMember', { chat_id: chat.id, user_id: bot.id },
    (said) => `The bot is not an administrator of ${chat.title ?? ref}. Add @${bot.username} as one who can post messages (${said}).`);
  if (member.status !== 'creator' && !(member.status === 'administrator' && member.can_post_messages)) {
    throw err.domain(`@${bot.username} cannot post in ${chat.title ?? ref}. Make it an administrator who can post messages.`);
  }
  return { chatId: String(chat.id), title: chat.title ?? ref, username: chat.username ?? null, botUsername: bot.username ?? '' };
}

export const telegram: Publisher = { verify, plan, send };
