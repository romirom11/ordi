/**
 * One call to Slack's Web API (docs.slack.dev/apis/web-api), for what the
 * assistant says there.
 *
 * As with Telegram (telegram-api.ts), a call counts as not done only when
 * Slack says so or when no connection was made. Slack's own failures may have
 * done it: their docs say "it's possible some aspect of the operation
 * succeeded", so they are unknown.
 */
import { env } from '../env';
import { download } from './download';
import { neverConnected, withoutToken } from './telegram-api';

export type SlackFailure =
  /** Slack turned it down; `error` is its code ("channel_not_found"), `retryAfter` its wait when it was too much at once. */
  | { ok: false; kind: 'refused'; error: string; retryAfter: number | null }
  /** No connection was made, so nothing was done. */
  | { ok: false; kind: 'not_connected'; error: string }
  /** The connection broke, or Slack failed: it may have been done. */
  | { ok: false; kind: 'unknown'; error: string };
/** `scopes`: what the token holds now; null when Slack did not say. */
export type SlackResult<T> = { ok: true; result: T; scopes: string[] | null } | SlackFailure;

const MAYBE_DONE = new Set(['fatal_error', 'internal_error', 'request_timeout', 'service_unavailable']);
/** The token itself is no longer taken. */
const TOKEN_DEAD = new Set(['invalid_auth', 'not_authed', 'account_inactive', 'token_revoked', 'token_expired']);
export const isTokenDead = (f: SlackFailure): boolean => f.kind === 'refused' && TOKEN_DEAD.has(f.error);

/** `form`: for the methods that read no JSON. */
export async function slackCall<T extends object>(token: string, method: string, body: Record<string, unknown> = {}, opts: { timeoutMs?: number; form?: boolean } = {}): Promise<SlackResult<T>> {
  let res: Response;
  let answer: ({ ok?: boolean; error?: string } & T) | null;
  try {
    res = await fetch(`${env.slackApiUrl}/${method}`, {
      method: 'POST',
      headers: { 'content-type': opts.form ? 'application/x-www-form-urlencoded' : 'application/json; charset=utf-8', authorization: `Bearer ${token}` },
      body: opts.form ? new URLSearchParams(Object.fromEntries(Object.entries(body).map(([k, v]) => [k, String(v)]))).toString() : JSON.stringify(body),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000), redirect: 'error',
    });
    answer = await res.json().catch(() => null) as typeof answer;
  } catch (e) {
    if (neverConnected(e)) return { ok: false, kind: 'not_connected', error: 'Slack could not be reached' };
    return { ok: false, kind: 'unknown', error: 'The connection to Slack broke before it answered' };
  }
  if (answer?.ok === true) {
    const scopes = res.headers.get('x-oauth-scopes');
    return { ok: true, result: answer, scopes: scopes === null ? null : scopes.split(',').map((s) => s.trim()).filter(Boolean) };
  }
  const error = withoutToken(answer?.error ?? `HTTP ${res.status}`, token).slice(0, 200);
  if (res.status === 429 || error === 'ratelimited' || error === 'rate_limited') return { ok: false, kind: 'refused', error: 'ratelimited', retryAfter: Number(res.headers.get('retry-after')) || 30 };
  if (answer?.ok === false && res.status < 500 && !MAYBE_DONE.has(error)) return { ok: false, kind: 'refused', error, retryAfter: null };
  return { ok: false, kind: 'unknown', error: `Slack answered with an error that does not say whether it was done: ${error}` };
}

/** Where Slack keeps the files, and the stand-in of a test its own. The token goes nowhere else. */
const isFileAddress = (url: URL): boolean => (env.slackApiUrl.startsWith('https://slack.com/') ? url.origin === 'https://files.slack.com' : url.origin === new URL(env.slackApiUrl).origin);

/** A file somebody sent the app (files.info), read into memory up to `maxBytes`. Needs files:read. */
export async function slackFile(token: string, id: string, maxBytes: number, signal?: AbortSignal): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; kind: 'too_large' | 'failed' }> {
  const failed = { ok: false, kind: 'failed' } as const;
  const info = await slackCall<{ file?: { is_external?: boolean; size?: number; url_private_download?: string; url_private?: string } }>(token, 'files.info', { file: id }, { form: true });
  if (!info.ok) return failed;
  const { file } = info.result;
  if ((file?.size ?? 0) > maxBytes) return { ok: false, kind: 'too_large' };
  const url = URL.parse(file?.url_private_download ?? file?.url_private ?? '');
  // A remote file's address is whatever the app that shared it chose.
  if (!url || file?.is_external || !isFileAddress(url)) return failed;
  const got = await download(url.href, maxBytes, { headers: { authorization: `Bearer ${token}` }, signal });
  if (!got.ok) return got;
  // Without the right to the file Slack answers with its sign-in page, as if all were well.
  return /^text\/html/i.test(got.type) ? failed : { ok: true, bytes: got.bytes };
}
