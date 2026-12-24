/**
 * Scheduled automations (plan 2026-11-28-001, U6): AE6, a weekly schedule
 * across the change from summer time in Europe/Kyiv, catch-up runs once, a
 * disabled agent stops a team automation, a deactivated owner stops a
 * personal one, who may make and see which automation, Run now, the
 * notify policy, and the ticker's SKIP LOCKED with two tickers.
 *
 * The clock is frozen (Date faked, the ticker given its `now`) at moments
 * in the past, so sessions seeded at the real time stay valid. Runs are
 * played by a fake runtime through the real hosted MCP endpoint, so the
 * app listens on a real port for this file.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve, type ServerType } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { getDb, schema, eq, and, inArray } from '@ordi/db';
import { ASSISTANT_CLIENT_LABEL, automationInputSchema, nextScheduledRun, zonedInstant } from '@ordi/shared';
import { app, resetDb, seedRolesAndUsers, reqAs, json } from './helpers';
import { addCredential, createAgent, setupWorkspace } from './agents-helpers';
import { AUTOMATION_REPORT_SCHEMA, setRuntimeAdapter, type RuntimeAdapter, type RuntimeOutcome, type RuntimeRunInput, type RuntimeUsage } from '../domains/agents/runtime';
import { setGitRunner } from '../domains/agents/workspace';
import { executeRun } from '../workers/agent-runs';
import { agentActor, localRunBackend, toClaimedRun } from '../domains/agents/run-service';
import { recordRunEvent } from '../domains/agents/run-events';
import { createAutomation, runAutomationTicker, writtenVia } from '../domains/automations/service';
import { env } from '../env';
import { generateToken, sha256 } from '../lib/crypto';
import { ulid } from 'ulid';

let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;
let http: ServerType;
let workDir = '';
const savedPort = env.port;
const savedWorkDir = env.agentWorkDir;
let restoreAdapter: (() => void) | null = null;

const usage: RuntimeUsage = { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0, costUsd: 0.03, turns: 2, durationMs: 4_000 };
const as = (key: string) => reqAs(users[key]!.cookie);
const { agentAutomations, agentRuns, apiTokens, activityLog } = schema;

/** Freeze the clock at `iso`; the ticker is given the same moment. */
function at(iso: string): Date {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(iso));
  return new Date(iso);
}

type Play = (input: RuntimeRunInput, mcp: Client) => Promise<Partial<RuntimeOutcome>>;

/** A runtime that plays the model through the ordi MCP server the run was given, with the run's own token. */
function playing(play: Play) {
  const seen: RuntimeRunInput[] = [];
  const adapter: RuntimeAdapter = {
    runtime: 'claude_code',
    available: async () => ({ ok: true, version: 'test', error: null }),
    verify: async () => ({ ok: true, error: null, model: 'test' }),
    suggestBranchSlug: async () => null,
    run: async (input) => {
      seen.push(input);
      const server = input.mcpServers.ordi as { url: string; headers: Record<string, string> };
      const mcp = new Client({ name: 'fake-model', version: '0' });
      await mcp.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: server.headers } }));
      try {
        const out = await play(input, mcp);
        return { status: 'succeeded', sessionId: 'session-1', message: '', error: null, usage, retryAt: null, report: null, ...out } satisfies RuntimeOutcome;
      } finally {
        await mcp.close();
      }
    },
  };
  restoreAdapter = setRuntimeAdapter(adapter);
  return seen;
}

const report = (summary: string, status: 'done' | 'needs_input' = 'done', question: string | null = null): Partial<RuntimeOutcome> => ({
  status: status === 'done' ? 'succeeded' : 'needs_input', message: summary,
  report: { status, summary, verification: null, risks: null, prUrl: null, branch: null, question },
});

/** The queued run, claimed and executed by the in-process worker end to end. */
async function execute(runId: string): Promise<void> {
  const { db } = getDb();
  const [row] = await db.update(agentRuns).set({ status: 'claimed', workerId: 'automation-test-worker', claimedAt: new Date(), attempts: 1 })
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.status, 'queued'))).returning();
  if (!row) throw new Error(`run ${runId} is not queued`);
  await executeRun(localRunBackend, toClaimedRun(row));
}

/** An API token of the person's, as a CLI or a connected client holds one. */
async function apiToken(key: string, scopes: string[]): Promise<string> {
  const raw = `ordi_${generateToken(24)}`;
  await getDb().db.insert(apiTokens).values({
    id: ulid(), userId: users[key]!.userId, name: 'CLI', hash: sha256(raw), prefix: raw.slice(0, 12), scopes, readOnly: false,
  });
  return raw;
}

const withToken = (raw: string, path: string) => app.request(`/api/v1${path}`, { headers: { authorization: `Bearer ${raw}` } });

/** What the activity log holds of a record, as one text. */
async function audit(entityId: string): Promise<string> {
  return JSON.stringify(await getDb().db.select().from(activityLog).where(eq(activityLog.entityId, entityId)));
}

async function automationRow(id: string) {
  const [row] = await getDb().db.select().from(agentAutomations).where(eq(agentAutomations.id, id));
  return row!;
}

async function runsOf(id: string) {
  return getDb().db.select().from(agentRuns).where(eq(agentRuns.automationId, id)).orderBy(agentRuns.createdAt);
}

async function create(key: string, body: Record<string, unknown>) {
  const res = await as(key).post('/automations', {
    name: 'Weekly review', instruction: 'Summarize my open deals and what is due this week.', runAs: 'me',
    schedule: { kind: 'weekly', days: [1], time: '09:00' }, ...body,
  });
  if (res.status !== 201) throw new Error(`automation not created: ${res.status} ${await res.text()}`);
  return json(res);
}

beforeAll(async () => {
  await resetDb();
  workDir = await mkdtemp(join(tmpdir(), 'ordi-automations-'));
  env.agentWorkDir = workDir;
  users = await seedRolesAndUsers();
  await setupWorkspace(users, 'AUT');
  await addCredential(users, { label: 'Primary', secret: 'sk-ant-automation-primary-key', slot: 'primary' });
  setGitRunner(async () => ({ stdout: '', stderr: '' }));
  expect((await as('owner').patch('/assistant/settings', { enabled: true })).status).toBe(200);
  http = serve({ fetch: app.fetch, port: 0 });
  await new Promise<void>((resolve) => (http.listening ? resolve() : http.once('listening', () => resolve())));
  env.port = (http.address() as AddressInfo).port;
});

afterEach(async () => {
  vi.useRealTimers();
  restoreAdapter?.();
  restoreAdapter = null;
  // Every scenario starts with no automation due and no run queued.
  const { db } = getDb();
  await db.update(agentAutomations).set({ enabled: false });
  await db.update(agentRuns).set({ status: 'cancelled' }).where(inArray(agentRuns.status, ['queued', 'claimed', 'running', 'waiting_quota']));
});

afterAll(async () => {
  env.port = savedPort;
  env.agentWorkDir = savedWorkDir;
  await new Promise<void>((resolve) => http.close(() => resolve()));
  await rm(workDir, { recursive: true, force: true });
});

describe('AE6 – a weekly personal automation', () => {
  it('runs once when Monday 09:00 Kyiv passes, as its owner, and leaves the summary in their Inbox', async () => {
    // Saturday 21 November 2026, noon in Kyiv.
    at('2026-11-21T10:00:00Z');
    const automation = await create('member', {});
    expect(automation.schedule).toEqual({ kind: 'weekly', days: [1], time: '09:00', timezone: 'Europe/Kyiv' });
    expect(automation.nextRunAt).toBe('2026-11-23T07:00:00.000Z'); // 09:00 EET
    expect(automation).toMatchObject({ runAs: 'me', maxTurns: 30, maxRunMinutes: 10, maxRunsPerHour: 10, notify: 'when_found' });

    // A minute before: nothing.
    expect((await runAutomationTicker(at('2026-11-23T06:59:00Z'))).queued).toEqual([]);
    // Monday 09:00 passes: one run, and the next one a week later.
    const tick = await runAutomationTicker(at('2026-11-23T07:00:20Z'));
    expect(tick.queued).toHaveLength(1);
    expect((await runAutomationTicker(at('2026-11-23T07:01:20Z'))).queued).toEqual([]);
    const [run] = await runsOf(automation.id);
    expect(run).toMatchObject({ subject: 'automation', agentUserId: users.member!.userId, trigger: 'schedule', requestedBy: users.member!.userId, runtime: 'claude_code' });
    expect((await automationRow(automation.id)).nextRunAt?.toISOString()).toBe('2026-11-30T07:00:00.000Z');

    const seen = playing(async (input, mcp) => {
      // The run reaches ordi as the owner: their own tasks answer.
      const mine = await mcp.callTool({ name: 'list_my_tasks', arguments: {} });
      expect(mine.isError).toBeFalsy();
      return report('No open deals. Due this week: [AUT-1](https://ordi.test/projects/x/tasks/y).');
    });
    await execute(run!.id);

    const input = seen[0]!;
    expect(input.prompt).toContain('<ordi_automation>');
    expect(input.prompt).toContain('Every Monday at 09:00, Kyiv time');
    expect(input.prompt).toContain('Now: Monday, 2026-11-23 09:01 (Europe/Kyiv)'); // the clock the run starts at
    expect(input.prompt).toContain('Started by: the schedule');
    expect(input.prompt.endsWith('Summarize my open deals and what is due this week.')).toBe(true);
    expect(input.systemAppend).toContain('Nobody is in this conversation while it runs');
    expect(input.systemAppend).toContain('recorded as Member via ordi assistant');
    expect(input.builtInTools).toBe(false);
    expect(input.reportSchema).toBe(AUTOMATION_REPORT_SCHEMA);
    expect(input.maxTurns).toBe(30);

    const [after] = await runsOf(automation.id);
    expect(after).toMatchObject({ status: 'succeeded', summary: expect.stringContaining('No open deals') });
    // An assistant turn of the owner: their token, named for the assistant, revoked at the end.
    const [token] = await getDb().db.select().from(apiTokens).where(eq(apiTokens.id, after!.tokenId!));
    expect(token).toMatchObject({ userId: users.member!.userId, name: ASSISTANT_CLIENT_LABEL, purpose: 'assistant', confirmPolicy: 'irreversible' });
    expect(token!.revokedAt).not.toBeNull();
    expect((await automationRow(automation.id)).lastRunStatus).toBe('succeeded');

    const inbox = await json(as('member').get('/inbox'));
    expect(inbox.automationReports).toHaveLength(1);
    expect(inbox.automationReports[0]).toMatchObject({
      id: run!.id, status: 'succeeded', summary: expect.stringContaining('No open deals'), automation: { id: automation.id, name: 'Weekly review' },
    });
    expect((await json(as('owner').get('/inbox'))).automationReports).toEqual([]);
    // The run counts against the owner's assistant use this month.
    expect((await json(as('member').get('/assistant'))).usage.turns).toBeGreaterThanOrEqual(1);
    // Its log is readable from the automation, by its owner.
    const events = await json(as('member').get(`/automations/${automation.id}/runs/${run!.id}/events`));
    expect(events.data.some((e: { type: string }) => e.type === 'result')).toBe(true);
  });
});

describe('what made it', () => {
  it('says the client or agent that wrote it, and nothing for a person\'s own hand', async () => {
    const byHand = await create('member', { name: 'By hand' });
    expect(byHand).toMatchObject({ createdVia: null, changedVia: null });

    const { userId } = users.member!;
    const session = (await agentActor(userId))!;
    const client = { ...session, tokenScopes: [...session.access.permissions], tokenName: 'Claude Code' };
    const made = await createAutomation(client, automationInputSchema.parse({ name: 'By a client', instruction: 'Look.', runAs: 'me', schedule: { kind: 'interval', minutes: 60 } }));
    expect(made).toMatchObject({ createdVia: 'Claude Code', changedVia: null, owner: { id: userId } });
    expect(writtenVia({ ...client, clientLabel: ASSISTANT_CLIENT_LABEL })).toBe(ASSISTANT_CLIENT_LABEL);
    expect(writtenVia({ ...client, actorType: 'agent', name: 'Coder', tokenName: 'run-1' })).toBe('Coder');
  });

  it('follows the last change of its instruction or trigger, and forgets it after a change by hand', async () => {
    const a = await create('member', { name: 'Changed by many' });
    await getDb().db.update(agentAutomations).set({ createdVia: 'Codex', changedVia: 'ordi assistant' }).where(eq(agentAutomations.id, a.id));
    const patch = async (body: Record<string, unknown>) =>
      json(as('member').patch(`/automations/${a.id}`, { version: (await automationRow(a.id)).version, ...body }));
    // A new name, or the form saved as it was, says nothing about what it does.
    expect(await patch({ name: 'Renamed', instruction: a.instruction, schedule: a.schedule })).toMatchObject({ createdVia: 'Codex', changedVia: 'ordi assistant' });
    expect(await patch({ instruction: 'Something else.' })).toMatchObject({ createdVia: 'Codex', changedVia: null });
    await getDb().db.update(agentAutomations).set({ changedVia: 'ordi assistant' }).where(eq(agentAutomations.id, a.id));
    expect(await patch({ schedule: { kind: 'interval', minutes: 30 } })).toMatchObject({ createdVia: 'Codex', changedVia: null });
  });
});

describe('schedules', () => {
  it('keeps a weekly Monday 09:00 at 09:00 Kyiv time across the change from summer time', async () => {
    // Sunday 18 October 2026: Kyiv is on summer time (UTC+3) until the 25th.
    at('2026-10-18T09:00:00Z');
    const automation = await create('member', { name: 'Across DST' });
    expect(automation.nextRunAt).toBe('2026-10-19T06:00:00.000Z'); // 09:00 EEST
    const tick = await runAutomationTicker(at('2026-10-19T06:00:30Z'));
    expect(tick.queued).toHaveLength(1);
    // The clocks go back on the 25th: the next Monday 09:00 is an hour later in UTC.
    expect((await automationRow(automation.id)).nextRunAt?.toISOString()).toBe('2026-10-26T07:00:00.000Z');

    const weekly = { kind: 'weekly' as const, days: [1], time: '09:00', timezone: 'Europe/Kyiv' };
    // And forward again in spring (28 March 2027).
    expect(nextScheduledRun(weekly, new Date('2027-03-22T07:00:30Z'))?.toISOString()).toBe('2027-03-29T06:00:00.000Z');
    // A time the clocks skip runs an hour later; one they repeat runs once.
    expect(zonedInstant('2027-03-28', '03:30', 'Europe/Kyiv').toISOString()).toBe('2027-03-28T01:30:00.000Z');
    expect(nextScheduledRun({ ...weekly, days: [7], time: '03:30' }, new Date('2026-10-24T12:00:00Z'))?.toISOString()).toBe('2026-10-25T01:30:00.000Z');
  });

  it('runs a missed window once on catch-up, not once per missed slot', async () => {
    at('2026-11-20T10:00:00Z');
    const interval = await create('member', { name: 'Every 15', schedule: { kind: 'interval', minutes: 15 } });
    const weekly = await create('member', { name: 'Missed Monday' });
    // ordi was down: the interval's slot two hours ago, the weekly one three weeks ago.
    const { db } = getDb();
    await db.update(agentAutomations).set({ nextRunAt: new Date('2026-11-20T08:00:00Z') }).where(eq(agentAutomations.id, interval.id));
    await db.update(agentAutomations).set({ nextRunAt: new Date('2026-11-02T07:00:00Z') }).where(eq(agentAutomations.id, weekly.id));

    const tick = await runAutomationTicker(new Date('2026-11-20T10:07:00Z'));
    expect(tick.queued).toHaveLength(2);
    expect(await runsOf(interval.id)).toHaveLength(1);
    expect(await runsOf(weekly.id)).toHaveLength(1);
    // The interval keeps its rhythm from the missed slot; the weekly one waits for next Monday.
    expect((await automationRow(interval.id)).nextRunAt?.toISOString()).toBe('2026-11-20T10:15:00.000Z');
    expect((await automationRow(weekly.id)).nextRunAt?.toISOString()).toBe('2026-11-23T07:00:00.000Z');
    // Due again while the first run still goes: skipped and counted, not started beside it.
    const busy = await runAutomationTicker(new Date('2026-11-20T10:15:10Z'));
    expect(busy).toMatchObject({ queued: [], skipped: 1 });
    expect((await json(as('member').get(`/automations/${interval.id}`))).skipped).toEqual({ total: 1, reasons: { busy: 1 } });
  });

  it('refuses an interval under 15 minutes and a single run in the past', async () => {
    at('2026-11-20T10:00:00Z');
    expect((await as('member').post('/automations', {
      name: 'Too often', instruction: 'x', runAs: 'me', schedule: { kind: 'interval', minutes: 5 },
    })).status).toBe(400);
    expect((await as('member').post('/automations', {
      name: 'Past', instruction: 'x', runAs: 'me', schedule: { kind: 'once', date: '2026-11-19', time: '09:00' },
    })).status).toBe(400);
  });
});

describe('stopping', () => {
  it('a disabled agent stops its team automation, which says why', async () => {
    at('2026-11-20T10:00:00Z');
    const agent = await createAgent(users, { name: 'Pipeline Bot' });
    const automation = await create('owner', { name: 'Team review', runAs: 'agent', agentUserId: agent.id });
    expect((await as('owner').post(`/agents/${agent.id}/disable`)).status).toBe(200);
    // Seen at once on the card, before the schedule comes round.
    expect((await json(as('owner').get(`/automations/${automation.id}`))).stoppedReason).toBe('agent_disabled');
    expect((await as('owner').post(`/automations/${automation.id}/run`)).status).toBe(422);

    const tick = await runAutomationTicker(new Date('2026-11-23T07:00:30Z'));
    expect(tick).toMatchObject({ queued: [], stopped: 1 });
    expect(await runsOf(automation.id)).toHaveLength(0);
    expect(await automationRow(automation.id)).toMatchObject({ enabled: false, stoppedReason: 'agent_disabled' });
    const logged = await getDb().db.select().from(activityLog).where(and(eq(activityLog.entityId, automation.id), eq(activityLog.action, 'stopped')));
    expect(logged).toHaveLength(1);
    // Switching it on again waits for the agent.
    const view = await json(as('owner').get(`/automations/${automation.id}`));
    expect((await as('owner').patch(`/automations/${automation.id}`, { enabled: true, version: view.version })).status).toBe(422);
  });

  it('a deactivated owner\'s personal automations stop', async () => {
    at('2026-11-20T10:00:00Z');
    const automation = await create('sales', { name: 'Sales digest' });
    await getDb().db.update(schema.users).set({ isActive: false }).where(eq(schema.users.id, users.sales!.userId));
    try {
      const tick = await runAutomationTicker(new Date('2026-11-23T07:00:30Z'));
      expect(tick).toMatchObject({ queued: [], stopped: 1 });
      expect(await runsOf(automation.id)).toHaveLength(0);
      expect(await automationRow(automation.id)).toMatchObject({ enabled: false, stoppedReason: 'owner_inactive' });
    } finally {
      await getDb().db.update(schema.users).set({ isActive: true }).where(eq(schema.users.id, users.sales!.userId));
    }
  });
});

describe('who may', () => {
  it('make a team automation: holders of agents.manage, with an agent on Claude Code', async () => {
    at('2026-11-20T10:00:00Z');
    const agent = await createAgent(users, { name: 'Ops Bot' });
    const team = { name: 'Team', instruction: 'x', runAs: 'agent', agentUserId: agent.id, schedule: { kind: 'interval', minutes: 60 } };
    expect((await as('member').post('/automations', team)).status).toBe(403);
    // A person is not an agent to run as.
    expect((await as('owner').post('/automations', { ...team, agentUserId: users.member!.userId })).status).toBe(400);
    const codex = await createAgent(users, { name: 'Codex Bot', runtime: 'codex' });
    expect((await as('owner').post('/automations', { ...team, agentUserId: codex.id })).status).toBe(400);
    const created = await create('owner', team);
    // Every agents manager reads and edits it; a member does not see it at all.
    expect((await as('admin').get(`/automations/${created.id}`)).status).toBe(200);
    expect((await as('member').get(`/automations/${created.id}`)).status).toBe(404);
    expect((await json(as('member').get('/automations'))).data.some((a: { id: string }) => a.id === created.id)).toBe(false);
    const renamed = await as('admin').patch(`/automations/${created.id}`, { name: 'Team renamed', version: created.version });
    expect(renamed.status).toBe(200);
    // A stale version is a conflict.
    expect((await as('owner').patch(`/automations/${created.id}`, { name: 'Again', version: created.version })).status).toBe(409);
    const actions = (await getDb().db.select().from(activityLog).where(eq(activityLog.entityId, created.id))).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(['created', 'updated']));
  });

  it('see a personal automation: its owner alone, from a signed-in session', async () => {
    at('2026-11-20T10:00:00Z');
    const mine = await create('member', { name: 'Private' });
    expect((await as('owner').get(`/automations/${mine.id}`)).status).toBe(404);
    expect((await as('owner').post(`/automations/${mine.id}/run`)).status).toBe(404);
    expect((await as('owner').del(`/automations/${mine.id}`)).status).toBe(404);
    expect((await json(as('owner').get('/automations'))).data.some((a: { id: string }) => a.id === mine.id)).toBe(false);
    // Without assistant.use (a guest) there is no personal automation to make.
    expect((await as('guest').post('/automations', { name: 'x', instruction: 'x', runAs: 'me', schedule: { kind: 'interval', minutes: 60 } })).status).toBe(403);
    // An API token, however wide, does not manage automations: a personal one runs with the whole role.
    const raw = `ordi_${generateToken(24)}`;
    await getDb().db.insert(apiTokens).values({
      id: ulid(), userId: users.member!.userId, name: 'CLI', hash: sha256(raw), prefix: raw.slice(0, 12), scopes: ['assistant.use', 'projects.read'], readOnly: false,
    });
    const bearer = await app.request('/api/v1/automations', { headers: { authorization: `Bearer ${raw}` } });
    expect(bearer.status).toBe(403);
    // The owner deletes it, and the activity log keeps that.
    expect((await as('member').del(`/automations/${mine.id}`)).status).toBe(204);
    const actions = (await getDb().db.select().from(activityLog).where(eq(activityLog.entityId, mine.id))).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(['created', 'deleted']));
  });
});

describe('a personal automation\'s proposal', () => {
  it('is its owner\'s alone to read and decide, as an assistant conversation\'s is', async () => {
    at('2026-11-20T10:00:00Z');
    const automation = await create('member', { name: 'Invoices' });
    const id = ulid();
    await getDb().db.insert(schema.agentProposals).values({
      id, agentUserId: users.member!.userId, subject: 'automation', automationId: automation.id, tool: 'delete_workflow_status',
      arguments: { statusId: ulid() }, waitingOn: users.member!.userId,
      // Pending by the database's own clock too, which is not frozen.
      expiresAt: new Date('2099-01-01T00:00:00Z'),
    });
    expect((await as('member').get(`/agent-proposals/${id}`)).status).toBe(200);
    // An agents manager neither reads it nor decides it.
    expect((await as('owner').get(`/agent-proposals/${id}`)).status).toBe(404);
    expect((await as('owner').post(`/agent-proposals/${id}/decline`, {})).status).toBe(404);
    // Nor does a token of the owner's: neither the list nor the count shows it.
    const token = await apiToken('member', ['projects.read', 'assistant.use']);
    const viaToken = await json(withToken(token, '/inbox'));
    expect(viaToken.proposals.some((x: { id: string }) => x.id === id)).toBe(false);
    expect((await json(withToken(token, '/inbox/count'))).proposals).toBe(0);
    expect((await json(as('member').get('/inbox/count'))).proposals).toBe(1);
    // Declined, its reason stays with its person, out of the workspace's audit trail.
    expect((await as('member').post(`/agent-proposals/${id}/decline`, { reason: 'the Q3 statuses stay' })).status).toBe(200);
    expect(await audit(id)).not.toContain('the Q3 statuses stay');
  });
});

describe('Run now', () => {
  it('starts a team automation\'s run as its agent, within the automation\'s limits, and leaves the schedule alone', async () => {
    at('2026-11-20T10:00:00Z');
    const agent = await createAgent(users, { name: 'Report Bot' });
    const automation = await create('owner', { name: 'Ad hoc', runAs: 'agent', agentUserId: agent.id, maxTurns: 12, maxRunsPerHour: 1 });
    const res = await as('owner').post(`/automations/${automation.id}/run`);
    expect(res.status).toBe(201);
    const { runId } = await json(res);
    // One at a time.
    expect((await as('owner').post(`/automations/${automation.id}/run`)).status).toBe(422);
    expect((await automationRow(automation.id)).nextRunAt?.toISOString()).toBe(automation.nextRunAt);

    const seen = playing(async () => report('Nothing needed attention.'));
    await execute(runId);
    expect(seen[0]!.maxTurns).toBe(12);
    expect(seen[0]!.prompt).toContain('Started by: Owner, with Run now');
    expect(seen[0]!.systemAppend).toContain('You are Report Bot, an AI agent in ordi');
    const [run] = await runsOf(automation.id);
    expect(run).toMatchObject({ trigger: 'manual', requestedBy: users.owner!.userId, agentUserId: agent.id, status: 'succeeded' });
    const [token] = await getDb().db.select().from(apiTokens).where(eq(apiTokens.id, run!.tokenId!));
    expect(token).toMatchObject({ userId: agent.id, purpose: 'run', confirmPolicy: 'irreversible' });

    // Its hourly cap counts Run now too.
    const capped = await as('owner').post(`/automations/${automation.id}/run`);
    expect(capped.status).toBe(422);
    expect((await json(capped)).error.message).toMatch(/1 times in the last hour/);
    const runs = await json(as('owner').get(`/automations/${automation.id}/runs`));
    expect(runs.data).toHaveLength(1);
    expect(runs.data[0]).toMatchObject({ id: runId, status: 'succeeded', trigger: 'manual', durationMs: 4_000, costUsd: 0.03 });
  });
});

describe('notify policy', () => {
  const nothing = (summary = 'No deal is past its close date.'): Partial<RuntimeOutcome> => {
    const out = report(summary);
    return { ...out, report: { ...out.report!, nothingToReport: true } };
  };
  /** Run it now, a minute after the run before, played by `play`; the run's id. */
  const runOnce = async (id: string, play: Play): Promise<string> => {
    vi.setSystemTime(Date.now() + 60_000);
    restoreAdapter?.();
    playing(play);
    const { runId } = await json(as('manager').post(`/automations/${id}/run`));
    await execute(runId);
    return runId;
  };
  const reportsOf = async (id: string) => ((await json(as('manager').get('/inbox'))).automationReports as { id: string; status: string; automation: { id: string } }[])
    .filter((r) => r.automation.id === id).map((r) => r.id).reverse();
  const historyOf = async (id: string): Promise<{ id: string; status: string; summary: string; nothingToReport: boolean }[]> =>
    (await json(as('manager').get(`/automations/${id}/runs`))).data;

  it('when_found keeps a run that found nothing out of the Inbox and labels it in the history; one that found something arrives', async () => {
    at('2026-11-20T10:00:00Z');
    const automation = await create('manager', { name: 'Stale deals' });
    const count = await json(as('manager').get('/inbox/count'));
    const silent = await runOnce(automation.id, async () => nothing());
    expect(await reportsOf(automation.id)).toEqual([]);
    expect((await historyOf(automation.id))[0]).toMatchObject({ id: silent, status: 'succeeded', nothingToReport: true, summary: 'No deal is past its close date.' });
    expect(await json(as('manager').get(`/automations/${automation.id}/runs/${silent}`))).toMatchObject({ nothingToReport: true });

    // Found something; and a report without the field, as a worker of an older version sends.
    const found = await runOnce(automation.id, async () => ({ ...report('One deal is late.'), report: { ...report('One deal is late.').report!, nothingToReport: false } }));
    const older = await runOnce(automation.id, async () => report('Nothing found.'));
    expect(await reportsOf(automation.id)).toEqual([found, older]);
    expect((await historyOf(automation.id)).filter((r) => r.nothingToReport).map((r) => r.id)).toEqual([silent]);
    // A report is news, not work: the nav count is the same throughout.
    expect(await json(as('manager').get('/inbox/count'))).toEqual(count);
  });

  it('always delivers the empty report too, and an automation saved with it keeps it through an edit', async () => {
    at('2026-11-20T10:00:00Z');
    const automation = await create('manager', { name: 'Weekly summary', notify: 'always' });
    const renamed = await json(as('manager').patch(`/automations/${automation.id}`, { name: 'Weekly numbers', version: automation.version }));
    expect(renamed.notify).toBe('always');
    const runId = await runOnce(automation.id, async () => nothing());
    expect(await reportsOf(automation.id)).toEqual([runId]);
    expect((await historyOf(automation.id))[0]).toMatchObject({ nothingToReport: true });
  });

  it('a failure and a question arrive under every policy, whatever the report says of finding nothing', async () => {
    at('2026-11-20T10:00:00Z');
    for (const notify of ['when_found', 'always', 'needs_attention']) {
      const automation = await create('manager', { name: `Trouble ${notify}`, notify });
      const failed = await runOnce(automation.id, async () => ({ ...nothing(), status: 'failed', error: 'error_max_turns' }));
      const asked = await runOnce(automation.id, async () => {
        const out = report('Which pipeline?', 'needs_input', 'Which pipeline?');
        return { ...out, report: { ...out.report!, nothingToReport: true } };
      });
      expect(await reportsOf(automation.id), notify).toEqual([failed, asked]);
      expect((await historyOf(automation.id)).some((r) => r.nothingToReport), notify).toBe(false);
    }
  });

  it('a proposal arrives under every policy and counts as waiting', async () => {
    at('2026-11-20T10:00:00Z');
    for (const notify of ['when_found', 'always', 'needs_attention']) {
      const automation = await create('manager', { name: `Proposes ${notify}`, notify });
      const before = (await json(as('manager').get('/inbox/count'))).proposals;
      const runId = await runOnce(automation.id, async (input) => {
        const run = (await runsOf(automation.id)).at(-1);
        await getDb().db.insert(schema.agentProposals).values({
          id: ulid(), runId: run!.id, agentUserId: users.manager!.userId, subject: 'automation', automationId: automation.id, tool: 'delete_workflow_status',
          arguments: { statusId: ulid() }, waitingOn: users.manager!.userId, expiresAt: new Date('2099-01-01T00:00:00Z'),
        });
        await input.onEvent({ type: 'tool_use', toolUseId: 'call-1', name: 'mcp__ordi__delete_workflow_status', input: {} });
        return nothing();
      });
      expect(await reportsOf(automation.id), notify).toEqual([runId]);
      expect((await json(as('manager').get('/inbox/count'))).proposals, notify).toBe(before + 1);
    }
  });

  it('a run that changed something has something to report, even when it says it found nothing; one that only read does not', async () => {
    at('2026-11-20T10:00:00Z');
    const automation = await create('manager', { name: 'Comments' });
    await runOnce(automation.id, async (input) => {
      await input.onEvent({ type: 'tool_use', toolUseId: 'call-1', name: 'mcp__ordi__list_deals', input: {} });
      return nothing();
    });
    expect(await reportsOf(automation.id)).toEqual([]);
    const wrote = await runOnce(automation.id, async (input) => {
      await input.onEvent({ type: 'tool_use', toolUseId: 'call-2', name: 'mcp__ordi__comment_on_task', input: { taskId: 'AUT-1', text: 'Checked.' } });
      return nothing();
    });
    expect(await reportsOf(automation.id)).toEqual([wrote]);
    expect((await historyOf(automation.id)).find((r) => r.id === wrote)).toMatchObject({ nothingToReport: false });

    // A connector's call, as the gateway logs it: a tool not marked read-only may have sent something out.
    const viaConnector = (call: Record<string, unknown>) => runOnce(automation.id, async () => {
      await recordRunEvent((await runsOf(automation.id)).at(-1)!.id, 'connector_call', { connector: 'slack', ok: true, ...call });
      return nothing();
    });
    await viaConnector({ tool: 'read_channel', readOnly: true });
    expect(await reportsOf(automation.id)).toEqual([wrote]);
    const sent = await viaConnector({ tool: 'send_message', readOnly: false });
    expect(await reportsOf(automation.id)).toEqual([wrote, sent]);
  });

  it('under needs_attention, only a run that needs a person reaches the Inbox, with its question', async () => {
    at('2026-11-20T10:00:00Z');
    const automation = await create('manager', { name: 'Quiet', notify: 'needs_attention', maxRunsPerHour: 5 });
    playing(async () => report('All quiet.'));
    const first = await json(as('manager').post(`/automations/${automation.id}/run`));
    await execute(first.runId);
    expect(await reportsOf(automation.id)).toEqual([]);

    playing(async () => report('I could not tell which pipeline you mean.', 'needs_input', 'Which pipeline should the review cover?'));
    const second = await json(as('manager').post(`/automations/${automation.id}/run`));
    await execute(second.runId);
    expect(await reportsOf(automation.id)).toEqual([second.runId]);
    const reports = (await json(as('manager').get('/inbox'))).automationReports.filter((r: { id: string }) => r.id === second.runId);
    expect(reports[0]).toMatchObject({ id: second.runId, status: 'needs_input', summary: expect.stringContaining('Which pipeline should the review cover?') });
  });
});

describe('the ticker', () => {
  it('skips a row another ticker holds (SKIP LOCKED), and two at once start one run', async () => {
    at('2026-11-20T10:00:00Z');
    const automation = await create('member', { name: 'Locked', schedule: { kind: 'interval', minutes: 30 } });
    const due = new Date('2026-11-20T10:31:00Z');
    const { db } = getDb();
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => { locked = r; });
    const holder = db.transaction(async (tx) => {
      await tx.select().from(agentAutomations).where(eq(agentAutomations.id, automation.id)).for('update');
      locked();
      await held;
    });
    await isLocked;
    // The other ticker's row is skipped, not waited for.
    expect((await runAutomationTicker(due)).queued).toEqual([]);
    release();
    await holder;

    const [a, b] = await Promise.all([runAutomationTicker(due), runAutomationTicker(due)]);
    expect(a.queued.length + b.queued.length).toBe(1);
    expect(await runsOf(automation.id)).toHaveLength(1);
    expect((await automationRow(automation.id)).nextRunAt?.toISOString()).toBe('2026-11-20T11:00:00.000Z');
  });
});

describe('the audit trail', () => {
  it('keeps of a personal automation only what it is, never its name or instruction; of a team one all of it', async () => {
    at('2026-11-20T10:00:00Z');
    const mine = await create('member', { name: 'Salary check', instruction: 'Compare my pay with the market rate.' });
    const renamed = await json(as('member').patch(`/automations/${mine.id}`, { name: 'Pay review', instruction: 'Look at my pay again.', version: mine.version }));
    await as('member').patch(`/automations/${mine.id}`, { enabled: false, version: renamed.version });
    const trail = await audit(mine.id);
    for (const secret of ['Salary check', 'Pay review', 'Compare my pay', 'Look at my pay']) expect(trail).not.toContain(secret);
    expect(trail).toContain('weekly');
    const actions = (await getDb().db.select().from(activityLog).where(eq(activityLog.entityId, mine.id))).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(['created', 'updated', 'disabled']));

    const agent = await createAgent(users, { name: 'Audit Bot' });
    const team = await create('owner', { name: 'Team digest', instruction: 'Digest the pipeline.', runAs: 'agent', agentUserId: agent.id });
    expect(await audit(team.id)).toContain('Digest the pipeline.');
  });
});

describe('Inbox reports', () => {
  it('reach the owner\'s signed-in session only, and a team automation\'s only while the owner manages agents', async () => {
    at('2026-11-20T10:00:00Z');
    const mine = await create('member', { name: 'Mine', maxRunsPerHour: 5 });
    playing(async () => report('Personal report.'));
    await execute((await json(as('member').post(`/automations/${mine.id}/run`))).runId);
    expect((await json(as('member').get('/inbox'))).automationReports.map((r: { automation: { id: string } }) => r.automation.id)).toContain(mine.id);
    const token = await apiToken('member', ['projects.read', 'assistant.use']);
    expect((await json(withToken(token, '/inbox'))).automationReports).toEqual([]);

    const agent = await createAgent(users, { name: 'Digest Bot' });
    const team = await create('admin', { name: 'Team report', runAs: 'agent', agentUserId: agent.id });
    playing(async () => report('Team report.'));
    await execute((await json(as('admin').post(`/automations/${team.id}/run`))).runId);
    const teamReports = async () => (await json(as('admin').get('/inbox'))).automationReports.filter((r: { automation: { id: string } }) => r.automation.id === team.id);
    expect(await teamReports()).toHaveLength(1);
    const { db } = getDb();
    const [admin] = await db.select({ roleId: schema.users.roleId }).from(schema.users).where(eq(schema.users.id, users.admin!.userId));
    const managing = and(eq(schema.rolePermissions.roleId, admin!.roleId), eq(schema.rolePermissions.permission, 'agents.manage'));
    await db.delete(schema.rolePermissions).where(managing);
    try {
      expect(await teamReports()).toEqual([]);
    } finally {
      await db.insert(schema.rolePermissions).values({ roleId: admin!.roleId, permission: 'agents.manage' });
    }
  });
});

describe('editing', () => {
  it('moves the next run only for a new schedule or a switch back on; a rename, or a once that ran, keeps it', async () => {
    at('2026-11-20T10:00:00Z');
    const weekly = await create('member', { name: 'Steady' });
    expect(weekly.nextRunAt).toBe('2026-11-23T07:00:00.000Z');
    at('2026-11-23T08:00:00Z');
    // Between its slots, the form sends the same schedule with a new name: nothing moves.
    await getDb().db.update(agentAutomations).set({ nextRunAt: new Date('2026-11-23T07:00:00Z') }).where(eq(agentAutomations.id, weekly.id));
    const same = await json(as('member').patch(`/automations/${weekly.id}`, {
      name: 'Steady, renamed', schedule: { kind: 'weekly', days: [1], time: '09:00', timezone: 'Europe/Kyiv' }, version: (await automationRow(weekly.id)).version,
    }));
    expect(same.nextRunAt).toBe('2026-11-23T07:00:00.000Z');
    // A new time is a new schedule.
    const moved = await json(as('member').patch(`/automations/${weekly.id}`, { schedule: { kind: 'weekly', days: [1], time: '18:00' }, version: same.version }));
    expect(moved.nextRunAt).toBe('2026-11-23T16:00:00.000Z');

    at('2026-11-20T10:00:00Z');
    const once = await create('member', { name: 'One-off', schedule: { kind: 'once', date: '2026-11-21', time: '09:00' } });
    await runAutomationTicker(at('2026-11-21T07:00:30Z'));
    expect((await automationRow(once.id)).nextRunAt).toBeNull();
    const fresh = await json(as('member').get(`/automations/${once.id}`));
    const edited = await as('member').patch(`/automations/${once.id}`, { name: 'One-off, done', schedule: fresh.schedule, version: fresh.version });
    expect(edited.status).toBe(200);
  });
});

describe('a run\'s instruction', () => {
  it('is the one it was queued with, whatever the automation says by the time it starts; an old run is read on its own', async () => {
    at('2026-11-20T10:00:00Z');
    const automation = await create('member', { name: 'Snapshot', instruction: 'Count my open tasks.' });
    const { runId } = await json(as('member').post(`/automations/${automation.id}/run`));
    await as('member').patch(`/automations/${automation.id}`, { instruction: 'Delete every task I own.', version: automation.version });
    const seen = playing(async () => report('Three open tasks.'));
    await execute(runId);
    expect(seen[0]!.prompt.endsWith('Count my open tasks.')).toBe(true);
    expect(seen[0]!.prompt).not.toContain('Delete every task');

    // Linked from the Inbox, a run is read by its id, past the newest page.
    expect(await json(as('member').get(`/automations/${automation.id}/runs/${runId}`))).toMatchObject({ id: runId, status: 'succeeded', summary: 'Three open tasks.' });
    const other = await create('member', { name: 'Other' });
    expect((await as('member').get(`/automations/${other.id}/runs/${runId}`)).status).toBe(404);
    expect((await as('owner').get(`/automations/${automation.id}/runs/${runId}`)).status).toBe(404);
  });
});
