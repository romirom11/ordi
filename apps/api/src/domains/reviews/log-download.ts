/**
 * The log of a failed job, fetched from the forge (plan 2026-12-24-001, U4).
 * Both forges answer with a link to a storage host that lives a minute. The
 * connection's token goes to the forge alone, so redirects are followed here
 * by hand, and only to the public internet: where a redirect leads is not ours
 * to know, and the API stands next to things nobody outside may reach. A log
 * can be any size: only its last part is kept in memory, and reading stops at
 * a limit of bytes and of time.
 */
import { BlockedUrlError, openPublicUrl } from '@ordi/mcp/remote-fetch';
import { ForgeError, forgeError, statusError } from './forge';

/** How much of a log's end is kept: far more than a brief carries, so that the first error is likely in it. */
const KEEP_BYTES = 512 * 1024;
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_MS = 40_000;
const REDIRECTS = 3;

export interface DownloadedLog { text: string; /** It went on past what is read here. */ endMissing: boolean }

export interface DownloadLimits { keepBytes?: number; maxBytes?: number; maxMs?: number }

type OpenStorage = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>;
let openStorage: OpenStorage = openPublicUrl;
/** Tests have their storage on this machine, or none at all. */
export function setLogStorage(open: OpenStorage | null): void {
  openStorage = open ?? openPublicUrl;
}

export async function downloadLog(url: string, authorization: string, limits: DownloadLimits = {}): Promise<DownloadedLog> {
  const signal = AbortSignal.timeout(limits.maxMs ?? MAX_MS);
  let target = new URL(url);
  let headers: Record<string, string> = { Authorization: authorization, 'User-Agent': 'ordi' };
  for (let hop = 0; hop <= REDIRECTS; hop += 1) {
    let res: Response;
    try {
      // The forge is where an admin said it is, on a private network too. Everything after it is checked.
      res = hop ? await openStorage(target.href, { headers, signal }) : await fetch(target.href, { headers, redirect: 'manual', signal });
    } catch (e) {
      if (e instanceof BlockedUrlError) throw new ForgeError('The forge sent an address for the log that is not on the public internet', null, false);
      throw forgeError(e);
    }
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      await res.body?.cancel().catch(() => {});
      const next = location && URL.canParse(location, target.href) ? new URL(location, target.href) : null;
      // Never from https to something that can be read on the way.
      if (!next || (next.protocol !== 'https:' && next.protocol !== target.protocol)) throw new ForgeError('The forge sent an address for the log that cannot be used', res.status, false);
      target = next;
      headers = { 'User-Agent': 'ordi' };
      continue;
    }
    // Past the forge it is the link that failed, and another try gets a new one.
    if (!res.ok && hop) {
      await res.body?.cancel().catch(() => {});
      throw new ForgeError(`The log's storage answered ${res.status}`, res.status, true);
    }
    if (!res.ok) throw await statusError(res, 'the log');
    return lastPart(res, limits);
  }
  throw new ForgeError('The forge sent the log around in circles', null, false);
}

async function lastPart(res: Response, limits: DownloadLimits): Promise<DownloadedLog> {
  const keep = limits.keepBytes ?? KEEP_BYTES;
  const reader = res.body?.getReader();
  if (!reader) return { text: '', endMissing: false };
  let chunks: Uint8Array[] = [];
  let held = 0;
  let read = 0;
  let endMissing = false;
  for (;;) {
    let part: Awaited<ReturnType<typeof reader.read>>;
    try {
      part = await reader.read();
    } catch (e) {
      // Out of time, or cut off: what has come is worth reading.
      if (!read) throw forgeError(e);
      endMissing = true;
      break;
    }
    if (part.done) break;
    chunks.push(part.value);
    held += part.value.length;
    read += part.value.length;
    while (chunks.length > 1 && held - chunks[0]!.length >= keep) held -= chunks.shift()!.length;
    if (read >= (limits.maxBytes ?? MAX_BYTES)) {
      endMissing = true;
      await reader.cancel().catch(() => {});
      break;
    }
  }
  let bytes = Buffer.concat(chunks);
  chunks = [];
  if (read > keep) {
    bytes = bytes.subarray(Math.max(0, bytes.length - keep));
    // The first line is half a line, and may be half a secret, which nobody would recognise.
    const start = bytes.indexOf(10);
    bytes = bytes.subarray(start < 0 ? bytes.length : start + 1);
  }
  // So may the last one be, when reading stopped in the middle.
  if (endMissing) bytes = bytes.subarray(0, bytes.lastIndexOf(10) + 1);
  return { text: bytes.toString('utf8'), endMissing };
}
