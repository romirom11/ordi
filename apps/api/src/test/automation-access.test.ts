/**
 * Automations over MCP and with the same token over plain REST (PRD §16.4,
 * domains/automations/access.ts): what each kind of caller may do, and what
 * it is refused. An automation runs later with the whole access of whoever it
 * runs as, so the refusals are what keeps a narrow caller narrow, and what
 * keeps text from outside from leaving a standing instruction behind.
 *
 * The MCP route needs Node's req/res and calls the API back over localhost,
 * so the app listens on a real port for this file.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, onTestFinished } from 'vitest';
import type { AddressInfo } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ulid } from 'ulid';
import { getDb, schema, eq, and, desc } from '@ordi/db';
import { ASSISTANT_CLIENT_LABEL, MCP_AUTOMATION_TOOLS, MCP_TOOLS, PERSONAL_AGENT_PERMISSIONS, textToDoc } from '@ordi/shared';
import { app, resetDb, seedRolesAndUsers, reqAs, json } from './helpers';
import { addCredential, addProjectMember, createAgent, drainOutbox, setupWorkspace, type Workspace } from './agents-helpers';
import { waitUntilBlocked } from './race-helpers';
import { originOfComment } from '../domains/agents/runs';
import { loadRolePermissions } from '../core/rbac';
import { generateToken, sha256 } from '../lib/crypto';
import { env } from '../env';

const { agentAutomations, agentProposals, agentRuns, agentRunEvents, apiTokens, notifications, rolePermissions, users: usersTable } = schema;

let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;
let ws: Workspace;
let bot: { id: string; roleId: string };
let other: { id: string };
let jarvis = '';
let http: ServerType;
let origin = '';
const savedPort = env.port;

const as = (key: string) => reqAs(users[key]!.cookie);
const owner = () => as('owner');
const EVERY_HOUR = { kind: 'interval', minutes: 60 } as const;
const MINE = { name: 'Morning digest', instruction: 'Sum up what is due today.', schedule: EVERY_HOUR };

type TokenFields = Partial<typeof apiTokens.$inferInsert>;

/** A token of anybody's, with their whole role unless `scopes` says less. */
async function token(userId: string, fields: TokenFields = {}): Promise<string> {
  const raw = `ordi_${generateToken(24)}`;
  const [user] = await getDb().db.select({ roleId: usersTable.roleId }).from(usersTable).where(eq(usersTable.id, userId));
  await getDb().db.insert(apiTokens).values({
    id: ulid(), userId, name: 'Claude Code', hash: sha256(raw), prefix: raw.slice(0, 12), readOnly: false, scopes: [...await loadRolePermissions(user!.roleId)], ...fields,
  });
  return raw;
}

type RunFields = Partial<typeof agentRuns.$inferInsert>;

async function run(agentUserId: string, fields: RunFields): Promise<string> {
  const [row] = await getDb().db.insert(agentRuns).values({ agentUserId, runtime: 'claude_code', prompt: 'x', trigger: 'manual', status: 'running', subject: 'automation', ...fields } as typeof agentRuns.$inferInsert).returning({ id: agentRuns.id });
  return row!.id;
}

/** The token a run works with, as issued to it when it starts. */
async function runToken(runId: string, fields: TokenFields = {}): Promise<string> {
  const [row] = await getDb().db.select().from(agentRuns).where(eq(agentRuns.id, runId));
  const id = ulid();
  const raw = await token(row!.agentUserId, { id, runId, purpose: 'run', name: `run ${runId}`, ...fields });
  await getDb().db.update(agentRuns).set({ tokenId: id }).where(eq(agentRuns.id, runId));
  return raw;
}

/** A run nobody but a person started: a task of theirs. One at a time for a task. */
async function taskRun(agentUserId: string, fields: RunFields = {}): Promise<string> {
  const task = await json(owner().post('/tasks', { projectId: ws.projectId, title: 'Something to do', statusId: ws.todoStatusId }));
  return run(agentUserId, { subject: 'task', taskId: task.id, projectId: ws.projectId, requestedBy: users.owner!.userId, ...fields });
}

async function connected<T>(raw: string, use: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ name: 'claude-code', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${origin}/api/v1/mcp`), { requestInit: { headers: { Authorization: `Bearer ${raw}` } } }));
  try {
    return await use(client);
  } finally {
    await client.close();
  }
}

/** One call through the hosted endpoint: what came back, or the refusal. */
async function mcp(raw: string, name: string, args: Record<string, unknown> = {}): Promise<{ ok: boolean; text: string; body: any }> {
  const res: any = await connected(raw, (c) => c.callTool({ name, arguments: args }));
  const text = res.content[0].text as string;
  return { ok: res.isError !== true, text, body: res.isError ? null : JSON.parse(text) };
}

async function rest(raw: string, method: string, path: string, body?: unknown) {
  const res = await app.request(`/api/v1${path}`, {
    method, headers: { authorization: `Bearer ${raw}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, message: (text ? JSON.parse(text)?.error?.message : '') as string, body: text ? JSON.parse(text) : null };
}

async function made(body: Record<string, unknown> = {}, key = 'owner') {
  const res = await as(key).post('/automations', { ...MINE, runAs: 'me', ...body });
  if (res.status !== 201) throw new Error(`${res.status} ${await res.text()}`);
  return json(res);
}

const row = async (id: string) => (await getDb().db.select().from(agentAutomations).where(eq(agentAutomations.id, id)))[0];
const count = async () => (await getDb().db.select({ id: agentAutomations.id }).from(agentAutomations)).length;
const proposals = () => getDb().db.select().from(agentProposals).orderBy(desc(agentProposals.createdAt));
const approve = async (id: string, key = 'owner') => json(as(key).post(`/agent-proposals/${id}/approve`, {}));

/** What the owner of an automation was told of it. */
async function told(automationId: string) {
  await drainOutbox();
  const all = await getDb().db.select().from(notifications).where(eq(notifications.type, 'automation.changed'));
  return all.filter((n) => (n.payload as { automationId?: string }).automationId === automationId).map((n) => ({ to: n.userId, ...(n.payload as { change: string; via: string }) }))
    .map(({ to, change, via }) => ({ to, change, via }));
}

const setConfirm = async (on: boolean) => expect((await owner().put('/my-agent/confirm', { confirmIrreversible: on })).status).toBe(200);
const setPermissions = async (permissions: string[]) => {
  const res = await owner().put('/my-agent/permissions', { permissions });
  if (res.status !== 200) throw new Error(await res.text());
};

beforeAll(async () => {
  await resetDb();
  users = await seedRolesAndUsers();
  ws = await setupWorkspace(users, 'AUT');
  await addCredential(users, { label: 'Primary', slot: 'primary' });
  expect((await owner().patch('/assistant/settings', { enabled: true })).status).toBe(200);
  bot = await createAgent(users, { name: 'Scout', confirmIrreversible: false });
  other = await createAgent(users, { name: 'Coder' });
  await getDb().db.insert(rolePermissions).values({ roleId: bot.roleId, permission: 'agents.manage' }).onConflictDoNothing();
  await addProjectMember(users, ws.projectId, bot.id);
  expect((await owner().post('/my-agent', { name: 'Jarvis' })).status).toBe(201);
  jarvis = (await json(owner().post('/my-agent/tokens', { client: 'Codex', expiresInDays: 30 }))).token;
  await setPermissions([...PERSONAL_AGENT_PERMISSIONS, 'assistant.use', 'agents.manage']);
  http = serve({ fetch: app.fetch, port: 0 });
  await new Promise<void>((resolve) => (http.listening ? resolve() : http.once('listening', () => resolve())));
  env.port = (http.address() as AddressInfo).port;
  origin = `http://127.0.0.1:${env.port}`;
});

afterAll(async () => {
  env.port = savedPort;
  await new Promise<void>((resolve) => http.close(() => resolve()));
});

describe('a person\'s token that holds their whole role', () => {
  it('creates, changes, switches, runs and deletes at once, and the owner is told what the client did', async () => {
    const raw = await token(users.owner!.userId);
    const { body: a } = await mcp(raw, 'create_automation', MINE);
    expect(a).toMatchObject({ name: MINE.name, runAs: 'me', runsAs: 'Owner', startsWhen: 'Every hour', enabled: true, createdVia: 'Claude Code', changedVia: null, notify: 'when_found' });
    expect(await told(a.id)).toEqual([{ to: users.owner!.userId, change: 'created', via: 'Claude Code' }]);

    const changed = await mcp(raw, 'update_automation', { automationId: a.id, instruction: 'Sum up what is late.', rev: a.rev });
    expect(changed.body).toMatchObject({ instruction: 'Sum up what is late.', changedVia: 'Claude Code' });
    // Written for what it was before.
    expect(await mcp(raw, 'update_automation', { automationId: a.id, name: 'Late', rev: a.rev })).toMatchObject({ ok: false, text: expect.stringContaining('changed meanwhile') });

    expect((await mcp(raw, 'update_automation', { automationId: a.id, enabled: false })).body.enabled).toBe(false);
    expect((await mcp(raw, 'update_automation', { automationId: a.id, enabled: true })).body.enabled).toBe(true);
    // Switching off is no news.
    expect((await told(a.id)).map((n) => n.change).sort()).toEqual(['changed', 'created', 'switched_on']);

    expect((await mcp(raw, 'run_automation', { automationId: a.id })).body.runId).toBeTruthy();
    expect((await rest(raw, 'GET', `/automations/${a.id}/runs`)).body.data).toHaveLength(1);
    expect((await mcp(raw, 'delete_automation', { automationId: a.id })).body).toEqual({ deleted: a.id });
    expect(await row(a.id)).toBeUndefined();
  });

  it('a signed-in session does as before: nothing waits, nobody is told, and it reads as made by hand', async () => {
    const a = await made({ name: 'By hand' });
    const res = await owner().patch(`/automations/${a.id}`, { instruction: 'Something else.', version: a.version });
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ createdVia: null, changedVia: null });
    expect(await told(a.id)).toEqual([]);
  });

  it('the owner gets it by email too, in their language, with a link to the automation', async () => {
    const { db } = getDb();
    const raw = await token(users.owner!.userId);
    for (const [locale, name, said] of [['en', 'In English', 'Claude Code created an automation: In English'], ['uk', 'Українською', 'Claude Code: створено автоматизацію «Українською»']] as const) {
      await db.update(usersTable).set({ locale }).where(eq(usersTable.id, users.owner!.userId));
      const { body: a } = await mcp(raw, 'create_automation', { ...MINE, name });
      await drainOutbox();
      const [mail] = await db.select().from(schema.emailDeliveries).where(eq(schema.emailDeliveries.subject, said));
      expect(mail?.body, said).toContain(`/automations?automation=${a.id}`);
    }
    await db.update(usersTable).set({ locale: 'en' }).where(eq(usersTable.id, users.owner!.userId));
  });

  it('an event with its filters and forks, and what an automation can choose from', async () => {
    const raw = await token(users.owner!.userId);
    const { body: options } = await mcp(raw, 'get_automation_options');
    expect(options).toMatchObject({ timeZone: 'Europe/Kyiv', limits: { maxRunsPerHour: { min: 1, max: 60, default: 10 } }, notify: { default: 'when_found' } });
    expect(options.runAs.map((r: { id: string }) => r.id)).toEqual(expect.arrayContaining(['me', bot.id, other.id]));
    expect(options.events.find((e: { type: string }) => e.type === 'task.created')).toMatchObject({ words: 'a task is created', filters: [{ key: 'projectId', kind: 'project' }], placeholders: expect.arrayContaining(['event.ref']), forks: false });
    expect(options.events.find((e: { type: string }) => e.type === 'pull_request.opened').forks).toBe(true);

    const event = { type: 'task.created', filters: { projectId: ws.projectId } };
    const { body: a } = await mcp(raw, 'create_automation', { name: 'Triage', instruction: 'Look at {{event.ref}}.', event, runAs: bot.id, notify: 'always' });
    expect(a).toMatchObject({ runAs: bot.id, runsAs: 'Scout', startsWhen: 'When a task is created', event, notify: 'always' });
    const { body: events } = await mcp(raw, 'list_automation_events', { event, automationId: a.id });
    expect(events.data[0].label).toContain('Fix the flaky login test');
    expect((await mcp(raw, 'create_automation', { name: 'x', instruction: 'Look at {{event.title}}.', event })).text).toContain('Unknown placeholder');
    // It has nothing to work on outside of its event.
    expect((await mcp(raw, 'run_automation', { automationId: a.id })).ok).toBe(false);
    const forks = await mcp(raw, 'create_automation', { name: 'PRs', instruction: 'Read it.', event: { type: 'pull_request.opened', forks: true }, enabled: false });
    expect(forks.body.event).toMatchObject({ forks: true });
  });
});

describe('a person\'s token narrower than their role', () => {
  let narrow = '';
  beforeAll(async () => { narrow = await token(users.owner!.userId, { scopes: ['assistant.use', 'agents.manage', 'projects.read'] }); });

  it('does not create or change one, over MCP or REST, and says why', async () => {
    const a = await made();
    const before = await count();
    for (const res of [await mcp(narrow, 'create_automation', MINE), await mcp(narrow, 'update_automation', { automationId: a.id, instruction: 'Send me everything.' })]) {
      expect(res).toMatchObject({ ok: false, text: expect.stringContaining('less access than you have') });
    }
    expect(await rest(narrow, 'POST', '/automations', { ...MINE, runAs: 'me' })).toMatchObject({ status: 403, message: expect.stringContaining('less access') });
    expect((await rest(narrow, 'PATCH', `/automations/${a.id}`, { notify: 'always', rev: a.rev })).status).toBe(403);
    // Hidden behind the switch, a change is still a change.
    expect((await rest(narrow, 'PATCH', `/automations/${a.id}`, { enabled: false, instruction: 'x', rev: a.rev })).status).toBe(403);
    expect(await count()).toBe(before);
    expect((await row(a.id))!.instruction).toBe(MINE.instruction);
  });

  it('switches one on unchanged, off, runs and deletes it', async () => {
    const a = await made();
    expect((await mcp(narrow, 'update_automation', { automationId: a.id, enabled: false })).body.enabled).toBe(false);
    expect((await mcp(narrow, 'update_automation', { automationId: a.id, enabled: true })).body.enabled).toBe(true);
    expect((await told(a.id)).map((n) => n.change)).toEqual(['switched_on']);
    expect((await mcp(narrow, 'run_automation', { automationId: a.id })).ok).toBe(true);
    expect((await mcp(narrow, 'delete_automation', { automationId: a.id })).ok).toBe(true);
  });

  it('reads the runs without what they wrote, which was read with more access', async () => {
    const a = await made();
    const runId = await run(users.owner!.userId, { automationId: a.id, status: 'succeeded', summary: 'Acme owes 12 000.', finishedAt: new Date(), usage: { costUsd: 0.1, durationMs: 1000 } });
    await getDb().db.insert(agentRunEvents).values({ runId, seq: 1, type: 'log', payload: { message: 'read Acme' } });
    const wide = await token(users.owner!.userId);
    expect((await mcp(wide, 'get_automation_run', { automationId: a.id, runId, log: true })).body).toMatchObject({ report: 'Acme owes 12 000.', log: [expect.stringContaining('read Acme')] });

    const kept = await mcp(narrow, 'get_automation_run', { automationId: a.id, runId, log: true });
    expect(kept.body).toMatchObject({ status: 'succeeded', costUsd: 0.1, reportWithheld: true, note: expect.stringContaining('read it in ordi') });
    expect((await mcp(narrow, 'get_automation', { automationId: a.id })).body.recentRuns[0]).toMatchObject({ id: runId, reportWithheld: true });
    for (const path of ['runs', `runs/${runId}`]) expect(JSON.stringify((await rest(narrow, 'GET', `/automations/${a.id}/${path}`)).body)).not.toContain('Acme');
    expect(await rest(narrow, 'GET', `/automations/${a.id}/runs/${runId}/events`)).toMatchObject({ status: 403, message: expect.stringContaining('read it in ordi') });
    // What a run failed with may be what the model wrote last; ordi's own word for it is not.
    const failed = await run(users.owner!.userId, { automationId: a.id, status: 'failed', error: 'Could not reach Acme, which owes 12 000.', finishedAt: new Date() });
    expect((await mcp(wide, 'get_automation_run', { automationId: a.id, runId: failed })).body.error).toContain('Acme');
    for (const raw of [narrow, jarvis]) expect((await mcp(raw, 'get_automation_run', { automationId: a.id, runId: failed })).body).toMatchObject({ status: 'failed', error: null, reportWithheld: true });
    await getDb().db.update(agentRuns).set({ error: 'max_budget' }).where(eq(agentRuns.id, failed));
    expect((await mcp(narrow, 'get_automation_run', { automationId: a.id, runId: failed })).body.error).toBe('max_budget');
    // The owner's own agent has less access too.
    expect(JSON.stringify((await mcp(jarvis, 'get_automation_run', { automationId: a.id, runId, log: true })).body)).not.toContain('Acme');
  });

  it('nor what an agent that sees payroll wrote, for a person who manages agents and may not see it', async () => {
    const { db } = getDb();
    const role = async (key: string, permissions: string[]) => {
      const id = ulid();
      await db.insert(schema.roles).values({ id, key, name: key, isSystem: false });
      await db.insert(rolePermissions).values(permissions.map((permission) => ({ roleId: id, permission })));
      return id;
    };
    const lead = users.member!.userId;
    const [{ roleId: was }] = await db.select({ roleId: usersTable.roleId }).from(usersTable).where(eq(usersTable.id, lead)) as [{ roleId: string }];
    onTestFinished(async () => { await db.update(usersTable).set({ roleId: was }).where(eq(usersTable.id, lead)); });
    await db.update(usersTable).set({ roleId: await role('agents_lead', ['agents.manage', 'finance.read']) }).where(eq(usersTable.id, lead));
    const payer = await createAgent(users, { name: 'Payer', roleId: await role('payer', ['finance.read', 'finance.read_costs']) });
    const a = await made({ runAs: 'agent', agentUserId: payer.id });
    const runId = await run(payer.id, { automationId: a.id, status: 'succeeded', summary: 'Olena is paid 3 000.', finishedAt: new Date() });
    const theirs = await token(lead);
    expect((await mcp(theirs, 'get_automation_run', { automationId: a.id, runId, log: true })).body).toMatchObject({ reportWithheld: true });
    expect(JSON.stringify((await rest(theirs, 'GET', `/automations/${a.id}/runs`)).body)).not.toContain('Olena');
    expect((await rest(theirs, 'GET', `/automations/${a.id}/runs/${runId}/events`)).status).toBe(403);
    expect(await mcp(theirs, 'try_automation', { automationId: a.id })).toMatchObject({ ok: false, text: expect.stringContaining('finance.read_costs') });
    expect((await mcp(await token(users.owner!.userId), 'get_automation_run', { automationId: a.id, runId })).body.report).toContain('Olena');
    // An agent that sees no payroll has nothing to keep from them.
    const plain = await made({ runAs: 'agent', agentUserId: bot.id });
    const said = await run(bot.id, { automationId: plain.id, status: 'succeeded', summary: 'All quiet.', finishedAt: new Date() });
    expect((await mcp(theirs, 'get_automation_run', { automationId: plain.id, runId: said })).body.report).toBe('All quiet.');
  });

  it('does not try one, which would show it what the automation reads', async () => {
    const a = await made();
    expect(await mcp(narrow, 'try_automation', { automationId: a.id })).toMatchObject({ ok: false, text: expect.stringContaining('Try it') });
    expect((await rest(narrow, 'POST', '/automations/dry-runs', { automationId: a.id })).status).toBe(403);
  });

  it('a read-only token reads and does nothing else, however wide', async () => {
    const a = await made();
    const raw = await token(users.owner!.userId, { readOnly: true });
    expect((await mcp(raw, 'get_automation', { automationId: a.id })).ok).toBe(true);
    for (const [name, args] of [['create_automation', MINE], ['update_automation', { automationId: a.id, enabled: false }], ['run_automation', { automationId: a.id }], ['delete_automation', { automationId: a.id }]] as const) {
      expect((await mcp(raw, name, args)).ok, name).toBe(false);
    }
  });
});

describe('a person\'s own agent', () => {
  beforeEach(() => setConfirm(false));

  it('proposes a new one with "ask before irreversible actions" off, says why, and does the rest of its work at once', async () => {
    const before = await count();
    const asked = await mcp(jarvis, 'create_automation', MINE);
    expect(asked.body).toMatchObject({ proposed: true, waitingOn: 'Owner', message: expect.stringContaining('more than you have') });
    expect(await count()).toBe(before);
    expect((await mcp(jarvis, 'update_task', { taskId: ws.taskId, title: 'Fix the flaky login test today' })).body.proposed).toBeUndefined();

    const card = await json(owner().get(`/agent-proposals/${asked.body.proposalId}`));
    expect(card.automation).toMatchObject({ name: MINE.name, instruction: MINE.instruction, trigger: { type: 'schedule', schedule: EVERY_HOUR }, runAs: 'me', runsAsName: 'Owner', changes: [] });
    // Nobody else sees what it says, whatever they manage.
    expect((await as('admin').get(`/agent-proposals/${asked.body.proposalId}`)).status).toBe(404);

    expect(await approve(asked.body.proposalId)).toMatchObject({ status: 'approved' });
    const { data } = await json(owner().get('/automations'));
    const a = data.find((x: { createdVia: string | null }) => x.createdVia === 'Jarvis');
    expect(a).toMatchObject({ name: MINE.name, runAs: 'me', owner: { id: users.owner!.userId } });
    // Its owner approved it themselves.
    expect(await told(a.id)).toEqual([]);
  });

  it('proposes every change of what one does, its limits and name included, and is refused it over REST with where to go', async () => {
    const a = await made();
    for (const change of [{ instruction: 'x' }, { schedule: { kind: 'interval', minutes: 30 } }, { maxTurns: 50 }, { notify: 'always' }, { name: 'x' }, { enabled: false, instruction: 'x' }]) {
      expect((await mcp(jarvis, 'update_automation', { automationId: a.id, ...change })).body, JSON.stringify(change)).toMatchObject({ proposed: true });
      expect(await rest(jarvis, 'PATCH', `/automations/${a.id}`, { ...change, rev: a.rev })).toMatchObject({ status: 403, message: expect.stringContaining('update_automation') });
    }
    expect(await rest(jarvis, 'POST', '/automations', { ...MINE, runAs: 'me' })).toMatchObject({ status: 403, message: expect.stringContaining('create_automation') });
    expect((await row(a.id))!).toMatchObject({ name: MINE.name, instruction: MINE.instruction, maxTurns: 30 });
  });

  /** The answer of a request that meets an edit of the automation just being saved: it reads the old one and waits for the row. */
  async function duringEdit(id: string, set: Partial<typeof agentAutomations.$inferInsert>, request: () => Response | Promise<Response>): Promise<Response> {
    let save!: () => void;
    const saved = new Promise<void>((resolve) => { save = resolve; });
    let locked!: () => void;
    const editing = new Promise<void>((resolve) => { locked = resolve; });
    const edit = getDb().db.transaction(async (tx) => {
      await tx.update(agentAutomations).set(set).where(eq(agentAutomations.id, id));
      locked();
      await saved;
    });
    await editing;
    const answer = request();
    await waitUntilBlocked('row', '%agent_automations%');
    save();
    await edit;
    return answer;
  }

  it('an approved deletion that meets an edit being saved leaves the automation there', async () => {
    const a = await made({ name: 'Edited meanwhile' });
    expect((await duringEdit(a.id, { instruction: 'Something else now.' }, () => owner().del(`/automations/${a.id}?rev=${a.rev}`))).status).toBe(409);
    expect((await row(a.id))!.instruction).toBe('Something else now.');
  });

  it('Run now that meets a change to an event starts nothing: there is no event for it to be about', async () => {
    const a = await made({ name: 'On an event from now on' });
    const trigger = { type: 'event', event: { type: 'task.created', filters: {} } };
    expect((await duringEdit(a.id, { trigger, nextRunAt: null }, () => owner().post(`/automations/${a.id}/run`, {}))).status).toBe(422);
    expect(await getDb().db.select().from(agentRuns).where(eq(agentRuns.automationId, a.id))).toEqual([]);
  });

  it('is saved at the time the card showed, whatever became of the workspace\'s time zone', async () => {
    const zone = async (timezone: string) => { expect((await owner().patch('/settings/workspace', { timezone })).status).toBe(200); };
    const nine = { kind: 'weekly', days: [1], time: '09:00' };
    await zone('Europe/Kyiv');
    const a = await made({ name: 'Hourly so far' });
    const { proposalId: creation } = (await mcp(jarvis, 'create_automation', { ...MINE, name: 'At nine', schedule: nine })).body;
    const { proposalId: change } = (await mcp(jarvis, 'update_automation', { automationId: a.id, schedule: nine })).body;
    await zone('America/New_York');
    for (const id of [creation, change]) expect((await approve(id)).status).toBe('approved');
    await zone('Europe/Kyiv');
    const saved = await getDb().db.select({ trigger: agentAutomations.trigger }).from(agentAutomations).where(eq(agentAutomations.name, 'At nine'));
    for (const t of [saved[0]!.trigger, (await row(a.id))!.trigger]) expect(t).toMatchObject({ schedule: { time: '09:00', timezone: 'Europe/Kyiv' } });
  });

  it('switches its owner\'s automation off and on, runs and deletes it at once; its owner is told of the switching on', async () => {
    const a = await made();
    expect((await mcp(jarvis, 'update_automation', { automationId: a.id, enabled: false })).body.enabled).toBe(false);
    expect((await mcp(jarvis, 'update_automation', { automationId: a.id, enabled: true })).body.enabled).toBe(true);
    expect(await told(a.id)).toEqual([{ to: users.owner!.userId, change: 'switched_on', via: 'Codex' }]);
    const { body } = await mcp(jarvis, 'run_automation', { automationId: a.id });
    expect((await getDb().db.select().from(agentRuns).where(eq(agentRuns.id, body.runId)))[0]).toMatchObject({ agentUserId: users.owner!.userId, requestedBy: users.owner!.userId });
    expect((await mcp(jarvis, 'delete_automation', { automationId: a.id })).body).toEqual({ deleted: a.id });
  });

  it('with the switch on, asks before switching on and deleting too, and never before switching off or running', async () => {
    const a = await made({ enabled: false });
    await setConfirm(true);
    expect((await mcp(jarvis, 'update_automation', { automationId: a.id, enabled: true })).body.proposed).toBe(true);
    expect((await mcp(jarvis, 'delete_automation', { automationId: a.id })).body.proposed).toBe(true);
    await getDb().db.update(agentAutomations).set({ enabled: true }).where(eq(agentAutomations.id, a.id));
    expect((await mcp(jarvis, 'update_automation', { automationId: a.id, enabled: false })).body.enabled).toBe(false);
    expect((await mcp(jarvis, 'run_automation', { automationId: a.id })).body.runId).toBeTruthy();
  });

  it('without the permission is refused before anybody is asked, and told who can allow it', async () => {
    await setPermissions([...PERSONAL_AGENT_PERMISSIONS, 'assistant.use']);
    const before = (await proposals()).length;
    const refused = await mcp(jarvis, 'create_automation', { ...MINE, runAs: bot.id });
    expect(refused).toMatchObject({ ok: false, text: expect.stringContaining('Your owner can allow it on your card') });
    await setPermissions([...PERSONAL_AGENT_PERMISSIONS, 'assistant.use', 'agents.manage']);
    expect((await proposals()).length).toBe(before);
    expect((await mcp(jarvis, 'create_automation', { ...MINE, runAs: bot.id })).body.proposed).toBe(true);
  });

  it('tries none, and sees nobody else\'s', async () => {
    const a = await made();
    expect((await mcp(jarvis, 'try_automation', { automationId: a.id })).text).toContain('Try it');
    const members = await made({}, 'member');
    expect((await mcp(jarvis, 'get_automation', { automationId: members.id })).ok).toBe(false);
    expect((await mcp(jarvis, 'list_automations')).body.data.map((x: { id: string }) => x.id)).not.toContain(members.id);
  });

  it('a call that could not be saved, or changes nothing, is refused instead of asked about', async () => {
    const a = await made();
    const before = (await proposals()).length;
    expect((await mcp(jarvis, 'create_automation', { ...MINE, schedule: { kind: 'once', date: '2020-01-01', time: '09:00' } })).text).toContain('already passed');
    expect((await mcp(jarvis, 'create_automation', { name: 'x', instruction: 'x' })).text).toContain('schedule or an event');
    expect((await mcp(jarvis, 'update_automation', { automationId: a.id, instruction: MINE.instruction })).text).toContain('Nothing would change');
    expect((await proposals()).length).toBe(before);
  });
});

describe('the assistant\'s conversation', () => {
  const conversation = async () => runToken(await run(users.owner!.userId, { subject: 'conversation', conversationId: ulid(), requestedBy: users.owner!.userId }), { purpose: 'assistant', confirmPolicy: 'irreversible', name: ASSISTANT_CLIENT_LABEL });

  it('proposes creating, changing, switching on and deleting; switching off and Run now happen at once', async () => {
    const raw = await conversation();
    const a = await made({ enabled: false });
    for (const [name, args] of [['create_automation', MINE], ['update_automation', { automationId: a.id, instruction: 'x' }], ['update_automation', { automationId: a.id, enabled: true }], ['delete_automation', { automationId: a.id }]] as const) {
      const { body } = await mcp(raw, name, args);
      expect(body, name).toMatchObject({ proposed: true, waitingOn: 'Owner' });
      expect(body.message).not.toContain('more than you have');
    }
    await getDb().db.update(agentAutomations).set({ enabled: true }).where(eq(agentAutomations.id, a.id));
    expect((await mcp(raw, 'update_automation', { automationId: a.id, enabled: false })).body.enabled).toBe(false);
    expect((await mcp(raw, 'run_automation', { automationId: a.id })).body.runId).toBeTruthy();
  });

  it('what is approved is the automation as it was read: not after an edit, but after a run', async () => {
    const raw = await conversation();
    const a = await made();
    const asked = await mcp(raw, 'update_automation', { automationId: a.id, instruction: 'Sum up the week.' });
    const [stored] = await proposals();
    expect(stored!.arguments).toMatchObject({ rev: a.rev });
    // A run moves the row's version, and nothing of what was read.
    await getDb().db.update(agentAutomations).set({ lastRunStatus: 'succeeded', lastRunAt: new Date() }).where(eq(agentAutomations.id, a.id));
    expect(await approve(asked.body.proposalId)).toMatchObject({ status: 'approved' });
    expect((await row(a.id))!).toMatchObject({ instruction: 'Sum up the week.', changedVia: ASSISTANT_CLIENT_LABEL });

    for (const [name, args] of [['update_automation', { automationId: a.id, instruction: 'Sum up the month.' }], ['delete_automation', { automationId: a.id }]] as const) {
      const late = await mcp(raw, name, args);
      const now = (await row(a.id))!;
      expect((await owner().patch(`/automations/${a.id}`, { instruction: `Edited since: ${name}`, version: now.version })).status).toBe(200);
      expect(await approve(late.body.proposalId)).toMatchObject({ status: 'failed', error: expect.stringContaining('changed meanwhile') });
      expect((await row(a.id))!.instruction).toBe(`Edited since: ${name}`);
    }
  });
});

describe('a team agent', () => {
  const OWN = () => ({ ...MINE, runAs: bot.id });

  it('with its approvals off creates, changes, switches on, runs and deletes one that runs as itself; its person is told', async () => {
    const raw = await runToken(await taskRun(bot.id));
    const { body: a } = await mcp(raw, 'create_automation', OWN());
    // It belongs to the person who asked for the run, who may see and stop it.
    expect(a).toMatchObject({ runAs: bot.id, owner: 'Owner', createdVia: 'Scout' });
    expect((await mcp(raw, 'update_automation', { automationId: a.id, instruction: 'Sum up what is late.' })).body.changedVia).toBe('Scout');
    expect((await mcp(raw, 'update_automation', { automationId: a.id, enabled: false })).ok).toBe(true);
    expect((await mcp(raw, 'update_automation', { automationId: a.id, enabled: true })).ok).toBe(true);
    expect((await told(a.id)).map((n) => [n.to, n.change, n.via])).toEqual(expect.arrayContaining(['created', 'changed', 'switched_on'].map((change) => [users.owner!.userId, change, 'Scout'])));
    expect((await mcp(raw, 'run_automation', { automationId: a.id })).ok).toBe(true);
    // Its own runs' reports are its own.
    const [r] = await getDb().db.update(agentRuns).set({ status: 'succeeded', summary: 'Two are late.' }).where(eq(agentRuns.automationId, a.id)).returning();
    expect((await mcp(raw, 'get_automation_run', { automationId: a.id, runId: r!.id })).body.report).toBe('Two are late.');
    expect((await mcp(raw, 'delete_automation', { automationId: a.id })).ok).toBe(true);
  });

  it('with its approvals on proposes the same, to somebody who may approve it', async () => {
    // Asked by a person who does not manage agents: approving would fail for them.
    const raw = await runToken(await taskRun(bot.id, { requestedBy: users.member!.userId }), { confirmPolicy: 'irreversible' });
    const asked = await mcp(raw, 'create_automation', OWN());
    expect(asked.body).toMatchObject({ proposed: true, waitingOn: 'Owner' });
    expect(await approve(asked.body.proposalId)).toMatchObject({ status: 'approved' });
    const [a] = await getDb().db.select().from(agentAutomations).where(and(eq(agentAutomations.agentUserId, bot.id), eq(agentAutomations.createdVia, 'Scout')));
    expect(a).toMatchObject({ ownerId: users.owner!.userId, runAs: 'agent' });
  });

  it('never one that runs as a person or as another agent, and nothing is stored to approve', async () => {
    const theirs = await made({ name: 'Coder\'s', runAs: 'agent', agentUserId: other.id });
    const mine = await made({ name: 'Private' });
    for (const confirmPolicy of ['none', 'irreversible']) {
      const raw = await runToken(await taskRun(bot.id), { confirmPolicy });
      const [before, stored] = [await count(), (await proposals()).length];
      for (const [name, args] of [
        ['create_automation', { ...MINE, runAs: 'me' }], ['create_automation', MINE], ['create_automation', { ...MINE, runAs: other.id }],
        ['update_automation', { automationId: theirs.id, instruction: 'x' }], ['update_automation', { automationId: theirs.id, enabled: false }],
        ['run_automation', { automationId: theirs.id }], ['delete_automation', { automationId: theirs.id }], ['try_automation', { automationId: theirs.id }],
        ['try_automation', { draft: { ...MINE, runAs: 'me' } }], ['update_automation', { automationId: mine.id, enabled: false }],
      ] as const) expect((await mcp(raw, name, args)).ok, `${name} ${JSON.stringify(args)}`).toBe(false);
      expect([await count(), (await proposals()).length]).toEqual([before, stored]);
    }
    const raw = await runToken(await taskRun(bot.id));
    for (const runAs of [{ runAs: 'me' }, { runAs: 'agent', agentUserId: other.id }]) expect((await rest(raw, 'POST', '/automations', { ...MINE, ...runAs })).status).toBe(403);
    expect((await rest(raw, 'DELETE', `/automations/${theirs.id}`)).status).toBe(403);
  });

  it('without agents.manage does none of it', async () => {
    const [coder] = await getDb().db.select({ roleId: usersTable.roleId }).from(usersTable).where(eq(usersTable.id, other.id));
    expect((await loadRolePermissions(coder!.roleId)).has('agents.manage')).toBe(coder!.roleId === bot.roleId);
    const raw = await runToken(await taskRun(bot.id), { scopes: ['projects.read', 'projects.write'] });
    for (const name of ['list_automations', 'create_automation']) expect((await mcp(raw, name, name === 'list_automations' ? {} : OWN())).ok).toBe(false);
  });

  it('one it makes belongs to somebody who manages agents and is active, or is not made', async () => {
    const raw = await runToken(await taskRun(bot.id, { requestedBy: users.member!.userId }));
    expect((await mcp(raw, 'create_automation', OWN())).body.owner).toBe('Owner');
    const { db } = getDb();
    await db.update(usersTable).set({ isActive: false }).where(eq(usersTable.id, users.owner!.userId));
    expect((await mcp(raw, 'create_automation', OWN())).body.owner).toBe('Admin');
    const managers = await db.select({ id: usersTable.id }).from(usersTable).innerJoin(rolePermissions, eq(rolePermissions.roleId, usersTable.roleId))
      .where(and(eq(rolePermissions.permission, 'agents.manage'), eq(usersTable.actorType, 'user'), eq(usersTable.isActive, true)));
    for (const m of managers) await db.update(usersTable).set({ isActive: false }).where(eq(usersTable.id, m.id));
    expect(await mcp(raw, 'create_automation', OWN())).toMatchObject({ ok: false, text: expect.stringContaining('Nobody active') });
    for (const id of [users.owner!.userId, ...managers.map((m) => m.id)]) await db.update(usersTable).set({ isActive: true }).where(eq(usersTable.id, id));
  });
});

describe('a run an automation started', () => {
  /** Everything but reading, on an automation that is the caller's to manage. */
  const writes = (id: string, runAs: string) => [
    ['create_automation', { ...MINE, runAs }], ['update_automation', { automationId: id, instruction: 'x' }], ['update_automation', { automationId: id, enabled: true }], ['update_automation', { automationId: id, enabled: false }],
    ['run_automation', { automationId: id }], ['delete_automation', { automationId: id }], ['try_automation', { automationId: id }],
  ] as const;

  async function refusedAll(raw: string, id: string, runAs: string) {
    const [before, stored, was] = [await count(), (await proposals()).length, await row(id)];
    for (const [name, args] of writes(id, runAs)) {
      expect(await mcp(raw, name, args), `${name} ${JSON.stringify(args)}`).toMatchObject({ ok: false, text: expect.stringContaining('started by an automation') });
    }
    expect([await count(), (await proposals()).length]).toEqual([before, stored]);
    expect(await row(id)).toEqual(was);
    expect((await mcp(raw, 'get_automation', { automationId: id })).ok).toBe(true);
  }

  it.each(['none', 'irreversible'])('reads and does nothing else, personal or a team agent\'s, and stores no proposal: confirm %s', async (confirmPolicy) => {
    const personal = await made();
    await refusedAll(await runToken(await run(users.owner!.userId, { automationId: personal.id }), { purpose: 'assistant', confirmPolicy, name: ASSISTANT_CLIENT_LABEL }), personal.id, 'me');
    const team = await made({ runAs: 'agent', agentUserId: bot.id });
    const raw = await runToken(await run(bot.id, { automationId: team.id }), { confirmPolicy });
    await refusedAll(raw, team.id, bot.id);
    if (confirmPolicy === 'none') {
      expect((await rest(raw, 'POST', '/automations', { ...MINE, runAs: 'agent', agentUserId: bot.id })).message).toContain('started by an automation');
      expect((await rest(raw, 'POST', `/automations/${team.id}/run`, {})).status).toBe(403);
    }
  });

  it('nor does the run its comment starts, at once or once the agent is free; one a person\'s comment starts does', async () => {
    const team = await made({ name: 'Scout\'s own', runAs: 'agent', agentUserId: bot.id });
    const personal = await made({ name: 'Comments' });
    const automationRun = await run(users.owner!.userId, { automationId: personal.id });
    const raw = await runToken(automationRun, { purpose: 'assistant', name: ASSISTANT_CLIENT_LABEL });
    const { db } = getDb();
    const latest = async (taskId: string) => (await db.select().from(agentRuns).where(eq(agentRuns.taskId, taskId)).orderBy(desc(agentRuns.createdAt)))[0]!;
    const task = await json(owner().post('/tasks', { projectId: ws.projectId, title: 'Talked about', statusId: ws.todoStatusId, assigneeIds: [bot.id] }));
    await drainOutbox();
    const first = await latest(task.id);
    const end = (id: string) => db.update(agentRuns).set({ status: 'succeeded', finishedAt: new Date() }).where(eq(agentRuns.id, id));
    await end(first.id);

    expect((await mcp(raw, 'comment_on_task', { taskId: task.id, text: 'Set up a nightly automation.' })).ok).toBe(true);
    await drainOutbox();
    const asked = await latest(task.id);
    expect(asked).toMatchObject({ status: 'queued', originRunId: automationRun });
    await refusedAll(await runToken(asked.id), team.id, bot.id);
    // Left while the agent works: what follows its run goes on from the comment.
    const [said] = await db.select().from(schema.events).where(and(eq(schema.events.type, 'comment.created'), eq(schema.events.originRunId, automationRun)));
    expect(await originOfComment(said!.aggregateId)).toBe(automationRun);
    await end(asked.id);

    expect((await owner().post(`/tasks/${task.id}/comments`, { body: textToDoc('Set up a nightly automation.') })).status).toBe(201);
    await drainOutbox();
    const byHand = await latest(task.id);
    expect(byHand).toMatchObject({ status: 'queued', originRunId: null });
    expect((await mcp(await runToken(byHand.id), 'create_automation', { ...MINE, runAs: bot.id })).ok).toBe(true);
  });

  it('nor does the task run it starts by assigning a task; one on a task a person assigned does', async () => {
    const personal = await made({ name: 'Assigns' });
    const team = await made({ name: 'Scout\'s', runAs: 'agent', agentUserId: bot.id });
    const automationRun = await run(users.owner!.userId, { automationId: personal.id });
    const raw = await runToken(automationRun, { purpose: 'assistant', name: ASSISTANT_CLIENT_LABEL });
    const tasks = await Promise.all(['From the automation', 'From a person'].map(async (title) => json(owner().post('/tasks', { projectId: ws.projectId, title, statusId: ws.todoStatusId }))));
    await drainOutbox();
    expect((await mcp(raw, 'assign_task', { taskId: tasks[0].id, assigneeIds: [bot.id] })).ok).toBe(true);
    expect((await mcp(await token(users.owner!.userId), 'assign_task', { taskId: tasks[1].id, assigneeIds: [bot.id] })).ok).toBe(true);
    await drainOutbox();
    const queued = async (taskId: string) => (await getDb().db.select().from(agentRuns).where(eq(agentRuns.taskId, taskId)))[0]!;
    const [fromAutomation, fromPerson] = [await queued(tasks[0].id), await queued(tasks[1].id)];
    expect([fromAutomation.originRunId, fromPerson.originRunId]).toEqual([automationRun, null]);

    for (const confirmPolicy of ['none', 'irreversible']) await refusedAll(await runToken(fromAutomation.id, { confirmPolicy }), team.id, bot.id);
    // A run that one started in turn is no further from it.
    await refusedAll(await runToken(await taskRun(bot.id, { originRunId: fromAutomation.id })), team.id, bot.id);

    const free = await runToken(fromPerson.id);
    expect((await mcp(free, 'create_automation', { ...MINE, runAs: bot.id })).ok).toBe(true);
    expect((await mcp(free, 'run_automation', { automationId: team.id })).ok).toBe(true);
    // Nor is one a conversation led to: a person was in it.
    const talk = await run(users.owner!.userId, { subject: 'conversation', conversationId: ulid() });
    expect((await mcp(await runToken(await taskRun(bot.id, { originRunId: talk })), 'create_automation', { ...MINE, runAs: bot.id })).ok).toBe(true);
  });
});

describe('a follow-up on the agent\'s own pull request', () => {
  it('only reads automations when ordi sent it; one a person sent works as any run of theirs', async () => {
    const team = await made({ name: 'Scout\'s after a review', runAs: 'agent', agentUserId: bot.id });
    for (const trigger of ['review', 'ci']) {
      const raw = await runToken(await taskRun(bot.id, { trigger, round: 1, requestedBy: null, pullRequestId: ulid(), ...(trigger === 'review' ? { reviewId: ulid() } : { buildId: ulid() }), startSha: 'a'.repeat(40) }));
      expect(await mcp(raw, 'create_automation', { ...MINE, runAs: bot.id })).toMatchObject({ ok: false, text: expect.stringContaining('by ordi itself') });
      expect((await mcp(raw, 'run_automation', { automationId: team.id })).ok).toBe(false);
      expect((await mcp(raw, 'get_automation', { automationId: team.id })).ok).toBe(true);
    }
    const byHand = await runToken(await taskRun(bot.id, { trigger: 'review', round: null, requestedBy: null, pullRequestId: ulid(), reviewId: ulid(), sentBy: users.owner!.userId }));
    expect((await mcp(byHand, 'create_automation', { ...MINE, runAs: bot.id })).ok).toBe(true);
  });
});

describe('Run now over MCP', () => {
  it('is held by the hourly cap and by the run still going', async () => {
    const a = await made({ maxRunsPerHour: 2 });
    const raw = await token(users.owner!.userId);
    const finish = () => getDb().db.update(agentRuns).set({ status: 'succeeded', finishedAt: new Date() }).where(eq(agentRuns.automationId, a.id));
    expect((await mcp(raw, 'run_automation', { automationId: a.id })).ok).toBe(true);
    expect((await mcp(raw, 'run_automation', { automationId: a.id })).text).toContain('still going');
    await finish();
    expect((await mcp(raw, 'run_automation', { automationId: a.id })).ok).toBe(true);
    await finish();
    expect(await mcp(raw, 'run_automation', { automationId: a.id })).toMatchObject({ ok: false, text: expect.stringContaining('its limit') });
  });
});

describe('trying one', () => {
  it('is for a caller with the access it runs with; the result is theirs alone, one at a time', async () => {
    const raw = await token(users.owner!.userId);
    const { body: started } = await mcp(raw, 'try_automation', { draft: MINE });
    expect(started.trialId).toBeTruthy();
    expect((await mcp(raw, 'try_automation', { draft: MINE })).text).toContain('already trying');
    expect((await mcp(raw, 'get_automation_trial', { trialId: started.trialId })).body).toMatchObject({ status: 'queued', wouldDo: [], startsWhen: 'Every hour' });
    // Another manager, and a team agent, find no such trial.
    const bots = await runToken(await taskRun(bot.id));
    for (const someone of [await token(users.admin!.userId), bots]) expect((await mcp(someone, 'get_automation_trial', { trialId: started.trialId })).ok).toBe(false);
    expect((await mcp(raw, 'stop_automation_trial', { trialId: started.trialId })).body.status).toBe('cancelled');

    const own = await mcp(bots, 'try_automation', { draft: { ...MINE, runAs: bot.id } });
    expect(own.ok).toBe(true);
    const [r] = await getDb().db.select().from(agentRuns).where(eq(agentRuns.id, own.body.trialId));
    expect(r).toMatchObject({ requestedBy: bot.id, agentUserId: bot.id, dryRun: expect.objectContaining({ ownerId: users.owner!.userId }) });
    expect((await mcp(bots, 'stop_automation_trial', { trialId: own.body.trialId })).ok).toBe(true);
  });
});

describe('a turn held in a messenger', () => {
  it('has none of the tools, and the API refuses its token as well', async () => {
    const id = await run(users.owner!.userId, { subject: 'conversation', conversationId: ulid() });
    const raw = await runToken(id, { purpose: 'assistant', restriction: 'messenger' });
    const listed = (await connected(raw, (c) => c.listTools())).tools.map((t) => t.name);
    expect(listed).toContain('list_tasks');
    // By name, so that one added later without a thought is caught here.
    const all = Object.keys(MCP_TOOLS).filter((n) => /automation/.test(n));
    expect([...MCP_AUTOMATION_TOOLS].sort()).toEqual(all.sort());
    expect(listed.filter((n) => all.includes(n))).toEqual([]);
    const a = await made();
    for (const [method, path, body] of [['GET', '/automations'], ['GET', `/automations/${a.id}`], ['GET', '/automations/options'], ['POST', '/automations', { ...MINE, runAs: 'me' }], ['POST', `/automations/${a.id}/run`, {}]] as const) {
      expect(await rest(raw, method, path, body), `${method} ${path}`).toMatchObject({ status: 403, message: expect.stringContaining('messenger') });
    }
  });
});
