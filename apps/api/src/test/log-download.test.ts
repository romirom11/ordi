/** Fetching a job's log (plan 2026-12-24-001, U4): from real servers on this machine, so redirects, cuts and stalls are real as well. */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { openPublicUrl } from '@ordi/mcp/remote-fetch';
import { downloadLog, setLogStorage } from '../domains/reviews/log-download';

const servers: Server[] = [];
async function serve(handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
let forge: string;
let storage: string;
const seen: Array<{ at: string; auth: string | undefined }> = [];

beforeAll(async () => {
  storage = await serve((req, res) => {
    seen.push({ at: 'storage', auth: req.headers.authorization });
    switch (req.url) {
      case '/short': res.end('one\ntwo\n'); return;
      case '/large': {
        // 8 MB, a line at a time.
        const block = Array.from({ length: 1_000 }, (_, i) => `line ${i} ${'x'.repeat(70)}`).join('\n') + '\n';
        for (let i = 0; i < 100; i += 1) res.write(block);
        res.end('the very end'); return;
      }
      case '/stalls': res.write('it began\nand then'); return;
      case '/packed': res.writeHead(200, { 'content-encoding': 'gzip' }).end(gzipSync('packed\n')); return;
      case '/odd': res.writeHead(999).end('odd'); return;
      case '/onwards': res.writeHead(302, { location: `http://127.0.0.2:${new URL(storage).port}/short` }).end(); return;
      case '/one-line': res.end('x'.repeat(50_000)); return;
      case '/breaks': res.write('it began\n'); setTimeout(() => res.destroy(), 50); return;
      default: res.writeHead(403).end('expired');
    }
  });
  forge = await serve((req, res) => {
    seen.push({ at: 'forge', auth: req.headers.authorization });
    if (req.url === '/circle') { res.writeHead(302, { location: '/circle' }).end(); return; }
    if (req.url === '/nowhere') { res.writeHead(302).end(); return; }
    if (req.url?.startsWith('/to/')) { res.writeHead(302, { location: decodeURIComponent(req.url.slice(4)) }).end(); return; }
    if (req.url === '/file') { res.writeHead(302, { location: 'file:///etc/passwd' }).end(); return; }
    if (req.url === '/no') { res.writeHead(403, { 'content-type': 'application/json' }).end('{"message":"Resource not accessible by integration"}'); return; }
    if (req.url === '/busy') { res.writeHead(403, { 'retry-after': '60' }).end('{}'); return; }
    res.writeHead(302, { location: `${storage}${req.url}` }).end();
  });
});
afterAll(async () => {
  for (const s of servers) { s.closeAllConnections(); await new Promise((resolve) => { s.close(resolve); }); }
});

/** This machine is the storage here, and no public address: only this one of it is let through. */
const here = () => setLogStorage((url, init) => openPublicUrl(url, { ...init, isAllowed: (address) => address === '127.0.0.1' }));

describe('downloadLog', () => {
  beforeEach(() => { here(); seen.length = 0; });
  afterAll(() => setLogStorage(null));

  it('goes from the forge to the public internet only, by the address it connects to', async () => {
    setLogStorage(null);
    const { port } = new URL(storage);
    for (const to of [`http://127.0.0.1:${port}/short`, `http://localhost:${port}/short`, `http://[::ffff:127.0.0.1]:${port}/short`, 'http://169.254.169.254/latest/meta-data/', 'https://10.0.0.1/', 'https://[fd00:ec2::254]/']) {
      await expect(downloadLog(`${forge}/to/${encodeURIComponent(to)}`, 'x'), to).rejects.toMatchObject({ message: expect.stringContaining('not on the public internet'), retryable: false });
    }
    // The next redirect like the first.
    here();
    await expect(downloadLog(`${forge}/onwards`, 'x')).rejects.toMatchObject({ message: expect.stringContaining('not on the public internet') });
    expect(seen.filter((s) => s.at === 'storage')).toHaveLength(1);
  });

  it('reads what is stored packed, and survives an answer that is none', async () => {
    expect(await downloadLog(`${forge}/packed`, 'x')).toEqual({ text: 'packed\n', endMissing: false });
    await expect(downloadLog(`${forge}/odd`, 'x')).rejects.toThrow();
  });

  it('follows the forge to its storage and leaves the token behind', async () => {
    seen.length = 0;
    expect(await downloadLog(`${forge}/short`, 'Bearer secret')).toEqual({ text: 'one\ntwo\n', endMissing: false });
    expect(seen).toEqual([{ at: 'forge', auth: 'Bearer secret' }, { at: 'storage', auth: undefined }]);
  });

  it('keeps the end of a large one, from a whole line on', async () => {
    const { text, endMissing } = await downloadLog(`${forge}/large`, 'x', { keepBytes: 10_000 });
    expect(endMissing).toBe(false);
    expect(text.length).toBeLessThanOrEqual(10_000);
    expect(text.length).toBeGreaterThan(9_000);
    expect(text).toMatch(/^line \d+ x{70}\n/);
    expect(text.endsWith('the very end')).toBe(true);
  });

  it('stops at its limits and says that the end is missing', async () => {
    const large = await downloadLog(`${forge}/large`, 'x', { keepBytes: 10_000, maxBytes: 1_000_000 });
    expect(large.endMissing).toBe(true);
    expect(large.text).not.toContain('the very end');
    // Half a line can be half a secret, which nothing would recognise: neither end of what is kept is one.
    expect(large.text).toMatch(/\n$/);
    expect(await downloadLog(`${forge}/stalls`, 'x', { maxMs: 300 })).toEqual({ text: 'it began\n', endMissing: true });
    expect(await downloadLog(`${forge}/one-line`, 'x', { keepBytes: 10_000 })).toEqual({ text: '', endMissing: false });
    expect(await downloadLog(`${forge}/breaks`, 'x')).toEqual({ text: 'it began\n', endMissing: true });
  });

  it('tells a refusal from a moment\'s trouble', async () => {
    await expect(downloadLog(`${forge}/no`, 'x')).rejects.toMatchObject({ status: 403, refused: true });
    for (const again of ['busy', 'expired-link']) await expect(downloadLog(`${forge}/${again}`, 'x'), again).rejects.toMatchObject({ status: 403, retryable: true });
    for (const no of ['circle', 'nowhere', 'file']) await expect(downloadLog(`${forge}/${no}`, 'x'), no).rejects.toMatchObject({ retryable: false });
  });
});
