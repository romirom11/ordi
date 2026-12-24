/** A file read into memory from an address that must not be followed anywhere else, never one byte beyond a limit. */
export type Downloaded = { ok: true; bytes: Uint8Array; type: string } | { ok: false; kind: 'too_large' | 'failed' };

const TIMEOUT_MS = 30_000;

/** What fails leaves here as a kind and nothing else: the address or the headers may hold a token. */
export async function download(url: string, maxBytes: number, opts: { headers?: Record<string, string>; signal?: AbortSignal } = {}): Promise<Downloaded> {
  const failed = { ok: false, kind: 'failed' } as const;
  try {
    const res = await fetch(url, { headers: opts.headers, redirect: 'error', signal: AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), ...(opts.signal ? [opts.signal] : [])]) });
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
    return { ok: true, bytes: Buffer.concat(chunks), type: res.headers.get('content-type') ?? '' };
  } catch {
    return failed;
  }
}
