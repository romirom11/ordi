/**
 * One call to the Telegram Bot API (core.telegram.org/bots/api), for every
 * bot ordi talks through.
 *
 * The token is part of every URL. So a failed request leaves here as one of
 * the kinds below, never as the error fetch threw, and what Telegram says is
 * cleaned of the token before anyone sees it.
 *
 * The Bot API has no idempotency key. A request counts as not done only when
 * Telegram says so (`ok: false` with a 4xx) or when no connection was made.
 * A timeout, a dropped connection or a 5xx may have done it: unknown.
 */
import { env } from '../env';

interface Answer { ok?: boolean; result?: unknown; error_code?: number; description?: string; parameters?: { retry_after?: number; migrate_to_chat_id?: number } }

export type TelegramFailure =
  /** Telegram turned it down. `code` is its error_code, `retryAfter` its wait after a 429. */
  | { ok: false; kind: 'refused'; code: number; error: string; retryAfter: number | null }
  /** No connection was made, so nothing was done. */
  | { ok: false; kind: 'not_connected'; error: string }
  /** The connection broke, or Telegram failed: it may have been done. */
  | { ok: false; kind: 'unknown'; error: string };
export type TelegramResult<T> = { ok: true; result: T } | TelegramFailure;

export const TELEGRAM_ASK_TIMEOUT_MS = 15_000;

/** What Telegram said, without the token and short enough to show. */
export const withoutToken = (text: string, token: string): string => text.split(token).join('***').slice(0, 500);

/** What a failed fetch says when no connection was made at all. */
const NOT_CONNECTED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

export function neverConnected(e: unknown): boolean {
  const cause = (e as { cause?: { code?: string; errors?: Array<{ code?: string }> } } | null)?.cause;
  if (cause?.code && NOT_CONNECTED.has(cause.code)) return true;
  // Several addresses tried, none answered.
  return !!cause?.errors?.length && cause.errors.every((x) => !!x.code && NOT_CONNECTED.has(x.code));
}

export async function telegramCall<T>(
  token: string, method: string, body: FormData | Record<string, unknown> = {},
  opts: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<TelegramResult<T>> {
  const form = body instanceof FormData;
  let status: number;
  let answer: Answer | null;
  try {
    const timeout = AbortSignal.timeout(opts.timeoutMs ?? TELEGRAM_ASK_TIMEOUT_MS);
    const res = await fetch(`${env.telegramApiUrl}/bot${token}/${method}`, {
      method: 'POST',
      ...(form ? { body } : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      signal: opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout,
      redirect: 'error',
    });
    status = res.status;
    answer = await res.json().catch(() => null) as Answer | null;
  } catch (e) {
    if (neverConnected(e)) return { ok: false, kind: 'not_connected', error: 'Telegram could not be reached' };
    return { ok: false, kind: 'unknown', error: 'The connection to Telegram broke before it answered' };
  }
  if (answer?.ok === true) return { ok: true, result: answer.result as T };
  const code = answer?.error_code ?? status;
  const said = withoutToken(answer?.description ?? `HTTP ${status}`, token);
  if (answer?.ok === false && code >= 400 && code < 500) return { ok: false, kind: 'refused', code, error: said, retryAfter: code === 429 ? answer.parameters?.retry_after ?? 60 : null };
  return { ok: false, kind: 'unknown', error: `Telegram answered with an error that does not say whether it was done: ${said}` };
}

/** What a file's path may be made of: Telegram's are "voice/file_12.oga". Nothing that leads elsewhere. */
const FILE_PATH = /^(?!.*\.\.)[\w-][\w./-]*$/;
const FILE_TIMEOUT_MS = 30_000;

/**
 * A file somebody sent the bot (getFile), read into memory up to `maxBytes`.
 * The token is in this address too, so what fails leaves here as a kind and
 * nothing else, and no redirect is followed with it.
 */
export async function telegramFile(token: string, fileId: string, maxBytes: number, signal?: AbortSignal): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; kind: 'too_large' | 'failed' }> {
  const failed = { ok: false, kind: 'failed' } as const;
  const file = await telegramCall<{ file_path?: string; file_size?: number }>(token, 'getFile', { file_id: fileId }, { signal });
  if (!file.ok) return file.kind === 'refused' && /too big/i.test(file.error) ? { ok: false, kind: 'too_large' } : failed;
  const { file_path: path, file_size: size } = file.result;
  if ((size ?? 0) > maxBytes) return { ok: false, kind: 'too_large' };
  if (!path || !FILE_PATH.test(path)) return failed;
  try {
    const res = await fetch(`${env.telegramApiUrl}/file/bot${token}/${path}`, { redirect: 'error', signal: AbortSignal.any([AbortSignal.timeout(FILE_TIMEOUT_MS), ...(signal ? [signal] : [])]) });
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      return failed;
    }
    const chunks: Uint8Array[] = [];
    let read = 0;
    for await (const chunk of (res.body ?? []) as AsyncIterable<Uint8Array>) {
      read += chunk.byteLength;
      // Leaving the loop closes the connection: the rest is never read.
      if (read > maxBytes) return { ok: false, kind: 'too_large' };
      chunks.push(chunk);
    }
    return { ok: true, bytes: Buffer.concat(chunks) };
  } catch {
    return failed;
  }
}
