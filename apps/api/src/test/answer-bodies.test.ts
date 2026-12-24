/**
 * A request and an answer keep their body until it is read. On Node 22 one
 * that was cloned can lose it to the garbage collector: up to 22.20 at any
 * time, also through ordi's server; later once it is wrapped again, as cors()
 * does with an answer to add a header, and then only for what calls the app
 * directly, as these tests do ("Body has already been read").
 */
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { AppEnv } from '../context';
import { agentRunReads } from '../core/agent-run-reads';
import { fileLinks } from '../core/file-links';
import { app, reqAs, resetDb, seedRolesAndUsers } from './helpers';

setFlagsFromString('--expose_gc');
const gc = runInNewContext('gc') as () => void;

let cookie: string;
const url = (path: string) => `/api/v1${path}`;
const ANSWERS: Record<string, () => Response | Promise<Response>> = {
  'a list': () => app.request(url('/projects'), { headers: { cookie } }),
  'a refusal': () => app.request(url('/projects')),
  'a save': () => app.request(url('/expense-categories'), { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{"name":"Travel"}' }),
  'a refused save': () => app.request(url('/expense-categories'), { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' }),
  'a csv': () => app.request(url('/export/companies.csv'), { headers: { cookie } }),
};

beforeAll(async () => {
  await resetDb();
  cookie = (await seedRolesAndUsers()).owner!.cookie;
  expect((await reqAs(cookie).post('/companies', { name: 'Їжак & Co' })).status).toBe(201);
});
afterEach(() => { vi.restoreAllMocks(); });

describe('the body of an answer', () => {
  // Fails with a clone() on Node 22, which CI and the Docker image run; Node 24 does not have the bug.
  it.each(Object.keys(ANSWERS))('is there after a garbage collection: %s', async (name) => {
    const held: Response[] = [];
    for (let i = 0; i < 10; i++) held.push(await ANSWERS[name]!());
    for (let i = 0; i < 4; i++) { gc(); await new Promise((r) => setTimeout(r, 5)); }
    for (const res of held) expect((await res.text()).length).toBeGreaterThan(10);
  });

  it.each(Object.keys(ANSWERS))('is never cloned, on any Node: %s', async (name) => {
    const clones = [vi.spyOn(Response.prototype, 'clone'), vi.spyOn(Request.prototype, 'clone')];
    await (await ANSWERS[name]!()).text();
    for (const clone of clones) expect(clone).not.toHaveBeenCalled();
  });

  it('goes out as the route wrote it, the byte-order mark, status and headers included', async () => {
    const res = await ANSWERS['a csv']!();
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(new TextDecoder().decode(bytes)).toContain('Їжак & Co');
    expect([res.status, res.headers.get('content-type'), res.headers.get('content-disposition')]).toEqual([200, 'text/csv; charset=utf-8', 'attachment; filename="companies.csv"']);
    expect(res.headers.get('vary')).toBe('Origin');
  });
});

describe('the body of a request that was looked into', () => {
  /** The checks as the app mounts them for an agent in a messenger, a garbage collection, and a route that answers what it read. */
  const checked = new Hono<AppEnv>();
  checked.use('*', async (c, next) => { c.set('actor', { restriction: 'messenger' } as any); await next(); });
  checked.use('*', agentRunReads);
  checked.use('*', fileLinks);
  checked.use('*', async (_c, next) => { for (let i = 0; i < 3; i++) { gc(); await new Promise((r) => setTimeout(r, 2)); } await next(); });
  checked.post('/bytes', async (c) => c.body(await c.req.arrayBuffer(), 200, { 'content-type': 'application/octet-stream' }));
  checked.post('/form', async (c) => { const f = (await c.req.formData()).get('file') as File; return c.json({ name: f.name, size: f.size }); });
  checked.delete('/none', async (c) => c.json({ read: await c.req.text() }));

  it('reaches the route whole, after a garbage collection and never cloned', async () => {
    const clone = vi.spyOn(Request.prototype, 'clone');
    for (const [type, sent] of [['application/json', '{ "a": "Їжак" }'], ['text/plain', 'plain'], ['application/octet-stream', new Uint8Array([0xff, 0xfe, 0, 7])]] as const) {
      const res = await checked.request('/bytes', { method: 'POST', headers: { 'content-type': type }, body: sent });
      expect(new Uint8Array(await res.arrayBuffer()), type).toEqual(typeof sent === 'string' ? new TextEncoder().encode(sent) : sent);
    }
    const form = new FormData();
    form.append('file', new File([new Uint8Array(5)], 'five.bin'));
    expect(await (await checked.request('/form', { method: 'POST', body: form })).json()).toEqual({ name: 'five.bin', size: 5 });
    expect(await (await checked.request('/none', { method: 'DELETE' })).json()).toEqual({ read: '' });
    expect(clone).not.toHaveBeenCalled();
  });
});
