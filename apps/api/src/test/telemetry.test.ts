/**
 * Anonymous usage statistics (docs/telemetry.md): the daily heartbeat carries
 * counts only, counts what it says it counts, is sent only when the setting,
 * the server's environment and a project key all allow it, and its preview is
 * for settings managers alone.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { getDb, schema, eq, sql } from '@ordi/db';
import { ulid } from 'ulid';
import { sha256 } from '../lib/crypto';
import { resetDb, seedRolesAndUsers, reqAs, anon, json } from './helpers';
import { SIZE_BUCKETS, TELEMETRY_PROJECT_KEY, URL_SCOPES, buildHeartbeat, heartbeatTimestamp, heartbeatUuid, moduleOfEntity, sendHeartbeat, sizeBucket, telemetryStatus, urlScope, uuidV5 } from '../core/telemetry';

const WORKSPACE_NAME = 'Hidden Workspace Name Ltd';
const COMPANY_NAME = 'Confidential Client Corp';
const TASK_TITLE = 'Secret launch plan for Q3';

let owner: ReturnType<typeof reqAs>;
let member: ReturnType<typeof reqAs>;
let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;
let agentUserId: string;
let previousName: string | undefined;
let projectId: string;
let goneUserId: string;
const now = new Date();
const ago = (hours: number) => new Date(now.getTime() - hours * 3600_000);

async function activity(entityType: string, actorId: string | null, at: Date, opts: { actorType?: string; via?: string } = {}) {
  await getDb().db.insert(schema.activityLog).values({
    id: ulid(), entityType, entityId: ulid(), actorId, actorType: opts.actorType ?? 'user',
    action: 'updated', via: opts.via ?? null, createdAt: at,
  });
}

async function setTelemetry(enabled: boolean) {
  await getDb().db.update(schema.workspaceSettings).set({ telemetryEnabled: enabled })
    .where(eq(schema.workspaceSettings.id, 'workspace'));
}

beforeAll(async () => {
  await resetDb();
  users = await seedRolesAndUsers();
  owner = reqAs(users.owner!.cookie);
  member = reqAs(users.member!.cookie);
  const { db } = getDb();

  const [ws] = await db.select().from(schema.workspaceSettings).where(eq(schema.workspaceSettings.id, 'workspace'));
  previousName = ws?.name;
  expect((await owner.patch('/settings/workspace', { name: WORKSPACE_NAME, modules: { finance: false } })).status).toBe(200);

  // Real records with names and titles, so their absence below means something.
  expect((await owner.post('/companies', { name: COMPANY_NAME, status: 'active' })).status).toBe(201);
  const type = await json(owner.post('/project-types', { name: 'Delivery', revenueSource: 'none' }));
  const project = await json(owner.post('/projects', { name: 'Project Nightingale', key: 'NGT', projectTypeId: type.id }));
  projectId = project.id;
  expect((await owner.post('/tasks', { projectId: project.id, title: TASK_TITLE })).status).toBe(201);

  // Start the counts from a known state: everything above is wiped, and the
  // seeded sign-ins are moved out of every window.
  await db.execute(sql`delete from activity_log`);
  await db.execute(sql`update sessions set created_at = ${ago(24 * 60).toISOString()}::timestamptz`);

  // Owner: today twice on tasks, a deal through the assistant, a KB page three days ago.
  await activity('task', users.owner!.userId, ago(2));
  await activity('task', users.owner!.userId, ago(3));
  await activity('deal', users.owner!.userId, ago(5), { via: 'ordi assistant' });
  await activity('kb_page', users.owner!.userId, ago(72));
  // Member: an invoice ten days ago, a publication twenty days ago, a company 40 days ago (out of every window).
  await activity('invoice', users.member!.userId, ago(240));
  await activity('content_item', users.member!.userId, ago(480));
  await activity('company', users.member!.userId, ago(960));
  // Finance user: signed in two days ago, wrote nothing.
  await db.insert(schema.sessions).values({
    id: ulid(), userId: users.finance!.userId, token: `t-${ulid()}`, expiresAt: new Date(now.getTime() + 3600_000), createdAt: ago(48),
  });
  // Sales user: an MCP client made by hand, used five days ago.
  await db.insert(schema.apiTokens).values({
    id: ulid(), userId: users.sales!.userId, name: 'Claude Desktop', hash: `h-${ulid()}`, prefix: 'ordi_x', forClient: true, lastUsedAt: ago(120),
  });
  // An ordi agent that worked a task an hour ago and ran once.
  agentUserId = ulid();
  await db.insert(schema.users).values({
    id: agentUserId, email: 'agent-bot@test.local', name: 'Agent Smith', roleId: (await db.select().from(schema.users).where(eq(schema.users.id, users.agent!.userId)))[0]!.roleId, actorType: 'agent',
  });
  await db.insert(schema.agentProfiles).values({ userId: agentUserId });
  await activity('task', agentUserId, ago(1), { actorType: 'agent' });
  await db.insert(schema.agentRuns).values({ id: ulid(), agentUserId, subject: 'conversation', conversationId: ulid(), status: 'succeeded', trigger: 'manual', runtime: 'claude_code', createdAt: ago(1), startedAt: ago(1) });
  // A person who has left: counted in total, not in active.
  goneUserId = ulid();
  await db.insert(schema.users).values({
    id: goneUserId, email: 'gone@test.local', name: 'Gone Person', roleId: (await db.select().from(schema.users).where(eq(schema.users.id, users.member!.userId)))[0]!.roleId, isActive: false,
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

afterAll(async () => {
  // workspace_settings survives resetDb(): leave it as the next file expects.
  await getDb().db.update(schema.workspaceSettings).set({ name: previousName ?? 'ordi', telemetryEnabled: true, modules: {} })
    .where(eq(schema.workspaceSettings.id, 'workspace'));
});

describe('the heartbeat', () => {
  it('carries no names, emails, workspace name, titles or ids', async () => {
    const event = await buildHeartbeat(now);
    const text = JSON.stringify(event);
    const { db } = getDb();
    const people = await db.select({ id: schema.users.id, email: schema.users.email, name: schema.users.name }).from(schema.users);
    for (const p of people) {
      expect(text).not.toContain(p.email);
      expect(text).not.toContain(p.name);
      expect(text).not.toContain(p.id);
    }
    for (const forbidden of [WORKSPACE_NAME, COMPANY_NAME, TASK_TITLE, 'Project Nightingale', 'NGT', 'Claude Desktop', 'ordi assistant']) {
      expect(text).not.toContain(forbidden);
    }
    const ids = await db.execute(sql`select id from companies union all select id from projects union all select id from tasks union all select entity_id from activity_log`);
    for (const row of ids) expect(text).not.toContain(String(Object.values(row)[0]));
    expect(event.properties.$geoip_disable).toBe(true);
    // Every value is a count, a switch, a version or a fixed label.
    for (const [key, value] of Object.entries(event.properties)) {
      if (typeof value === 'string') expect(['$lib', 'app_version', 'hosting', 'deployment', 'url_scope', 'size_projects', 'size_clients', 'size_tasks'], key).toContain(key);
    }
    for (const key of ['size_projects', 'size_clients', 'size_tasks']) expect(SIZE_BUCKETS).toContain(event.properties[key]);
    expect(URL_SCOPES).toContain(event.properties.url_scope);
  });

  it('says where APP_URL points, never the address itself', async () => {
    vi.stubEnv('APP_URL', 'https://ordi.acme-secret.example.com');
    let event = await buildHeartbeat(now);
    expect(event.properties.url_scope).toBe('public');
    expect(JSON.stringify(event)).not.toContain('acme-secret');
    vi.stubEnv('APP_URL', 'http://localhost:8080');
    event = await buildHeartbeat(now);
    expect(event.properties.url_scope).toBe('loopback');
    // Unset is unknown: env.ts's localhost fallback does not make it a trial.
    vi.stubEnv('APP_URL', '');
    expect((await buildHeartbeat(now)).properties.url_scope).toBe('unknown');
  });

  it('says how many whole days the install has existed', async () => {
    const { db } = getDb();
    const [ws] = await db.select({ createdAt: schema.workspaceSettings.createdAt }).from(schema.workspaceSettings)
      .where(eq(schema.workspaceSettings.id, 'workspace'));
    try {
      await db.update(schema.workspaceSettings).set({ createdAt: ago(10 * 24 + 5) }).where(eq(schema.workspaceSettings.id, 'workspace'));
      expect((await buildHeartbeat(now)).properties.install_age_days).toBe(10);
      await db.update(schema.workspaceSettings).set({ createdAt: ago(1) }).where(eq(schema.workspaceSettings.id, 'workspace'));
      expect((await buildHeartbeat(now)).properties.install_age_days).toBe(0);
    } finally {
      await db.update(schema.workspaceSettings).set({ createdAt: ws!.createdAt }).where(eq(schema.workspaceSettings.id, 'workspace'));
    }
  });

  it.each([
    // Unset, empty or unreadable.
    [undefined, 'unknown'], ['', 'unknown'], ['   ', 'unknown'], ['not a url', 'unknown'], ['localhost:8080', 'unknown'],
    // Loopback: the quick start, and anything else on this machine.
    ['http://localhost:8080', 'loopback'], ['http://LOCALHOST', 'loopback'], ['http://ordi.localhost:8080', 'loopback'],
    ['http://127.0.0.1:8080', 'loopback'], ['http://127.8.9.10', 'loopback'], ['http://[::1]:8080', 'loopback'],
    ['http://0.0.0.0:8080', 'loopback'], ['http://[::ffff:127.0.0.1]', 'loopback'],
    // RFC 1918, link-local, carrier-grade NAT.
    ['http://10.0.0.5', 'private'], ['http://172.16.0.1', 'private'], ['http://172.31.255.255', 'private'],
    ['http://192.168.1.20:8080', 'private'], ['http://169.254.10.10', 'private'], ['http://100.64.0.1', 'private'],
    ['http://100.127.255.254', 'private'],
    // IPv6 unique local and link-local.
    ['http://[fd12:3456:789a::1]', 'private'], ['http://[fc00::1]', 'private'], ['http://[fe80::1]', 'private'],
    // Local names.
    ['http://ordi.local', 'private'], ['http://nas.lan:8080', 'private'], ['https://ordi.corp.internal', 'private'],
    ['http://ordi.home.arpa', 'private'], ['http://ordi-server:8080', 'private'],
    // The internet.
    ['https://ordi.example.com', 'public'], ['https://ordi.example.com.', 'public'], ['http://203.0.113.7', 'public'],
    ['http://172.32.0.1', 'public'], ['http://100.128.0.1', 'public'], ['http://[2001:db8::1]', 'public'],
    ['https://localhost.example.com', 'public'],
  ] as const)('url_scope of %s is %s', (appUrl, scope) => {
    expect(urlScope(appUrl)).toBe(scope);
  });

  it('counts people, modules, agents and MCP use correctly', async () => {
    const { properties: p, distinct_id, uuid, event } = await buildHeartbeat(now);
    const humans = Object.keys(users).length;
    expect(event).toBe('instance_heartbeat');
    expect(distinct_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(uuid).toBe(heartbeatUuid(distinct_id, now));
    expect(p.users_active).toBe(humans);
    expect((p.people_locale_uk as number) + (p.people_locale_en as number) + (p.people_locale_other as number)).toBe(humans);
    expect(p.people_locale_other).toBe(0);
    expect(p.node_major).toBeUndefined();
    expect(p.hosting).toBe('self_hosted');
    expect(p.users_total).toBe(humans + 1);
    // Today: the owner. This week: + finance (signed in) + sales (MCP client). This month: + member.
    expect(p.dau).toBe(1);
    expect(p.wau).toBe(3);
    expect(p.mau).toBe(4);
    expect(p.modules_enabled).toEqual(['crm', 'kb', 'time', 'people', 'resourcing', 'dashboards', 'content']);
    expect(p.activity_1d_projects).toBe(3);
    expect(p.activity_1d_crm).toBe(1);
    expect(p.activity_30d_kb).toBe(1);
    expect(p.activity_30d_finance).toBe(1);
    expect(p.activity_30d_content).toBe(1);
    expect(p.activity_30d_crm).toBe(1);
    expect(p.actions_1d_people).toBe(3);
    expect(p.actions_30d_people).toBe(6);
    expect(p.actions_1d_agents).toBe(1);
    expect(p.actions_1d_assistant).toBe(1);
    expect(p.agent_runs_1d).toBe(1);
    expect(p.agent_runs_30d_conversation).toBe(1);
    expect(p.agents_ordi).toBe(1);
    expect(p.agents_ordi_enabled).toBe(1);
    expect(p.mcp_clients_active_30d).toBe(1);
    expect(p.mcp_people_active_30d).toBe(1);
  });

  it('gives the size of the install as a range: one live project, client and task', async () => {
    const { properties: p } = await buildHeartbeat(now);
    expect(p.size_projects).toBe('1-10');
    expect(p.size_clients).toBe('1-10');
    expect(p.size_tasks).toBe('1-10');
  });

  it('size ranges at their edges', () => {
    expect(sizeBucket(0)).toBe('0');
    expect(sizeBucket(1)).toBe('1-10');
    expect(sizeBucket(10)).toBe('1-10');
    expect(sizeBucket(11)).toBe('11-50');
    expect(sizeBucket(50)).toBe('11-50');
    expect(sizeBucket(51)).toBe('51-200');
    expect(sizeBucket(200)).toBe('51-200');
    expect(sizeBucket(201)).toBe('201-1000');
    expect(sizeBucket(1000)).toBe('201-1000');
    expect(sizeBucket(1001)).toBe('1000+');
  });

  it('tells ordi cloud from a self-hosted install', async () => {
    vi.stubEnv('ORDI_HOSTING', 'cloud');
    try {
      expect((await buildHeartbeat(now)).properties.hosting).toBe('cloud');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('one event per install per day, whoever sends it', () => {
    const id = '0d6f6c2e-1111-4222-8333-444455556666';
    expect(heartbeatUuid(id, new Date('2026-11-30T00:01:00Z'))).toBe(heartbeatUuid(id, new Date('2026-11-30T23:59:00Z')));
    // PostHog deduplicates on uuid and timestamp together: both repeat within the day.
    expect(heartbeatTimestamp(new Date('2026-11-30T00:01:00Z'))).toBe(heartbeatTimestamp(new Date('2026-11-30T23:59:00Z')));
    expect(heartbeatUuid(id, new Date('2026-11-30T12:00:00Z'))).not.toBe(heartbeatUuid(id, new Date('2026-12-01T12:00:00Z')));
    // RFC 4122 appendix vector: DNS namespace, "www.example.com".
    expect(uuidV5('www.example.com', '6ba7b810-9dad-11d1-80b4-00c04fd430c8')).toBe('2ed6657d-e927-568b-95e1-2665a8aea6a2');
  });

  it('maps entity types to modules', () => {
    expect(moduleOfEntity('content_brand')).toBe('content');
    expect(moduleOfEntity('sales_sequence')).toBe('crm');
    expect(moduleOfEntity('time_entry')).toBe('time');
    expect(moduleOfEntity('something_new')).toBe('other');
  });
});

// Runs after the counts above, so the records and sign-ins it adds change none of them.
describe('size and clients', () => {
  const day = 24;
  async function session(userId: string, client: 'desktop' | 'web' | null, createdHoursAgo: number, expiresHoursAhead: number) {
    await getDb().db.insert(schema.sessions).values({
      id: ulid(), userId, token: `t-${ulid()}`, client,
      createdAt: ago(createdHoursAgo), expiresAt: new Date(now.getTime() + expiresHoursAhead * 3600_000),
    });
  }

  it('counts people signed in from the desktop app and from a browser', async () => {
    // Owner: desktop 25 days ago. Member: both. Finance: web.
    await session(users.owner!.userId, 'desktop', 25 * day, 5 * day);
    await session(users.member!.userId, 'desktop', 3 * day, 27 * day);
    await session(users.member!.userId, 'web', 10 * day, 20 * day);
    await session(users.finance!.userId, 'web', 2 * day, 28 * day);
    // Not counted: an expired desktop sign-in, one that did not say its client,
    // a person who has left, and an agent.
    await session(users.sales!.userId, 'desktop', 31 * day, -day);
    await session(users.admin!.userId, null, 4 * day, 26 * day);
    await session(goneUserId, 'desktop', 5 * day, 25 * day);
    await session(agentUserId, 'web', 5 * day, 25 * day);
    const { properties: p } = await buildHeartbeat(now);
    expect(p.people_desktop_30d).toBe(2);
    expect(p.people_web_30d).toBe(2);
  });

  it('counts live records only, and sends a range, never the count', async () => {
    const { db } = getDb();
    // 22 more tasks, one of them deleted again: 22 live in this project, and
    // one more in the archived project below. The deleted project's task is not counted.
    for (let i = 0; i < 22; i++) expect((await owner.post('/tasks', { projectId, title: `Task ${i}` })).status).toBe(201);
    await db.execute(sql`update tasks set deleted_at = now() where id = (select id from tasks where deleted_at is null order by id desc limit 1)`);
    // An archived and a deleted client; an archived and a deleted project.
    await db.insert(schema.companies).values([
      { id: ulid(), name: 'Old Client', status: 'archived' },
      { id: ulid(), name: 'Removed Client', status: 'active', deletedAt: now },
    ]);
    const type = await json(owner.post('/project-types', { name: 'Internal', revenueSource: 'none' }));
    for (const key of ['ARC', 'DEL']) {
      const pr = await json(owner.post('/projects', { name: `Project ${key}`, key, projectTypeId: type.id }));
      expect((await owner.post('/tasks', { projectId: pr.id, title: 'In a project that goes away' })).status).toBe(201);
      if (key === 'ARC') await db.update(schema.projects).set({ status: 'archived' }).where(eq(schema.projects.id, pr.id));
      else await db.update(schema.projects).set({ deletedAt: now }).where(eq(schema.projects.id, pr.id));
    }
    const [counted] = await db.execute(sql`select count(*)::int as n from tasks t join projects p on p.id = t.project_id where t.deleted_at is null and p.deleted_at is null`);
    expect(counted!.n).toBe(23);

    const { properties: p } = await buildHeartbeat(now);
    expect(p.size_projects).toBe('1-10');
    expect(p.size_clients).toBe('1-10');
    expect(p.size_tasks).toBe('11-50');
    // The exact count appears nowhere in the payload.
    expect(Object.values(p)).not.toContain(23);
    expect(Object.values(p)).not.toContain('23');
  });
});

describe('sending', () => {
  const capture = () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response('{"status":"Ok"}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  };
  const allow = () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('ORDI_TELEMETRY_KEY', 'phc_test_key');
    vi.stubEnv('ORDI_TELEMETRY', '');
    vi.stubEnv('DO_NOT_TRACK', '');
  };

  it('posts the heartbeat to PostHog when everything allows it', async () => {
    allow();
    const fetchMock = capture();
    expect((await telemetryStatus()).sends).toBe(true);
    expect(await sendHeartbeat(now)).toBe('sent');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://eu.i.posthog.com/i/v0/e/');
    const body = JSON.parse(String(init!.body));
    expect(body).toMatchObject({ api_key: 'phc_test_key', event: 'instance_heartbeat' });
    expect(body.uuid).toBe(heartbeatUuid(body.distinct_id, now));
    expect(JSON.stringify(body)).not.toContain(WORKSPACE_NAME);
  });

  it('honours ORDI_TELEMETRY_HOST', async () => {
    allow();
    vi.stubEnv('ORDI_TELEMETRY_HOST', 'https://posthog.example.test/');
    const fetchMock = capture();
    expect(await sendHeartbeat(now)).toBe('sent');
    expect(fetchMock.mock.calls[0]![0]).toBe('https://posthog.example.test/i/v0/e/');
  });

  it('sends nothing when switched off in settings', async () => {
    allow();
    const fetchMock = capture();
    await setTelemetry(false);
    try {
      expect(await sendHeartbeat(now)).toBe('disabled_setting');
    } finally {
      await setTelemetry(true);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends nothing when the server environment says off', async () => {
    allow();
    const fetchMock = capture();
    vi.stubEnv('ORDI_TELEMETRY', 'off');
    expect(await sendHeartbeat(now)).toBe('disabled_env');
    vi.stubEnv('ORDI_TELEMETRY', '');
    vi.stubEnv('DO_NOT_TRACK', '1');
    expect(await sendHeartbeat(now)).toBe('disabled_env');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends to the built-in ordi project unless ORDI_TELEMETRY_KEY names another', async () => {
    allow();
    // Compose passes an unset variable as "": that means the built-in key, not "no key".
    vi.stubEnv('ORDI_TELEMETRY_KEY', '');
    const fetchMock = capture();
    expect(await sendHeartbeat(now)).toBe('sent');
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]!.body)).api_key).toBe(TELEMETRY_PROJECT_KEY);
    expect(TELEMETRY_PROJECT_KEY).toMatch(/^phc_/);
  });

  it('sends nothing from a development server unless asked', async () => {
    allow();
    vi.stubEnv('NODE_ENV', 'development');
    const fetchMock = capture();
    expect(await sendHeartbeat(now)).toBe('not_production');
    expect(fetchMock).not.toHaveBeenCalled();
    vi.stubEnv('ORDI_TELEMETRY', 'on');
    expect(await sendHeartbeat(now)).toBe('sent');
  });

  it('a failed send never throws', async () => {
    allow();
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network down'); }));
    expect(await sendHeartbeat(now)).toBe('failed');
  });
});

describe('settings', () => {
  it('the preview is for settings managers only', async () => {
    expect((await member.get('/settings/telemetry')).status).toBe(403);
    const res = await owner.get('/settings/telemetry');
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body).toMatchObject({ enabled: true, envDisabled: false, payload: { event: 'instance_heartbeat' } });
    expect(JSON.stringify(body)).not.toContain(WORKSPACE_NAME);
  });

  it('the preview says when the server environment has switched it off', async () => {
    vi.stubEnv('DO_NOT_TRACK', '1');
    const body = await json(owner.get('/settings/telemetry'));
    expect(body.envDisabled).toBe(true);
    expect(body.sends).toBe(false);
  });

  it('only settings managers switch it, and the switch is recorded', async () => {
    expect((await member.patch('/settings/workspace', { telemetryEnabled: false })).status).toBe(403);
    expect((await owner.patch('/settings/workspace', { telemetryEnabled: false })).status).toBe(200);
    const ws = await json(owner.get('/settings/workspace'));
    expect(ws.telemetryEnabled).toBe(false);
    // The install's id is not handed to every signed-in person.
    expect(ws.instanceId).toBeUndefined();
    const [logged] = await getDb().db.select().from(schema.activityLog).where(eq(schema.activityLog.action, 'telemetry_updated'));
    expect(logged).toBeDefined();
    expect((await owner.patch('/settings/workspace', { telemetryEnabled: true })).status).toBe(200);
  });
});

describe('sign-ins record their client', () => {
  const clientOf = async (token: string) => {
    const [row] = await getDb().db.select({ client: schema.sessions.client }).from(schema.sessions).where(eq(schema.sessions.token, token));
    return row?.client;
  };
  const login = async (client?: string) => {
    const res = await anon().post('/auth/login', { email: 'member@test.local', password: 'password', ...(client ? { client } : {}) });
    expect(res.status).toBe(200);
    return ((await res.json()) as { sessionToken: string }).sessionToken;
  };

  it('a password sign-in stores the client it names, and leaves an unnamed one unknown', async () => {
    expect(await clientOf(await login('desktop'))).toBe('desktop');
    expect(await clientOf(await login('web'))).toBe('web');
    expect(await clientOf(await login())).toBeNull();
    expect((await anon().post('/auth/login', { email: 'member@test.local', password: 'password', client: 'toaster' })).status).toBe(400);
  });

  it('the desktop app signing in through the browser is a desktop session', async () => {
    const verifier = `v-${ulid()}-${ulid()}`;
    const state = `s-${ulid()}`;
    expect((await anon().post('/auth/desktop/start', { state, codeChallenge: sha256(verifier), deviceLabel: 'Mac' })).status).toBe(200);
    const { code } = await json(owner.post('/auth/desktop/approve', { state }));
    const { sessionToken } = await json(anon().post('/auth/desktop/exchange', { code, verifier }));
    expect(await clientOf(sessionToken)).toBe('desktop');
  });
});

// Last: it empties the database.
describe('before setup', () => {
  it('sends nothing until the setup wizard has made the first account', async () => {
    await resetDb();
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('ORDI_TELEMETRY_KEY', 'phc_test_key');
    vi.stubEnv('ORDI_TELEMETRY', '');
    vi.stubEnv('DO_NOT_TRACK', '');
    const fetchMock = vi.fn(async () => new Response('{"status":"Ok"}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await sendHeartbeat(now)).toBe('not_set_up');
    expect(fetchMock).not.toHaveBeenCalled();
    const status = await telemetryStatus();
    expect(status.enabled).toBe(true);
    expect(status.sends).toBe(false);
  });
});
