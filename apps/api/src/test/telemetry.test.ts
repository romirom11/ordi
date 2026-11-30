/**
 * Anonymous usage statistics (docs/telemetry.md): the daily heartbeat carries
 * counts only, counts what it says it counts, is sent only when the setting,
 * the server's environment and a project key all allow it, and its preview is
 * for settings managers alone.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { getDb, schema, eq, sql } from '@ordi/db';
import { ulid } from 'ulid';
import { resetDb, seedRolesAndUsers, reqAs, json } from './helpers';
import { buildHeartbeat, heartbeatTimestamp, heartbeatUuid, moduleOfEntity, sendHeartbeat, uuidV5 } from '../core/telemetry';

const WORKSPACE_NAME = 'Hidden Workspace Name Ltd';
const COMPANY_NAME = 'Confidential Client Corp';
const TASK_TITLE = 'Secret launch plan for Q3';

let owner: ReturnType<typeof reqAs>;
let member: ReturnType<typeof reqAs>;
let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;
let agentUserId: string;
let previousName: string | undefined;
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
  await db.insert(schema.users).values({
    id: ulid(), email: 'gone@test.local', name: 'Gone Person', roleId: (await db.select().from(schema.users).where(eq(schema.users.id, users.member!.userId)))[0]!.roleId, isActive: false,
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
      if (typeof value === 'string') expect(['$lib', 'app_version', 'deployment'], key).toContain(key);
    }
  });

  it('counts people, modules, agents and MCP use correctly', async () => {
    const { properties: p, distinct_id, uuid, event } = await buildHeartbeat(now);
    const humans = Object.keys(users).length;
    expect(event).toBe('instance_heartbeat');
    expect(distinct_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(uuid).toBe(heartbeatUuid(distinct_id, now));
    expect(p.users_active).toBe(humans);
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

  it('sends nothing without a project key', async () => {
    allow();
    vi.stubEnv('ORDI_TELEMETRY_KEY', '');
    const fetchMock = capture();
    expect(await sendHeartbeat(now)).toBe('no_key');
    expect(fetchMock).not.toHaveBeenCalled();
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
