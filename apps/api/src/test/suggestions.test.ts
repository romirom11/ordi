/**
 * The suggestions engine and its first check (plan 2026-12-24-003). Two parts:
 * the engine against checks made up here, so its rules are tested apart from
 * any one kind; then deal_won_no_project from a won deal to a linked project.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import { createServer, type Server } from 'node:http';
import { serve, type ServerType } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { getDb, schema, and, eq, inArray, sql } from '@ordi/db';
import type { SuggestionList, SuggestionView } from '@ordi/shared';
import { ulid } from 'ulid';
import { env } from '../env';
import { defineCheck, type Match, type SuggestionCheck, type ToolAction } from '../domains/suggestions/check';
import { CHECKS } from '../domains/suggestions/checks';
import { dealWonNoProject } from '../domains/suggestions/checks/deal-won-no-project';
import { flushNoticed, givePlaces, noticeEvent, runCheckPass, runSuggestions as runAt } from '../domains/suggestions/engine';
import { approveProposal, OUTCOME_UNKNOWN } from '../domains/agents/proposals';
import { agentActor } from '../domains/agents/run-service';
import { app, json, reqAs, resetDb, seedRolesAndUsers } from './helpers';

const { suggestions, users: usersTable } = schema;
const REAL = [...CHECKS];

/** Wednesday, 10:00 UTC. Users here live in UTC. */
const WED = new Date('2026-12-23T10:00:00Z');
const at = (iso: string) => new Date(iso);
const DAY = 86_400_000;
/** The hourly run at that moment. What a person does next is of that moment too: changing the settings gives out places by the clock. */
const runSuggestions = (now: Date) => { vi.setSystemTime(now); return runAt(now); };

let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;
let http: ServerType;
const savedPort = env.port;
const db = () => getDb().db;
const as = (role: string) => reqAs(users[role]!.cookie);
const idOf = (role: string) => users[role]!.userId;

beforeEach(() => { vi.setSystemTime(WED); });

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: WED });
  http = serve({ fetch: app.fetch, port: 0 });
  await new Promise<void>((resolve) => (http.listening ? resolve() : http.once('listening', () => resolve())));
  env.port = (http.address() as AddressInfo).port;
});

afterAll(async () => {
  vi.useRealTimers();
  env.port = savedPort;
  CHECKS.splice(0, CHECKS.length, ...REAL);
  await setWorkspace({});
  await new Promise<void>((resolve) => http.close(() => resolve()));
});

/** workspace_settings survives resetDb. */
async function setWorkspace(stored: Record<string, unknown>) {
  await db().execute(sql`insert into workspace_settings (id) values ('workspace') on conflict do nothing`);
  await db().update(schema.workspaceSettings).set({ suggestionSettings: stored, workingDays: [1, 2, 3, 4, 5] }).where(eq(schema.workspaceSettings.id, 'workspace'));
}

const mine = async (role = 'owner'): Promise<SuggestionList> => json(as(role).get('/suggestions'));
const rowsOf = (kind: string) => db().select().from(suggestions).where(eq(suggestions.kind, kind)).orderBy(suggestions.createdAt, suggestions.id);
/** What the card sends: its first action, as it was read. */
/** Its first action that does something; a link is only opened. */
const run = (s: SuggestionView, over: Record<string, unknown> = {}) => { const a = s.actions.find((x) => x.tool)!; return { action: a.id, rev: a.rev, ...over }; };
const code = async (res: Response | Promise<Response>) => (await json(res)).error.code;

/** Calls an MCP tool over the hosted endpoint with a token. */
async function mcp(token: string, name: string, args: Record<string, unknown> = {}) {
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${env.port}/api/v1/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  try {
    const res = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: { text: string }[] };
    const text = res.content[0]!.text;
    return { ok: res.isError !== true, text, body: res.isError ? null : JSON.parse(text) };
  } finally { await client.close(); }
}

const tokenOf = async (role: string, input: Record<string, unknown>): Promise<string> =>
  (await json(as(role).post('/auth/tokens', { name: 't', ...input }))).token;

/* ─────────────────────────── The engine, with checks made up here ─────────────────────────── */

interface FakeFacts { name: string; key?: string }
const world = new Map<string, Match<FakeFacts>[]>();
const queries = new Map<string, number>();
let broken: string | null = null;

/** Finds what `world` holds; accepting creates a project named after it. */
const fake = (kind: string): SuggestionCheck => defineCheck<FakeFacts>({
  kind, modules: ['crm'], permissions: ['projects.create'],
  label: { en: `Kind ${kind}`, uk: `Вид ${kind}` }, hint: { en: 'When it is so.', uk: 'Коли так.' },
  events: { 'project.created': (e) => [e.aggregateId] },
  async find({ subjectIds }) {
    queries.set(kind, (queries.get(kind) ?? 0) + 1);
    if (broken === kind) throw new Error('the query failed');
    return (world.get(kind) ?? []).filter((m) => !subjectIds || subjectIds.includes(m.subjectId));
  },
  describe: (f, ctx) => ({
    title: ctx.locale === 'uk' ? `Щось про ${f.name}` : `Something about ${f.name}`,
    href: '/x', reasons: [{ text: f.name }],
    actions: [
      {
        id: 'make', label: 'Make it', tool: 'create_project',
        fields: [{ key: 'name', kind: 'text', label: 'Name', value: f.name }, { key: 'note', kind: 'long_text', label: 'Note', value: '', optional: true }],
        args: (v) => ({ name: v.name, key: f.key ?? 'FAKE', ...(v.note ? { description: v.note } : {}) }),
        done: (r) => ({ text: `Made ${r.project.key}`, href: `/projects/${r.project.id}` }),
      },
      { id: 'look', label: 'Look', href: '/x' },
    ],
  }),
});

const match = (id: string, over: Partial<Match<FakeFacts>> = {}): Match<FakeFacts> =>
  ({ subjectType: 'thing', subjectId: id, people: [idOf('owner')], facts: { name: id }, fingerprint: 'v1', score: 50, ...over });

async function start(...kinds: string[]) {
  await resetDb();
  users = await seedRolesAndUsers();
  // The clock goes on by days in some tests; nobody is signed out by it.
  await db().update(schema.sessions).set({ expiresAt: new Date('2099-01-01T00:00:00Z') });
  await setWorkspace({});
  world.clear(); queries.clear(); broken = null;
  CHECKS.splice(0, CHECKS.length, ...kinds.map(fake));
  // create_project takes the default type when it is given none: one that needs no client.
  const type = await typeId();
  await db().update(schema.projectTypes).set({ isDefault: sql`${schema.projectTypes.id} = ${type}` });
}

describe('a pass', () => {
  beforeEach(() => start('a'));

  it('stores one suggestion however often it runs, and keeps its facts current', async () => {
    world.set('a', [match('one')]);
    await runSuggestions(WED);
    await runSuggestions(WED);
    await Promise.all([runCheckPass(CHECKS[0]!, { now: WED }), runCheckPass(CHECKS[0]!, { now: WED })]);
    expect(await rowsOf('a')).toHaveLength(1);

    world.set('a', [match('one', { facts: { name: 'renamed' }, score: 70 })]);
    await runSuggestions(WED);
    const [row] = await rowsOf('a');
    expect(row).toMatchObject({ facts: { name: 'renamed' }, score: 70, status: 'open' });
  });

  it('closes what is no longer true, a snoozed one too, and starts afresh when it is true again', async () => {
    world.set('a', [match('one'), match('two')]);
    await runSuggestions(WED);
    const [one] = (await mine()).today.filter((s) => s.title.includes('one'));
    await as('owner').post(`/suggestions/${one!.id}/snooze`, { until: 'next_week' });

    world.set('a', []);
    await runSuggestions(WED);
    expect((await rowsOf('a')).map((r) => r.status)).toEqual(['resolved', 'resolved']);

    world.set('a', [match('one')]);
    await runSuggestions(WED);
    expect((await rowsOf('a')).map((r) => r.status).sort()).toEqual(['open', 'resolved', 'resolved']);
  });

  it('a pass over some subjects leaves the others alone', async () => {
    world.set('a', [match('one'), match('two')]);
    await runSuggestions(WED);
    world.set('a', []);
    await runCheckPass(CHECKS[0]!, { now: WED, subjectIds: ['one'] });
    expect((await rowsOf('a')).map((r) => [r.subjectId, r.status]).sort()).toEqual([['one', 'resolved'], ['two', 'open']]);
  });

  it('a check that throws closes nothing, stores nothing and does not stop the next one', async () => {
    CHECKS.push(fake('b'));
    world.set('a', [match('one')]);
    await runSuggestions(WED);
    broken = 'a';
    world.set('b', [match('other')]);
    await runSuggestions(WED);
    expect((await rowsOf('a')).map((r) => r.status)).toEqual(['open']);
    expect(await rowsOf('b')).toHaveLength(1);
    // Nor does it hide what the person already has.
    expect((await mine()).today.map((s) => s.title).sort()).toEqual(['Something about one', 'Something about other']);
  });

  it('what was dismissed or accepted stays silent until its fingerprint changes', async () => {
    world.set('a', [match('no'), match('yes', { facts: { name: 'yes', key: 'YES' } })]);
    await runSuggestions(WED);
    const { today } = await mine();
    const of = (name: string) => today.find((s) => s.title.endsWith(name))!;
    expect((await as('owner').post(`/suggestions/${of('no').id}/dismiss`)).status).toBe(200);
    expect((await json(as('owner').post(`/suggestions/${of('yes').id}/accept`, run(of('yes'))))).status).toBe('accepted');

    await runSuggestions(new Date(WED.getTime() + DAY));
    expect((await rowsOf('a')).map((r) => r.status).sort()).toEqual(['accepted', 'dismissed']);

    world.set('a', [match('no', { fingerprint: 'v2' }), match('yes', { fingerprint: 'v2', facts: { name: 'yes', key: 'YES' } })]);
    await runSuggestions(new Date(WED.getTime() + DAY));
    expect((await rowsOf('a')).map((r) => r.status).sort()).toEqual(['accepted', 'dismissed', 'open', 'open']);
  });

  it('goes to the first person who is active, a person and has the access, and follows a new owner', async () => {
    await db().update(usersTable).set({ isActive: false }).where(eq(usersTable.id, idOf('manager')));
    // sales may not create projects; an agent never gets one.
    await db().update(usersTable).set({ actorType: 'agent' }).where(eq(usersTable.id, idOf('finance')));
    world.set('a', [match('one', { people: [null, idOf('manager'), idOf('finance'), idOf('sales'), idOf('admin'), idOf('owner')] })]);
    await runSuggestions(WED);
    expect((await rowsOf('a')).map((r) => r.userId)).toEqual([idOf('admin')]);
    expect((await mine('owner')).today).toHaveLength(0);

    world.set('a', [match('one', { people: [idOf('owner')] })]);
    await runSuggestions(WED);
    expect((await mine('admin')).today).toHaveLength(0);
    expect((await mine('owner')).today).toHaveLength(1);
    expect(await rowsOf('a')).toHaveLength(1);

    world.set('a', [match('one', { people: [idOf('sales')] })]);
    await runSuggestions(WED);
    expect((await rowsOf('a')).map((r) => r.status)).toEqual(['resolved']);
  });

  it('an event looks at its subject shortly after, and one no check names does nothing', async () => {
    world.set('a', [match('one'), match('two')]);
    noticeEvent({ id: 'e1', type: 'task.created', aggregateId: 'one', payload: {} } as any);
    await flushNoticed(WED);
    expect(await rowsOf('a')).toHaveLength(0);
    noticeEvent({ id: 'e2', type: 'project.created', aggregateId: 'one', payload: {} } as any);
    await flushNoticed(WED);
    expect((await rowsOf('a')).map((r) => r.subjectId)).toEqual(['one']);
    expect((await mine()).today).toHaveLength(1);
  });
});

describe('places', () => {
  beforeEach(() => start('a', 'b', 'c'));

  const shown = async () => (await mine()).today.map((s) => s.title.replace('Something about ', ''));
  /** Ten at once, as on a first morning. */
  const ten = () => {
    world.set('a', [1, 2, 3, 4].map((n) => match(`a${n}`, { score: 90 - n })));
    world.set('b', [1, 2, 3].map((n) => match(`b${n}`, { score: 60 - n })));
    world.set('c', [1, 2, 3].map((n) => match(`c${n}`, { score: 30 - n })));
  };

  it('three a day, the weightiest first, at most two of a kind; the rest wait under More with their count', async () => {
    ten();
    await runSuggestions(WED);
    expect(await shown()).toEqual(['a1', 'a2', 'b1']);
    const list = await mine();
    expect(list).toMatchObject({ enabled: true, moreTotal: 7, unseen: 3 });
    expect(list.more.map((s) => s.title)).toContain('Something about c3');
    expect(list.more.every((s) => !s.today)).toBe(true);
  });

  it('a decided one keeps its place: clearing the list does not refill it until tomorrow', async () => {
    ten();
    await runSuggestions(WED);
    for (const s of (await mine()).today) await as('owner').post(`/suggestions/${s.id}/dismiss`);
    await runSuggestions(new Date(WED.getTime() + 3600_000));
    expect(await shown()).toEqual([]);
    expect((await mine()).moreTotal).toBe(7);
    await runSuggestions(new Date(WED.getTime() + DAY));
    expect(await shown()).toEqual(['a3', 'a4', 'b2']);
  });

  it('one that closed by itself unseen gives its place back; a seen one does not', async () => {
    ten();
    await runSuggestions(WED);
    const [a1, a2] = (await mine()).today;
    await as('owner').post('/suggestions/seen', { ids: [a2!.id] });
    world.set('a', (world.get('a') ?? []).filter((m) => m.subjectId !== 'a1' && m.subjectId !== 'a2'));
    await runSuggestions(new Date(WED.getTime() + 3600_000));
    // a1's place, and its share of the kind, are free: a3 has them. a2 was seen, so its place is spent.
    expect(await shown()).toEqual(['a3', 'b1']);
    expect(a1!.title).toContain('a1');
  });

  it('one left undecided gives way after a few days', async () => {
    world.set('a', [match('old', { score: 80 })]);
    for (let d = 0; d < 3; d++) await runSuggestions(new Date(at('2026-12-21T10:00:00Z').getTime() + d * DAY));
    await as('owner').patch('/suggestions/settings', { dailyLimit: 1 });
    world.set('b', [match('new', { score: 50 })]);
    await runSuggestions(at('2026-12-24T10:00:00Z'));
    expect(await shown()).toEqual(['new']);
  });

  it('nobody is told before their hours or on a day off; Friday\'s stay through the weekend', async () => {
    world.set('a', [match('one')]);
    await runSuggestions(at('2026-12-25T07:30:00Z')); // Friday, before 9
    expect(await mine()).toMatchObject({ today: [], more: [], unseen: 0 });
    await runSuggestions(at('2026-12-25T09:10:00Z'));
    expect(await shown()).toEqual(['one']);

    world.set('b', [match('late')]);
    await runSuggestions(at('2026-12-25T18:30:00Z')); // after 18
    await runSuggestions(at('2026-12-26T11:00:00Z')); // Saturday
    const weekend = await mine();
    expect(weekend.today.map((s) => s.title)).toEqual(['Something about one']);
    expect(weekend.moreTotal).toBe(0);
    await runSuggestions(at('2026-12-28T09:05:00Z')); // Monday
    expect((await shown()).sort()).toEqual(['late', 'one']);
  });

  it('counts the person\'s own hours in their own time zone, and their own limit', async () => {
    await db().update(usersTable).set({ timezone: 'America/New_York' }).where(eq(usersTable.id, idOf('owner')));
    ten();
    await runSuggestions(WED); // 5:00 there
    expect(await shown()).toEqual([]);
    expect((await as('owner').patch('/suggestions/settings', { dailyLimit: 5 })).status).toBe(200);
    await runSuggestions(at('2026-12-23T15:00:00Z')); // 10:00 there
    expect(await shown()).toHaveLength(5);
    expect((await as('owner').patch('/suggestions/settings', { fromHour: 18, toHour: 9 })).status).toBe(400);
  });

  it('switches: a kind off for the person, a kind off for the workspace, all of it off', async () => {
    ten();
    await runSuggestions(WED);
    await as('owner').patch('/suggestions/settings', { kinds: { a: false } });
    expect(await shown()).toEqual(['b1']);
    await as('owner').patch('/suggestions/settings/workspace', { kinds: { b: false } });
    expect(await shown()).toEqual([]);
    expect((await mine()).moreTotal).toBe(3);

    const kinds = (await json(as('owner').get('/suggestions/kinds'))).data;
    expect(kinds).toEqual([
      expect.objectContaining({ kind: 'a', enabled: false, workspaceEnabled: true }),
      expect.objectContaining({ kind: 'b', enabled: true, workspaceEnabled: false }),
      expect.objectContaining({ kind: 'c', enabled: true, workspaceEnabled: true }),
    ]);
    // A role that could never get one is not offered its switch; settings of the workspace need the permission.
    expect((await json(as('sales').get('/suggestions/kinds'))).data).toEqual([]);
    expect((await as('sales').get('/suggestions/kinds?scope=workspace')).status).toBe(403);
    expect((await as('sales').patch('/suggestions/settings/workspace', { enabled: false })).status).toBe(403);
    expect((await as('owner').patch('/suggestions/settings', { kinds: { nothing: false } })).status).toBe(400);

    await as('owner').patch('/suggestions/settings', { enabled: false });
    expect(await mine()).toEqual({ enabled: false, today: [], more: [], moreTotal: 0, unseen: 0 });
  });

  it('later: gone until that morning, then back with a place; undo brings it back at once', async () => {
    ten();
    await runSuggestions(WED);
    const a1 = (await mine()).today[0]!;
    const put = await json(as('owner').post(`/suggestions/${a1.id}/snooze`, { until: 'tomorrow' }));
    expect(put).toMatchObject({ status: 'snoozed', canUndo: true });
    expect(await shown()).toEqual(['a2', 'b1']);
    const back = await json(as('owner').post(`/suggestions/${a1.id}/reopen`));
    expect(back).toMatchObject({ status: 'open', today: true });
    expect(await shown()).toEqual(['a1', 'a2', 'b1']);

    // c1 waits under More; asked for on a day, it comes before what weighs more.
    const c1 = (await mine()).more.find((s) => s.title.endsWith('c1'))!;
    await as('owner').post(`/suggestions/${c1.id}/snooze`, { until: 'tomorrow' });
    await db().update(suggestions).set({ snoozedUntil: at('2026-12-24T00:00:00Z') }).where(eq(suggestions.id, c1.id));
    await runSuggestions(at('2026-12-23T17:00:00Z'));
    expect((await mine()).more.some((s) => s.id === c1.id)).toBe(false);
    await runSuggestions(at('2026-12-24T09:05:00Z'));
    expect(await shown()).toContain('c1');
  });

  it('seen ones leave the Inbox\'s number, the card stays', async () => {
    ten();
    await runSuggestions(WED);
    const count = async () => json(as('owner').get('/inbox/count'));
    expect(await count()).toMatchObject({ suggestions: 3, total: 3 });
    const { today } = await mine();
    await as('owner').post('/suggestions/seen', { ids: today.slice(0, 2).map((s) => s.id) });
    expect(await count()).toMatchObject({ suggestions: 1, total: 1 });
    expect(await shown()).toHaveLength(3);
    // Somebody else's ids change nothing.
    await as('admin').post('/suggestions/seen', { ids: [today[2]!.id] });
    expect(await count()).toMatchObject({ suggestions: 1 });
  });

  it('the number is counted without running a check, and follows a closed one once a pass or the list has found it', async () => {
    ten();
    await runSuggestions(WED);
    queries.clear();
    world.set('a', []);
    const count = async () => (await json(as('owner').get('/inbox/count'))).suggestions;
    expect(await count()).toBe(3);
    expect(queries.size).toBe(0);
    noticeEvent({ id: 'e1', type: 'project.created', aggregateId: 'a1', payload: {} } as any);
    await flushNoticed(WED);
    const left = await count();
    expect((await rowsOf('a')).find((r) => r.subjectId === 'a1')!.status).toBe('resolved');
    await mine();
    expect(await count()).toBeLessThan(left);
    // Switched off, nothing of the kind counts.
    await as('owner').patch('/suggestions/settings', { enabled: false });
    expect(await count()).toBe(0);
  });

  it('a list costs one query per kind, however many suggestions there are', async () => {
    ten();
    await runSuggestions(WED);
    queries.clear();
    await mine();
    expect([...queries.values()]).toEqual([1, 1, 1]);
  });
});

describe('who may read and accept', () => {
  beforeEach(() => start('a'));

  it('is one person\'s own: nobody else reads or decides it', async () => {
    world.set('a', [match('one')]);
    await runSuggestions(WED);
    const [row] = await rowsOf('a');
    for (const [method, path] of [['get', ''], ['post', '/accept'], ['post', '/dismiss'], ['post', '/snooze']] as const) {
      const res = method === 'get' ? await as('admin').get(`/suggestions/${row!.id}`) : await as('admin').post(`/suggestions/${row!.id}${path}`, { until: 'tomorrow', action: 'make', rev: 'x' });
      expect(res.status, path).toBe(404);
    }
    expect((await rowsOf('a'))[0]!.status).toBe('open');
  });

  it('access lost after it was made: it is not read, counted or accepted, and the next pass closes it', async () => {
    const project = await json(as('owner').post('/projects', { name: 'Secret', key: 'SEC', projectTypeId: await typeId(), visibility: 'private' }));
    await db().insert(schema.projectMembers).values({ projectId: project.id, userId: idOf('manager'), role: 'member', canWriteTasks: true });
    world.set('a', [match('one', { people: [idOf('manager')], projectId: project.id, projectRole: 'member' })]);
    await runSuggestions(WED);
    const [s] = (await mine('manager')).today;
    expect(s).toBeTruthy();

    await db().delete(schema.projectMembers).where(and(eq(schema.projectMembers.projectId, project.id), eq(schema.projectMembers.userId, idOf('manager'))));
    expect(await mine('manager')).toMatchObject({ today: [], unseen: 0 });
    expect(await json(as('manager').get('/inbox/count'))).toMatchObject({ suggestions: 0 });
    expect((await as('manager').get(`/suggestions/${s!.id}`)).status).toBe(404);
    expect((await as('manager').post(`/suggestions/${s!.id}/accept`, run(s!))).status).toBe(404);
    await runSuggestions(WED);
    expect((await rowsOf('a'))[0]!.status).toBe('resolved');
  });

  it('a private project\'s outsider never gets it; a viewer does not get what needs a member', async () => {
    const project = await json(as('owner').post('/projects', { name: 'Secret', key: 'SEC', projectTypeId: await typeId(), visibility: 'private' }));
    await db().insert(schema.projectMembers).values({ projectId: project.id, userId: idOf('manager'), role: 'viewer' });
    world.set('a', [
      match('one', { people: [idOf('manager')], projectId: project.id, projectRole: 'member' }),
      match('two', { people: [idOf('manager')], projectId: project.id }),
      match('three', { people: [idOf('member'), idOf('owner')], projectId: project.id, permissions: ['finance.read'] }),
    ]);
    await runSuggestions(WED);
    expect((await rowsOf('a')).map((r) => [r.subjectId, r.userId]).sort()).toEqual([['three', idOf('owner')], ['two', idOf('manager')]]);
  });

  it('a narrow token sees only what its scopes allow and runs with them; a read-only one decides nothing', async () => {
    world.set('a', [match('one', { permissions: ['projects.read'] })]);
    await runSuggestions(WED);
    const [s] = (await mine()).today;
    const narrow = await tokenOf('owner', { scopes: ['projects.read'], readOnly: false });
    const bearer = (token: string, path: string, method = 'GET') => app.request(`/api/v1${path}`, {
      method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(method === 'GET' ? {} : { body: JSON.stringify({ until: 'tomorrow', edits: {}, ...run(s!) }) }),
    });
    expect((await json(bearer(narrow, '/suggestions'))).today).toEqual([]);
    expect((await bearer(narrow, `/suggestions/${s!.id}/accept`, 'POST')).status).toBe(404);

    const readOnly = await tokenOf('owner', { scopes: ['projects.read', 'projects.create'], readOnly: true });
    expect((await json(bearer(readOnly, '/suggestions'))).today).toHaveLength(1);
    for (const path of ['accept', 'dismiss', 'snooze', 'reopen']) {
      expect((await bearer(readOnly, `/suggestions/${s!.id}/${path}`, 'POST')).status, path).toBe(403);
    }
    expect((await bearer(readOnly, `/suggestions/${s!.id}`, 'PATCH')).status).toBe(403);
    expect((await rowsOf('a'))[0]!.status).toBe('open');

    // The call carries the token's scopes, not the role's: what the tool asks for beyond them is refused.
    const wide = await tokenOf('owner', { scopes: ['projects.read', 'projects.create'], readOnly: false });
    const done = await json(bearer(wide, `/suggestions/${s!.id}/accept`, 'POST'));
    expect(done.status).toBe('accepted');
    const [call] = await db().select().from(schema.apiTokens).where(eq(schema.apiTokens.purpose, 'suggestion'));
    expect([...(call!.scopes as string[])].sort()).toEqual(['projects.create', 'projects.read']);
    expect(call!.revokedAt).not.toBeNull();
  });
});

const typeId = async (): Promise<string> => {
  const [t] = await db().select({ id: schema.projectTypes.id }).from(schema.projectTypes).where(eq(schema.projectTypes.requiresClient, false)).limit(1);
  if (t) return t.id;
  const id = ulid();
  await db().insert(schema.projectTypes).values({ id, name: `Internal ${id}`, requiresClient: false } as any);
  return id;
};

describe('accepting', () => {
  beforeEach(() => start('a'));

  const one = async (over: Partial<Match<FakeFacts>> = {}): Promise<SuggestionView> => {
    world.set('a', [match('one', over)]);
    await runSuggestions(WED);
    return (await mine()).today[0]!;
  };

  it('runs the action once, with the edits, and says what came of it', async () => {
    const s = await one();
    const edited = await json(as('owner').patch(`/suggestions/${s.id}`, { edits: { name: '  My  name ' } }));
    expect(edited.actions[0].fields[0]).toMatchObject({ value: 'My name', edited: true });
    const done = await json(as('owner').post(`/suggestions/${s.id}/accept`, run(edited, { edits: { note: 'Hello' } })));
    const [project] = await db().select().from(schema.projects).where(eq(schema.projects.key, 'FAKE'));
    expect(project).toMatchObject({ name: 'My name', createdBy: idOf('owner') });
    expect(done).toMatchObject({ status: 'accepted', canUndo: false, outcome: { state: 'done', text: 'Made FAKE', href: `/projects/${project!.id}` } });
    // Closed, it is its title and what came of it: no reasons, fields or drafts to read back.
    for (const v of [done, await json(as('owner').get(`/suggestions/${done.id}`))]) expect(v).toMatchObject({ title: expect.any(String), reasons: [], actions: [] });
    expect(await mine()).toMatchObject({ today: [], unseen: 0 });
    for (const path of ['reopen', 'dismiss', 'accept']) expect(await code(as('owner').post(`/suggestions/${s.id}/${path}`, run(edited))), path).toBe('domain_rule');
  });

  it('two accepts at once run it once', async () => {
    const s = await one();
    const statuses = (await Promise.all([1, 2, 3].map(() => as('owner').post(`/suggestions/${s.id}/accept`, run(s))))).map((r) => r.status).sort();
    expect(statuses.filter((x) => x === 200)).toHaveLength(1);
    expect(await db().select().from(schema.projects).where(eq(schema.projects.key, 'FAKE'))).toHaveLength(1);
  });

  it('a failure leaves it open with the reason in plain words, and it can be tried again', async () => {
    const s = await one();
    await as('owner').post('/projects', { name: 'In the way', key: 'FAKE', projectTypeId: await typeId() });
    const failed = await json(as('owner').post(`/suggestions/${s.id}/accept`, run(s)));
    expect(failed).toMatchObject({ status: 'open', outcome: null });
    expect(failed.error).toBe('Project key "FAKE" is already in use – pick another key.');
    await db().update(schema.projects).set({ key: 'ELSE' }).where(eq(schema.projects.key, 'FAKE'));
    expect(await json(as('owner').post(`/suggestions/${s.id}/accept`, run(s)))).toMatchObject({ status: 'accepted', error: null });
  });

  it('refuses a draft that is out of date, and does nothing for a fact that is gone', async () => {
    const s = await one();
    world.set('a', [match('one', { facts: { name: 'Another' } })]);
    const stale = await as('owner').post(`/suggestions/${s.id}/accept`, run(s));
    expect(stale.status).toBe(409);
    expect((await json(stale)).error.details.title).toBe('Something about Another');

    world.set('a', []);
    const gone = await json(as('owner').post(`/suggestions/${s.id}/accept`, run(s)));
    expect(gone).toMatchObject({ status: 'resolved', outcome: null, reasons: [], actions: [] });
    expect(await db().select().from(schema.projects)).toHaveLength(0);
  });

  it('a body that is broken, or names no action or no rev, is a 400 and runs nothing', async () => {
    const s = await one();
    const send = (body: string) => app.request(`/api/v1/suggestions/${s.id}/accept`, {
      method: 'POST', headers: { cookie: users.owner!.cookie, 'content-type': 'application/json' }, body,
    });
    for (const body of ['{"action":', '', 'null', '{}', JSON.stringify({ action: 'make' }), JSON.stringify({ rev: s.actions[0]!.rev }), JSON.stringify(run(s, { rev: '' })), JSON.stringify(run(s, { rev: null }))]) {
      expect((await send(body)).status, body).toBe(400);
    }
    expect((await rowsOf('a'))[0]!.status).toBe('open');
    expect(await db().select().from(schema.projects)).toHaveLength(0);
  });

  it('a form opened before somebody else edited the draft overwrites nothing', async () => {
    const s = await one();
    const newer = await json(as('owner').patch(`/suggestions/${s.id}`, { edits: { name: 'Newer' } }));
    for (const res of [
      await as('owner').post(`/suggestions/${s.id}/accept`, run(s, { edits: { name: 'Older' } })),
      await as('owner').patch(`/suggestions/${s.id}`, { ...run(s), edits: { name: 'Older' } }),
    ]) {
      expect(res.status).toBe(409);
      expect((await json(res)).error.details.actions[0].fields[0].value).toBe('Newer');
    }
    expect((await rowsOf('a'))[0]).toMatchObject({ status: 'open', edits: { make: { name: 'Newer' } } });
    expect((await json(as('owner').post(`/suggestions/${s.id}/accept`, run(newer)))).status).toBe('accepted');
    expect((await db().select().from(schema.projects))[0]!.name).toBe('Newer');
  });

  describe('accepted by approving a proposal', () => {
    /** The proposal says what became of the call inside, which the accepting itself answers without an error. */
    const approved = async (s: SuggestionView, over: Record<string, unknown> = {}) => {
      const id = ulid();
      await db().insert(schema.agentProposals).values({
        id, agentUserId: idOf('owner'), subject: 'conversation', tool: 'accept_suggestion', arguments: { suggestionId: s.id, ...run(s), ...over },
        targetId: s.id, waitingOn: idOf('owner'), expiresAt: new Date('2099-01-01T00:00:00Z'),
      });
      await approveProposal(await agentActor(idOf('owner')), id, { decidedIn: 'telegram' });
      const [row] = await db().select().from(schema.agentProposals).where(eq(schema.agentProposals.id, id));
      const log = await db().select().from(schema.activityLog).where(eq(schema.activityLog.entityId, id));
      return { status: row!.status, error: row!.error, last: log.map((l) => l.action).filter((a) => a !== 'approved') };
    };

    it('done, it is approved', async () => {
      expect(await approved(await one())).toEqual({ status: 'approved', error: null, last: ['executed'] });
    });

    it('refused inside, it failed with that reason', async () => {
      const s = await one();
      await as('owner').post('/projects', { name: 'In the way', key: 'FAKE', projectTypeId: await typeId() });
      expect(await approved(s)).toEqual({ status: 'failed', error: 'Project key "FAKE" is already in use – pick another key.', last: ['failed'] });
    });

    it('closed by itself meanwhile, nothing was done', async () => {
      const s = await one();
      world.set('a', []);
      expect(await approved(s)).toMatchObject({ status: 'failed', error: 'The suggestion was no longer open, so nothing was done.' });
      expect(await db().select().from(schema.projects).where(eq(schema.projects.key, 'FAKE'))).toHaveLength(0);
    });

    it('without an answer inside, the outcome is unknown', async () => {
      const s = await one();
      const port = env.port;
      // ordi's API, except that a project posted to it gets no answer.
      const stub = createServer((req, res) => {
        if (req.method === 'POST' && req.url?.endsWith('/projects')) return void req.socket.destroy();
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => void (async () => {
          const got = await fetch(`http://127.0.0.1:${port}${req.url}`, { method: req.method, headers: { authorization: req.headers.authorization ?? '', 'content-type': 'application/json' }, ...(req.method === 'GET' ? {} : { body: Buffer.concat(chunks) }) });
          res.writeHead(got.status, { 'content-type': 'application/json' });
          res.end(await got.text());
        })());
      });
      await new Promise<void>((resolve) => { stub.listen(0, resolve); });
      env.port = (stub.address() as AddressInfo).port;
      try {
        expect(await approved(s)).toEqual({ status: 'failed', error: OUTCOME_UNKNOWN, last: ['failed'] });
      } finally {
        env.port = port;
        stub.closeAllConnections();
        await new Promise<void>((resolve) => { stub.close(() => resolve()); });
      }
    });
  });

  describe('when ordi\'s own API does not answer the call', () => {
    let stub: Server;
    let answer: 'drop' | 'fail' | 'refuse';
    let posts = 0;
    let port: number;
    beforeEach(async () => {
      port = env.port;
      posts = 0;
      // create_project reads the types, then posts the project.
      stub = createServer((req, res) => {
        const say = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
        if (req.method === 'GET') return say(200, { data: [{ id: 't', name: 'Work', isDefault: true }] });
        posts++;
        if (answer === 'drop') return void req.socket.destroy();
        return answer === 'fail' ? say(502, {}) : say(422, { error: { code: 'domain_rule', message: 'Not like this' } });
      });
      await new Promise<void>((resolve) => { stub.listen(0, resolve); });
      env.port = (stub.address() as AddressInfo).port;
    });
    afterEach(async () => {
      env.port = port;
      stub.closeAllConnections();
      if (stub.listening) await new Promise<void>((resolve) => { stub.close(() => resolve()); });
    });

    it.each(['drop', 'fail'] as const)('%s: the outcome is unknown, the card stays decided and nothing is tried again', async (how) => {
      const s = await one();
      answer = how;
      expect(await json(as('owner').post(`/suggestions/${s.id}/accept`, run(s)))).toMatchObject({ status: 'accepted', outcome: { state: 'unknown' } });
      expect(posts).toBe(1);
      await runSuggestions(WED);
      expect((await mine()).today).toEqual([]);
      expect(await code(as('owner').post(`/suggestions/${s.id}/accept`, run(s)))).toBe('domain_rule');
      expect(posts).toBe(1);
    });

    it('a refusal, or a server never reached, is definite: the card is open again with the reason', async () => {
      const s = await one();
      answer = 'refuse';
      expect(await json(as('owner').post(`/suggestions/${s.id}/accept`, run(s)))).toMatchObject({ status: 'open', outcome: null, error: 'Not like this.' });
      await new Promise<void>((resolve) => { stub.closeAllConnections(); stub.close(() => resolve()); });
      expect(await json(as('owner').post(`/suggestions/${s.id}/accept`, run(s)))).toMatchObject({ status: 'open', outcome: null });
      expect(posts).toBe(1);
    });
  });

  it('waits for approval by the tool alone: one that waits for some calls waits for all', async () => {
    const base = fake('a');
    CHECKS.splice(0, 1, {
      ...base,
      describe: (f, ctx) => {
        const d = base.describe(f, ctx);
        const make = d.actions[0] as ToolAction;
        // Moving a date runs at once under update_task's own rule, a new title waits: an edit could make one of the other.
        return { ...d, actions: [make, { ...make, id: 'move', tool: 'update_task', args: () => ({ taskId: 'T-1', dueDate: '2026-12-24' }) }] };
      },
    });
    const s = await one();
    expect(s.actions.map((a) => [a.id, a.needsApproval])).toEqual([['make', false], ['move', true]]);
  });

  it('refuses a field the action has not, an empty required one and a link', async () => {
    const s = await one();
    const accept = (over: Record<string, unknown>) => as('owner').post(`/suggestions/${s.id}/accept`, run(s, over));
    expect((await accept({ edits: { key: 'X' } })).status).toBe(400);
    expect((await accept({ edits: { name: '  ' } })).status).toBe(400);
    expect((await accept({ action: 'look' })).status).toBe(400);
    expect((await accept({ action: 'nope' })).status).toBe(400);
    expect((await rowsOf('a'))[0]!.status).toBe('open');
  });

  it('over MCP: the same list, the same decisions, the same settings', async () => {
    const s = await one();
    const token = await tokenOf('owner', { scopes: ['projects.read', 'projects.create', 'settings.manage'], readOnly: false });
    const list = await mcp(token, 'list_suggestions');
    expect(list.body.today[0]).toMatchObject({ id: s.id, title: 'Something about one', actions: [{ id: 'make', runs: 'create_project' }, { id: 'look', opens: '/x' }] });
    const edited = (await mcp(token, 'edit_suggestion', { suggestionId: s.id, edits: { name: 'By hand' } })).body;
    expect(edited.actions[0].fields[0].value).toBe('By hand');
    expect((await mcp(token, 'snooze_suggestion', { suggestionId: s.id, until: 'tomorrow' })).body.status).toBe('snoozed');
    expect((await mcp(token, 'reopen_suggestion', { suggestionId: s.id })).body.status).toBe('open');
    expect((await mcp(token, 'dismiss_suggestion', { suggestionId: s.id })).body.status).toBe('dismissed');
    await mcp(token, 'reopen_suggestion', { suggestionId: s.id });
    const stale = await mcp(token, 'accept_suggestion', { suggestionId: s.id, action: 'make', rev: s.actions[0]!.rev });
    expect(stale).toMatchObject({ ok: false, text: expect.stringContaining('get_suggestion') });
    expect((await mcp(token, 'accept_suggestion', { suggestionId: s.id })).ok).toBe(false);
    const done = await mcp(token, 'accept_suggestion', { suggestionId: s.id, action: 'make', rev: edited.actions[0].rev });
    expect(done.body).toMatchObject({ status: 'accepted', outcome: { state: 'done', text: 'Made FAKE' } });
    expect((await db().select().from(schema.projects))[0]!.name).toBe('By hand');

    expect((await mcp(token, 'get_suggestion_settings')).body).toMatchObject({ mine: { dailyLimit: 3 }, workspace: { enabled: true }, kinds: [{ kind: 'a' }] });
    expect((await mcp(token, 'update_suggestion_settings', { dailyLimit: 2, kinds: { a: false } })).body.mine).toMatchObject({ dailyLimit: 2, off: ['a'] });
    expect((await mcp(token, 'update_suggestion_settings', { scope: 'workspace', enabled: false })).body.workspace).toMatchObject({ enabled: false });
  });
});

/* ─────────────────────────── deal_won_no_project ─────────────────────────── */

describe('a won deal without a project', () => {
  let company: string;
  let stages: { open: string; won: string; lost: string };

  beforeEach(async () => {
    await start();
    CHECKS.splice(0, CHECKS.length, dealWonNoProject);
    stages = { open: ulid(), won: ulid(), lost: ulid() };
    await db().insert(schema.dealStages).values([
      { id: stages.open, name: 'Talks', position: 1 },
      { id: stages.won, name: 'Won', position: 2, isWon: true },
      { id: stages.lost, name: 'Lost', position: 3, isLost: true },
    ] as any);
    await typeId();
    const [client] = await db().select().from(schema.projectTypes).where(eq(schema.projectTypes.requiresClient, true));
    if (!client) await db().insert(schema.projectTypes).values({ id: ulid(), name: 'Client work', requiresClient: true } as any);
    company = (await json(as('owner').post('/companies', { name: 'Acme Studio', ownerId: idOf('manager') }))).id;
  });

  const deal = async (over: Record<string, unknown> = {}, by = 'owner'): Promise<string> => {
    const res = await as(by).post('/deals', { title: 'Website redesign', companyId: company, stageId: stages.open, amount: 12000, currency: 'EUR', ownerId: idOf('manager'), ...over });
    expect(res.status).toBe(201);
    return (await json(res)).id;
  };
  const move = (id: string, stageId: string) => as('owner').post(`/deals/${id}/move`, { stageId, ...(stageId === stages.lost ? { lostReason: 'Price' } : {}) });
  /** What the event relay does with what has been published since the last time. */
  const relay = async () => {
    const events = await db().select().from(schema.events).where(inArray(schema.events.type, ['deal.won', 'deal.stage_changed', 'project.created']));
    events.forEach((e) => noticeEvent(e as any));
    await flushNoticed(WED);
  };

  it('AE1: won, it is suggested to its owner within moments; accepting makes the linked project once', async () => {
    const id = await deal();
    await relay();
    expect((await mine('manager')).today).toEqual([]);
    expect((await move(id, stages.won)).status).toBe(200);
    await relay();
    const [s] = (await mine('manager')).today;
    expect(s).toMatchObject({ kind: 'deal_won_no_project', title: 'Deal won, no project yet: Website redesign', seen: false });
    expect(s!.reasons[0]!.text).toContain('Acme Studio · 12,000 EUR');
    expect((await mine('owner')).today).toEqual([]);

    const done = await json(as('manager').post(`/suggestions/${s!.id}/accept`, run(s!)));
    const [project] = await db().select().from(schema.projects);
    expect(project).toMatchObject({ name: 'Website redesign', companyId: company, createdBy: idOf('manager') });
    expect(done.outcome).toMatchObject({ state: 'done', text: `Project ${project!.key} created.`, href: `/projects/${project!.id}` });
    expect((await db().select().from(schema.deals))[0]!.projectId).toBe(project!.id);
    await runSuggestions(WED);
    expect((await rowsOf('deal_won_no_project')).map((r) => r.status)).toEqual(['accepted']);
  });

  it('AE2: a project linked by hand closes the card at the next look, not in an hour', async () => {
    const id = await deal();
    await move(id, stages.won);
    await runSuggestions(WED);
    const [s] = (await mine('manager')).today;
    expect((await as('owner').post('/projects', { key: 'HAND', dealId: id, projectTypeId: await typeId() })).status).toBe(201);
    // The badge follows from the event, before anybody opens the list.
    await relay();
    expect((await json(as('manager').get('/inbox/count'))).suggestions).toBe(0);
    expect((await mine('manager')).today).toEqual([]);
    const accepted = await json(as('manager').post(`/suggestions/${s!.id}/accept`, run(s!)));
    expect(accepted.status).toBe('resolved');
    expect(await db().select().from(schema.projects)).toHaveLength(1);
  });

  it('is not suggested for an open or a lost deal, a deleted one, or one won over two months ago', async () => {
    const [open, lost, gone, old, recent] = [await deal(), await deal(), await deal(), await deal(), await deal({ title: 'Recent' })];
    await move(lost, stages.lost);
    for (const id of [gone, old, recent]) await move(id, stages.won);
    await as('owner').del(`/deals/${gone}`);
    const wonAt = (id: string, days: number) => db().execute(sql`update activity_log set created_at = ${new Date(WED.getTime() - days * DAY).toISOString()}::timestamptz where entity_id = ${id} and action = 'stage_changed'`);
    await wonAt(old, 61);
    await wonAt(recent, 59);
    await runSuggestions(WED);
    expect((await rowsOf('deal_won_no_project')).map((r) => r.subjectId)).toEqual([recent]);
    expect(open).toBeTruthy();
  });

  it('goes past an owner who may not create projects to whoever answers for the client; dismissed, it comes back only when won again', async () => {
    const id = await deal({ ownerId: idOf('sales') });
    await move(id, stages.won);
    await runSuggestions(WED);
    const [s] = (await mine('manager')).today;
    await as('manager').post(`/suggestions/${s!.id}/dismiss`);
    await as('owner').patch(`/deals/${id}`, { title: 'Another title' });
    await runSuggestions(WED);
    expect(await rowsOf('deal_won_no_project')).toHaveLength(1);
    await move(id, stages.lost);
    await move(id, stages.won);
    await runSuggestions(WED);
    expect((await rowsOf('deal_won_no_project')).map((r) => r.status)).toEqual(['dismissed', 'open']);
  });

  it('a win through an edit of the deal is a win; an edit of an old one is not', async () => {
    const id = await deal();
    await as('owner').patch(`/deals/${id}`, { title: 'Renamed', stageId: stages.won });
    const [own] = await db().select().from(schema.activityLog).where(and(eq(schema.activityLog.entityId, id), eq(schema.activityLog.action, 'stage_changed')));
    expect(own!.diff).toMatchObject({ stageId: { from: stages.open, to: stages.won } });
    const types = async () => (await db().select().from(schema.events).where(eq(schema.events.aggregateId, id))).map((e) => e.type).filter((x) => x.startsWith('deal.')).sort();
    expect(await types()).toEqual(['deal.stage_changed', 'deal.won']);
    await relay();
    expect((await mine('manager')).today.map((s) => s.title)).toEqual(['Deal won, no project yet: Renamed']);
    // The same stage again is no move.
    await as('owner').patch(`/deals/${id}`, { stageId: stages.won, amount: 5 });
    expect(await types()).toEqual(['deal.stage_changed', 'deal.won']);

    // Made in a won stage long ago, renamed today.
    const old = await deal({ title: 'Old', stageId: stages.won });
    await db().execute(sql`update deals set created_at = ${new Date(WED.getTime() - 90 * DAY).toISOString()}::timestamptz where id = ${old}`);
    await as('owner').patch(`/deals/${old}`, { title: 'Old, renamed' });
    await runSuggestions(WED);
    expect((await rowsOf('deal_won_no_project')).map((x) => x.subjectId)).toEqual([id]);
  });

  it('names the client, so it needs crm.read too', async () => {
    await move(await deal(), stages.won);
    await runSuggestions(WED);
    const listFor = async (scopes: string[]) => {
      const token = await tokenOf('manager', { scopes, readOnly: false });
      return (await json(app.request('/api/v1/suggestions', { headers: { authorization: `Bearer ${token}` } }))).today;
    };
    const scopes = ['deals.read', 'deals.write', 'projects.create'];
    expect(await listFor(scopes)).toEqual([]);
    expect(await listFor([...scopes, 'crm.read'])).toHaveLength(1);
  });

  it('speaks the reader\'s language', async () => {
    await db().update(usersTable).set({ locale: 'uk' }).where(eq(usersTable.id, idOf('manager')));
    await move(await deal(), stages.won);
    await runSuggestions(WED);
    const [s] = (await mine('manager')).today;
    expect(s).toMatchObject({ title: 'Угоду виграно, проєкту ще немає: Website redesign', kindLabel: 'Виграна угода без проєкту' });
    expect(s!.actions.map((a) => a.label)).toEqual(['Створити проєкт', 'Створити порожній']);
    expect(s!.actions[0]).toMatchObject({ href: expect.stringMatching(/^\/deals\/\w+\?setup=project$/), tool: null });
  });

  it('is off with the CRM module', async () => {
    await move(await deal(), stages.won);
    try {
      await as('owner').patch('/settings/workspace', { modules: { crm: false } });
      await runSuggestions(WED);
      expect(await rowsOf('deal_won_no_project')).toHaveLength(0);
      expect((await json(as('owner').get('/suggestions/kinds'))).data).toEqual([]);
    } finally {
      await as('owner').patch('/settings/workspace', { modules: { crm: true } });
    }
  });

  describe('creating a project from a deal', () => {
    const create = async (by: string, body: Record<string, unknown>) => as(by).post('/projects', { projectTypeId: await typeId(), ...body });

    it('names it after the deal, links both and refuses a second project', async () => {
      const id = await deal();
      const res = await json(create('manager', { key: 'SITE', dealId: id }));
      expect(res).toMatchObject({ name: 'Website redesign', companyId: company });
      expect((await json(as('owner').get(`/deals/${id}`))).projectId).toBe(res.id);
      expect(await code(create('manager', { key: 'SITB', dealId: id }))).toBe('domain_rule');
      expect(await db().select().from(schema.projects)).toHaveLength(1);
    });

    it('two at once make one project', async () => {
      const id = await deal();
      const statuses = (await Promise.all(['ONE', 'TWO'].map((key) => create('manager', { key, dealId: id })))).map((r) => r.status).sort();
      expect(statuses[0]).toBe(201);
      expect(statuses[1]).toBeGreaterThanOrEqual(400);
      expect(await db().select().from(schema.projects)).toHaveLength(1);
    });

    it('needs a name or a deal, the deal\'s own client, a deal that exists and the right to edit deals', async () => {
      const id = await deal();
      const other = (await json(as('owner').post('/companies', { name: 'Other' }))).id;
      expect((await create('manager', { key: 'AA' })).status).toBe(400);
      expect((await create('manager', { key: 'AA', dealId: id, companyId: other })).status).toBe(400);
      expect((await create('manager', { key: 'AA', dealId: ulid() })).status).toBe(400);
      const token = await tokenOf('manager', { scopes: ['projects.create', 'deals.read'], readOnly: false });
      const res = await app.request('/api/v1/projects', {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ key: 'AA', dealId: id, projectTypeId: await typeId() }),
      });
      expect(res.status).toBe(403);
      expect(await db().select().from(schema.projects)).toHaveLength(0);
    });
  });
});
