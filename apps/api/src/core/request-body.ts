/**
 * Looking into a request's body before the route reads it: read once, and the
 * request rebuilt around the same bytes. Never a clone(), of a request or of
 * a response: on Node 22 the garbage collector can take the body away from
 * the original (up to 22.20 at any time, later when it was wrapped again).
 */
import type { Context } from 'hono';
import type { AppEnv } from '../context';

export async function peekBody(c: Context<AppEnv>): Promise<Uint8Array<ArrayBuffer>> {
  if (!c.req.raw.body) return new Uint8Array();
  const bytes = new Uint8Array(await c.req.raw.arrayBuffer());
  c.req.raw = new Request(c.req.raw.url, { method: c.req.raw.method, headers: c.req.raw.headers, body: bytes });
  return bytes;
}

/** The route reads this instead of what was sent. */
export function replaceBody(c: Context<AppEnv>, body: string): void {
  const headers = new Headers(c.req.raw.headers);
  headers.delete('content-length');
  c.req.raw = new Request(c.req.raw.url, { method: c.req.raw.method, headers, body });
}
