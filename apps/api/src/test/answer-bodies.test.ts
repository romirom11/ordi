/**
 * An answer keeps its body until it is read. On Node 22 a response that was
 * cloned and then wrapped again (cors() does that to add a header) lost it to
 * the garbage collector. ordi's own server happens to keep the wrapped one
 * alive; what calls the app directly, as these tests do, read "Body has
 * already been read" now and then.
 */
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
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
  // Fails without the fix on Node 22, which CI and the Docker image run; Node 24 does not have the bug.
  it.each(Object.keys(ANSWERS))('is there after a garbage collection: %s', async (name) => {
    const held: Response[] = [];
    for (let i = 0; i < 10; i++) held.push(await ANSWERS[name]!());
    for (let i = 0; i < 4; i++) { gc(); await new Promise((r) => setTimeout(r, 5)); }
    for (const res of held) expect((await res.text()).length).toBeGreaterThan(10);
  });

  it.each(Object.keys(ANSWERS))('is never cloned, on any Node: %s', async (name) => {
    const clone = vi.spyOn(Response.prototype, 'clone');
    await (await ANSWERS[name]!()).text();
    expect(clone).not.toHaveBeenCalled();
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
