/** Whether a request comes from the connected Slack app (docs.slack.dev/authentication/verifying-requests-from-slack). */
import type { Context } from 'hono';
import { hmacSha256Matches } from './crypto';
import { runtimeConfig } from './runtime-config';

/** How old a signed request may be: a copy of an older one is nobody's. */
const WINDOW_SECONDS = 300;

export async function isSignedBySlack(c: Context, raw: string): Promise<boolean> {
  const secret = (await runtimeConfig()).slack?.signingSecret;
  const at = c.req.header('x-slack-request-timestamp') ?? '';
  const signature = c.req.header('x-slack-signature') ?? '';
  if (!secret || !/^\d+$/.test(at) || !signature.startsWith('v0=')) return false;
  if (Math.abs(Date.now() / 1000 - Number(at)) > WINDOW_SECONDS) return false;
  return hmacSha256Matches(secret, `v0:${at}:${raw}`, signature.slice(3));
}
