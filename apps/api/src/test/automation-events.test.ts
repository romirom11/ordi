/**
 * Automations that start on a workspace event (plan 2026-11-28-001, U7):
 * AE7 (an overdue invoice, a note and a proposal), AE8 (a private project
 * the agent is not in), AE9 (a run's own task starts nothing), AE10 (the
 * hourly cap on a bulk edit), an event from a person triggers while the same
 * event from a run does not, a filter on the deal stage, an unknown
 * placeholder refused on save, and the dedupe of a redelivered event.
 *
 * Runs are played by a fake runtime through the real hosted MCP endpoint,
 * with each run's own token, so the app listens on a real port.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve, type ServerType } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { getDb, schema, eq, and, inArray, desc, sql } from '@ordi/db';
import { ulid } from 'ulid';
import type { DomainEvent } from '@ordi/shared';
import { app, resetDb, seedRolesAndUsers, reqAs, json } from './helpers';
import { addCredential, addProjectMember, createAgent, drainOutbox, setupWorkspace } from './agents-helpers';
import { setRuntimeAdapter, type RuntimeAdapter, type RuntimeOutcome, type RuntimeRunInput, type RuntimeUsage } from '../domains/agents/runtime';
import { setGitRunner } from '../domains/agents/workspace';
import { executeRun } from '../workers/agent-runs';
import { localRunBackend, toClaimedRun } from '../domains/agents/run-service';
import type { RunBackend } from '../domains/agents/run-backend';
import { createHttpRunBackend } from '../domains/agents/run-backend-http';
import { queueRun } from '../domains/agents/runs';
import { runOverdueInvoices, runRecurringInvoices, runRecurringTasks, runReminders } from '../workers/scheduled';
import { consumers } from '../workers/consumers';
import { seedChartOfAccounts } from '../seed-baseline';
import { env } from '../env';

let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;
let ws: Awaited<ReturnType<typeof setupWorkspace>>;
let http: ServerType;
let workDir = '';
const savedPort = env.port;
const savedWorkDir = env.agentWorkDir;
let restoreAdapter: (() => void) | null = null;

const usage: RuntimeUsage = { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0, costUsd: 0.03, turns: 2, durationMs: 4_000 };
const as = (key: string) => reqAs(users[key]!.cookie);
const { agentAutomations, agentRuns, agentProposals, events } = schema;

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

const report = (summary: string): Partial<RuntimeOutcome> => ({
  status: 'succeeded', message: summary,
  report: { status: 'done', summary, verification: null, risks: null, prUrl: null, branch: null, question: null },
});

const textOf = (res: any): string => res.content[0].text;

/** The queued run, claimed and executed by the in-process worker end to end. */
async function execute(runId: string, backend: RunBackend = localRunBackend): Promise<void> {
  const { db } = getDb();
  const [row] = await db.update(agentRuns).set({ status: 'claimed', workerId: 'automation-events-worker', claimedAt: new Date(), attempts: 1 })
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.status, 'queued'))).returning();
  if (!row) throw new Error(`run ${runId} is not queued`);
  await executeRun(backend, toClaimedRun(row));
}

async function runsOf(id: string) {
  return getDb().db.select().from(agentRuns).where(eq(agentRuns.automationId, id)).orderBy(agentRuns.createdAt);
}

async function create(key: string, body: Record<string, unknown>) {
  const res = await as(key).post('/automations', { name: 'On an event', runAs: 'me', ...body });
  if (res.status !== 201) throw new Error(`automation not created: ${res.status} ${await res.text()}`);
  return json(res);
}

async function newTask(key: string, projectId: string, title: string) {
  const res = await as(key).post('/tasks', { projectId, title });
  if (res.status !== 201) throw new Error(`task not created: ${res.status} ${await res.text()}`);
  return json(res);
}

async function roleId(key: string): Promise<string> {
  const [role] = await getDb().db.select({ id: schema.roles.id }).from(schema.roles).where(eq(schema.roles.key, key));
  return role!.id;
}

beforeAll(async () => {
  await resetDb();
  await seedChartOfAccounts(getDb().db);
  workDir = await mkdtemp(join(tmpdir(), 'ordi-automation-events-'));
  env.agentWorkDir = workDir;
  users = await seedRolesAndUsers();
  ws = await setupWorkspace(users, 'EVT');
  await addCredential(users, { label: 'Primary', secret: 'sk-ant-automation-events-key', slot: 'primary' });
  setGitRunner(async () => ({ stdout: '', stderr: '' }));
  expect((await as('owner').patch('/assistant/settings', { enabled: true })).status).toBe(200);
  http = serve({ fetch: app.fetch, port: 0 });
  await new Promise<void>((resolve) => (http.listening ? resolve() : http.once('listening', () => resolve())));
  env.port = (http.address() as AddressInfo).port;
  // What the set-up wrote starts nothing later.
  await drainOutbox();
});

afterEach(async () => {
  restoreAdapter?.();
  restoreAdapter = null;
  // Every scenario starts with no automation listening and no run queued.
  const { db } = getDb();
  await drainOutbox();
  await db.update(agentAutomations).set({ enabled: false });
  await db.update(agentRuns).set({ status: 'cancelled' }).where(inArray(agentRuns.status, ['queued', 'claimed', 'running', 'waiting_quota']));
});

afterAll(async () => {
  env.port = savedPort;
  env.agentWorkDir = savedWorkDir;
  await new Promise<void>((resolve) => http.close(() => resolve()));
  await rm(workDir, { recursive: true, force: true });
});

describe('AE7 – a team automation on invoice.overdue', () => {
  it('starts one run when an invoice becomes overdue; the note is left, and send_invoice waits on the owner', async () => {
    const agent = await createAgent(users, { name: 'Billing Bot', roleId: await roleId('manager') });
    const automation = await create('owner', {
      name: 'Overdue reminder', runAs: 'agent', agentUserId: agent.id,
      instruction: 'Draft a polite reminder for {{event.aggregateId}} as a note on the company.',
      event: { type: 'invoice.overdue' },
    });
    expect(automation).toMatchObject({ trigger: 'event', schedule: null, event: { type: 'invoice.overdue', filters: {} }, nextRunAt: null });
    // An automation that starts on an event has no Run now.
    expect((await as('owner').post(`/automations/${automation.id}/run`)).status).toBe(422);

    const companyId = (await json(as('owner').post('/companies', { name: 'Acme Hotels', status: 'active' }))).id;
    const invoice = await json(as('owner').post('/invoices', {
      companyId, issueDate: '2026-09-01', dueDate: '2026-09-30', language: 'en', items: [{ description: 'Work', quantity: 1, unitPrice: 1000 }],
    }));
    await getDb().db.update(schema.invoices).set({ status: 'sent' }).where(eq(schema.invoices.id, invoice.id));
    // No reminder rule: the overdue sweep announces it all the same.
    expect(await getDb().db.select().from(schema.reminderRules)).toHaveLength(0);
    expect(await runOverdueInvoices()).toBe(1);
    await drainOutbox();

    const runs = await runsOf(automation.id);
    expect(runs).toHaveLength(1);
    const [overdue] = await getDb().db.select().from(events).where(and(eq(events.type, 'invoice.overdue'), eq(events.aggregateId, invoice.id)));
    expect(runs[0]).toMatchObject({ trigger: 'event', eventId: overdue!.id, agentUserId: agent.id, requestedBy: users.owner!.userId });
    expect(runs[0]!.prompt).toBe(`Draft a polite reminder for ${invoice.id} as a note on the company.`);

    let sent: any;
    const seen = playing(async (_input, mcp) => {
      const note = await mcp.callTool({ name: 'create_note', arguments: { companyId, text: 'Reminder draft: a friendly nudge about the September invoice.' } });
      expect(note.isError).toBeFalsy();
      sent = await mcp.callTool({ name: 'send_invoice', arguments: { invoiceId: invoice.id } });
      return report('Left a reminder note on Acme Hotels; sending the invoice again waits for approval.');
    });
    await execute(runs[0]!.id);

    const prompt = seen[0]!.prompt;
    expect(prompt).toContain('Automation: "Overdue reminder" · When an invoice becomes overdue');
    expect(prompt).toContain('Started by: an event in the workspace');
    const [stored] = await getDb().db.select({ number: schema.invoices.number }).from(schema.invoices).where(eq(schema.invoices.id, invoice.id));
    expect(prompt).toContain(`Event: invoice.overdue · invoice ${invoice.id} · ref ${stored!.number} · companyId ${companyId}`);
    expect(prompt.endsWith(`Draft a polite reminder for ${invoice.id} as a note on the company.`)).toBe(true);
    expect(seen[0]!.systemAppend).toContain('When an event started the run');

    const notes = await getDb().db.select().from(schema.notes).where(eq(schema.notes.companyId, companyId));
    expect(notes).toHaveLength(1);
    expect(JSON.parse(textOf(sent))).toMatchObject({ proposed: true, waitingOn: 'Owner' });
    const [proposal] = await getDb().db.select().from(agentProposals).where(eq(agentProposals.automationId, automation.id));
    expect(proposal).toMatchObject({ tool: 'send_invoice', waitingOn: users.owner!.userId, status: 'pending' });
    expect((await getDb().db.select().from(schema.invoices).where(eq(schema.invoices.id, invoice.id)))[0]!.status).toBe('sent');
  });
});

describe('AE8 – a private project', () => {
  it('a task created where the agent is no member starts no run; one where it is starts one', async () => {
    const agent = await createAgent(users, { name: 'Triage Bot' });
    const automation = await create('owner', {
      name: 'Triage', runAs: 'agent', agentUserId: agent.id, instruction: 'Comment on {{event.ref}} with a triage checklist.', event: { type: 'task.created' },
    });
    const typeId = (await json(as('owner').post('/project-types', { name: 'Private work', revenueSource: 'none' }))).id;
    const secret = await json(as('owner').post('/projects', { name: 'Secret', key: 'SEC', projectTypeId: typeId, visibility: 'private' }));
    await newTask('owner', secret.id, 'Behind closed doors');
    await drainOutbox();
    expect(await runsOf(automation.id)).toHaveLength(0);

    await addProjectMember(users, secret.id, agent.id);
    const visible = await newTask('owner', secret.id, 'Now the agent is in');
    await drainOutbox();
    const runs = await runsOf(automation.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.prompt).toBe(`Comment on ${visible.ref} with a triage checklist.`);
  });
});

describe('AE9 and the origin of an event', () => {
  it('an event from a person triggers; the same event written by the run starts nothing', async () => {
    const automation = await create('member', {
      name: 'Follow-up task', instruction: 'Create a follow-up task for {{event.ref}} in the same project.', event: { type: 'task.created', filters: { projectId: ws.projectId } },
    });
    const byPerson = await newTask('member', ws.projectId, 'Write the release notes');
    await drainOutbox();
    const [personEvent] = await getDb().db.select().from(events).where(and(eq(events.type, 'task.created'), eq(events.aggregateId, byPerson.id)));
    expect(personEvent!.originRunId).toBeNull();
    const runs = await runsOf(automation.id);
    expect(runs).toHaveLength(1);

    let createdId = '';
    playing(async (_input, mcp) => {
      const res = await mcp.callTool({ name: 'create_task', arguments: { projectId: ws.projectId, title: `Follow up on ${byPerson.ref}` } });
      expect(res.isError).toBeFalsy();
      createdId = JSON.parse(textOf(res)).task.id;
      return report('Created the follow-up task.');
    });
    await execute(runs[0]!.id);
    expect(createdId).not.toBe('');

    // The run's own task: its event records the run, and starts no second run.
    const [runEvent] = await getDb().db.select().from(events).where(and(eq(events.type, 'task.created'), eq(events.aggregateId, createdId)));
    expect(runEvent!.originRunId).toBe(runs[0]!.id);
    await drainOutbox();
    expect(await runsOf(automation.id)).toHaveLength(1);

    // The same event again, from a person: it starts the next run.
    await newTask('member', ws.projectId, 'Another one by hand');
    await drainOutbox();
    expect(await runsOf(automation.id)).toHaveLength(2);
  });
});

describe('filters', () => {
  it('a filter on the deal stage starts runs only for deals moved to that stage', async () => {
    const companyId = (await json(as('owner').post('/companies', { name: 'Northwind', status: 'lead' }))).id;
    const qualified = (await json(as('owner').post('/deal-stages', { name: 'Qualified', position: 0, probability: 30 }))).id;
    const proposal = (await json(as('owner').post('/deal-stages', { name: 'Proposal', position: 10, probability: 60 }))).id;
    const negotiation = (await json(as('owner').post('/deal-stages', { name: 'Negotiation', position: 20, probability: 80 }))).id;
    const automation = await create('sales', {
      name: 'Proposal prep', instruction: 'Prepare a proposal outline for deal {{event.aggregateId}} in stage {{event.stageId}}.',
      event: { type: 'deal.stage_changed', filters: { stageId: proposal } },
    });
    const deal = await json(as('sales').post('/deals', { companyId, title: 'Bikes', stageId: qualified }));
    expect((await as('sales').post(`/deals/${deal.id}/move`, { stageId: negotiation })).status).toBe(200);
    await drainOutbox();
    expect(await runsOf(automation.id)).toHaveLength(0);
    expect((await as('sales').post(`/deals/${deal.id}/move`, { stageId: proposal })).status).toBe(200);
    await drainOutbox();
    const runs = await runsOf(automation.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.prompt).toBe(`Prepare a proposal outline for deal ${deal.id} in stage ${proposal}.`);
    // A filter the event type does not declare is refused.
    expect((await as('sales').post('/automations', {
      name: 'x', runAs: 'me', instruction: 'x', event: { type: 'deal.stage_changed', filters: { ownerId: users.sales!.userId } },
    })).status).toBe(400);
  });

  it('lead.created starts an automation, with the lead\'s company to filter on', async () => {
    const companyId = (await json(as('owner').post('/companies', { name: 'Lakeside', status: 'lead' }))).id;
    const other = (await json(as('owner').post('/companies', { name: 'Elsewhere', status: 'lead' }))).id;
    const automation = await create('sales', { name: 'New lead', instruction: 'Research the new lead {{event.aggregateId}}.', event: { type: 'lead.created', filters: { companyId } } });
    expect((await as('sales').post('/leads', { companyId: other, title: 'Not this one' })).status).toBe(201);
    const lead = await json(as('sales').post('/leads', { companyId, title: 'Hotel chain rebrand' }));
    await drainOutbox();
    const runs = await runsOf(automation.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.prompt).toBe(`Research the new lead ${lead.id}.`);
  });
});

describe('placeholders', () => {
  it('an unknown placeholder is refused on save, for an event automation and a scheduled one', async () => {
    const unknown = await as('member').post('/automations', {
      name: 'x', runAs: 'me', instruction: 'Summarize {{event.title}} for {{event.ref}}.', event: { type: 'task.created' },
    });
    expect(unknown.status).toBe(400);
    expect((await json(unknown)).error.message).toBe('Unknown placeholder: {{event.title}}');
    // A schedule has no event to read.
    const scheduled = await as('member').post('/automations', {
      name: 'x', runAs: 'me', instruction: 'Review {{event.type}}.', schedule: { kind: 'interval', minutes: 60 },
    });
    expect(scheduled.status).toBe(400);
    // Nor a trigger at all, or two.
    expect((await as('member').post('/automations', { name: 'x', runAs: 'me', instruction: 'x' })).status).toBe(400);
    expect((await as('member').post('/automations', {
      name: 'x', runAs: 'me', instruction: 'x', schedule: { kind: 'interval', minutes: 60 }, event: { type: 'task.created' },
    })).status).toBe(400);

    // An edit is held to its trigger too: switching an event automation to a schedule drops its placeholders' meaning.
    const ok = await create('member', { name: 'Ok', instruction: 'Look at {{ event.ref }}.', event: { type: 'task.created' } });
    expect((await as('member').patch(`/automations/${ok.id}`, { schedule: { kind: 'interval', minutes: 60 }, version: ok.version })).status).toBe(400);
    expect((await as('member').patch(`/automations/${ok.id}`, { instruction: 'Look at {{event.title}}.', version: ok.version })).status).toBe(400);
    const switched = await as('member').patch(`/automations/${ok.id}`, { instruction: 'Look at my tasks.', schedule: { kind: 'interval', minutes: 60 }, version: ok.version });
    expect(switched.status).toBe(200);
    expect(await json(switched)).toMatchObject({ trigger: 'schedule', event: null, nextRunAt: expect.any(String) });
  });
});

describe('the outbox', () => {
  it('a redelivered event starts its run once', async () => {
    const automation = await create('member', { name: 'Once', instruction: 'Check {{event.ref}}.', event: { type: 'task.created' } });
    const task = await newTask('member', ws.projectId, 'Delivered twice');
    const [row] = await getDb().db.select().from(events).where(and(eq(events.type, 'task.created'), eq(events.aggregateId, task.id)));
    const ev: DomainEvent = {
      id: row!.id, type: 'task.created', aggregateType: 'task', aggregateId: task.id, payload: row!.payload as Record<string, unknown>,
      occurredAt: row!.occurredAt.toISOString(), actorId: row!.actorId, actorType: 'user', originRunId: null,
    };
    const consumer = consumers.find((c) => c.name === 'agent_automations')!;
    await consumer.handle(ev);
    await consumer.handle(ev);
    await drainOutbox();
    const runs = await runsOf(automation.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.eventId).toBe(row!.id);
    // The same event marked as a run's: nothing, whoever's automation it is.
    const other = await create('member', { name: 'Never', instruction: 'x', event: { type: 'task.created' } });
    await consumer.handle({ ...ev, id: 'from-a-run', originRunId: runs[0]!.id });
    expect(await runsOf(other.id)).toHaveLength(0);
  });
});

describe('AE10 – a noisy trigger', () => {
  it('50 tasks bulk-edited start 10 runs under the default cap, and 40 are counted as skipped', async () => {
    const agent = await createAgent(users, { name: 'Edit Bot' });
    await addProjectMember(users, ws.projectId, agent.id);
    const automation = await create('owner', { name: 'On every edit', runAs: 'agent', agentUserId: agent.id, instruction: 'Check {{event.ref}}.', event: { type: 'task.updated' } });
    expect(automation.maxRunsPerHour).toBe(10);
    const ids: string[] = [];
    for (let i = 0; i < 50; i++) ids.push((await newTask('owner', ws.projectId, `Bulk ${i}`)).id);
    await drainOutbox();
    expect(await runsOf(automation.id)).toHaveLength(0);

    const bulk = await as('owner').post('/tasks/bulk', { taskIds: ids, priority: 'high' });
    expect((await json(bulk)).updated).toBe(50);
    await drainOutbox();
    // Runs of different events go side by side, up to the cap.
    const runs = await runsOf(automation.id);
    expect(runs).toHaveLength(10);
    expect(new Set(runs.map((r) => r.eventId)).size).toBe(10);
    const card = await json(as('owner').get(`/automations/${automation.id}`));
    expect(card.skipped).toEqual({ total: 40, reasons: { hourly_cap: 40 } });
    const [last] = await getDb().db.select().from(agentRuns).where(eq(agentRuns.automationId, automation.id)).orderBy(desc(agentRuns.createdAt)).limit(1);
    expect(card.lastRun).toMatchObject({ id: last!.id, status: 'queued' });
  });
});

/** The worker in a container of its own: every call to the platform over HTTP, with the worker secret. */
function httpBackend(): RunBackend {
  env.agentWorkerSecret = 'automation-events-worker-secret';
  return createHttpRunBackend({ apiUrl: `http://localhost:${env.port}`, secret: 'automation-events-worker-secret', fetch: async (url, init) => app.request(url, init) });
}

/** A runtime that reports without calling any tool: the platform writes the task's comment from the report. */
function reportingOnly(summary: string) {
  const adapter: RuntimeAdapter = {
    runtime: 'claude_code',
    available: async () => ({ ok: true, version: 'test', error: null }),
    verify: async () => ({ ok: true, error: null, model: 'test' }),
    suggestBranchSlug: async () => null,
    run: async () => ({ status: 'succeeded', sessionId: 'session-1', message: summary, error: null, usage, retryAt: null, report: { status: 'done', summary, verification: null, risks: null, prUrl: null, branch: null, question: null } }),
  };
  restoreAdapter = setRuntimeAdapter(adapter);
}

describe('what the worker writes for a run', () => {
  it.each([['the worker in the API\'s process', () => localRunBackend], ['a worker over HTTP', httpBackend]] as const)(
    'the task comment a finished run leaves starts no automation (%s)', async (_name, backendOf) => {
      const agent = await createAgent(users, { name: `Report Bot ${_name.length}` });
      await addProjectMember(users, ws.projectId, agent.id);
      const automation = await create('member', { name: 'On every comment', instruction: 'Read the new comment on {{event.ref}}.', event: { type: 'comment.created' } });
      const task = await newTask('owner', ws.projectId, `Comment loop ${_name}`);
      await drainOutbox();
      const runId = await queueRun({ agentUserId: agent.id, taskId: task.id, projectId: ws.projectId, trigger: 'assigned', requestedBy: users.owner!.userId, actorType: 'user' });
      reportingOnly('Looked into it: nothing to change.');
      const saved = env.agentWorkerSecret;
      try {
        await execute(runId!, backendOf());
      } finally {
        env.agentWorkerSecret = saved;
      }
      const [comment] = await getDb().db.select().from(events).where(and(eq(events.type, 'comment.created'), sql`${events.payload}->>'taskId' = ${task.id}`));
      expect(comment, 'the run left its report as a comment').toBeTruthy();
      expect(comment!.actorId).toBe(agent.id);
      expect(comment!.originRunId).toBe(runId);
      await drainOutbox();
      expect(await runsOf(automation.id)).toHaveLength(0);
      // A person's comment on the same task starts it.
      expect((await as('member').post(`/tasks/${task.id}/comments`, { body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Thanks' }] }] } })).status).toBe(201);
      await drainOutbox();
      expect(await runsOf(automation.id)).toHaveLength(1);
    },
  );
});

describe('runs of one event automation side by side', () => {
  it('each has its own scratch directory, harness home and hold, and neither waits for the other', async () => {
    const agent = await createAgent(users, { name: 'Parallel Bot' });
    await addProjectMember(users, ws.projectId, agent.id);
    const automation = await create('owner', { name: 'Side by side', runAs: 'agent', agentUserId: agent.id, instruction: 'Check {{event.ref}}.', event: { type: 'task.created' } });
    await newTask('owner', ws.projectId, 'Parallel A');
    await newTask('owner', ws.projectId, 'Parallel B');
    await drainOutbox();
    const runs = await runsOf(automation.id);
    expect(runs).toHaveLength(2);
    // Both inside the runtime at once: each waits for the other before it reports.
    let arrived = 0;
    let bothIn!: () => void;
    const together = new Promise<void>((resolve) => { bothIn = resolve; });
    const seen: RuntimeRunInput[] = [];
    restoreAdapter = setRuntimeAdapter({
      runtime: 'claude_code',
      available: async () => ({ ok: true, version: 'test', error: null }),
      verify: async () => ({ ok: true, error: null, model: 'test' }),
      suggestBranchSlug: async () => null,
      run: async (input) => {
        seen.push(input);
        if (++arrived === 2) bothIn();
        await Promise.race([together, new Promise((_r, reject) => setTimeout(() => reject(new Error('the other run never started')), 5_000))]);
        return { status: 'succeeded', sessionId: null, message: 'Checked.', error: null, usage, retryAt: null, report: { status: 'done', summary: 'Checked.', verification: null, risks: null, prUrl: null, branch: null, question: null } };
      },
    });
    await Promise.all(runs.map((r) => execute(r.id)));
    expect(seen).toHaveLength(2);
    expect(seen[0]!.cwd).not.toBe(seen[1]!.cwd);
    expect(seen[0]!.configDir).not.toBe(seen[1]!.configDir);
    for (const input of seen) expect(runs.some((r) => input.cwd.includes(r.id))).toBe(true);
    expect((await runsOf(automation.id)).map((r) => r.status)).toEqual(['succeeded', 'succeeded']);
  });
});

describe('invoice.overdue', () => {
  it('is published once per overdue spell, whatever the reminder rules, and again after the due date moves', async () => {
    const { db } = getDb();
    const companyId = (await json(as('owner').post('/companies', { name: 'Overdue Ltd', status: 'active' }))).id;
    const invoice = await json(as('owner').post('/invoices', {
      companyId, issueDate: '2026-08-01', dueDate: '2026-08-31', language: 'en', items: [{ description: 'Work', quantity: 1, unitPrice: 500 }],
    }));
    await db.update(schema.invoices).set({ status: 'sent', remindersPaused: true }).where(eq(schema.invoices.id, invoice.id));
    const overdueEvents = () => db.select().from(events).where(and(eq(events.type, 'invoice.overdue'), eq(events.aggregateId, invoice.id)));
    await runOverdueInvoices();
    await runOverdueInvoices();
    await runReminders();
    expect(await overdueEvents()).toHaveLength(1);
    // Moved to another day already past: a new spell.
    const current = await json(as('owner').get(`/invoices/${invoice.id}`));
    expect((await as('owner').patch(`/invoices/${invoice.id}`, { dueDate: '2026-09-15', version: current.version })).status).toBe(200);
    await runOverdueInvoices();
    expect(await overdueEvents()).toHaveLength(2);
    // Moved ahead: not overdue, nothing to say; and the mark is gone.
    const later = await json(as('owner').get(`/invoices/${invoice.id}`));
    expect((await as('owner').patch(`/invoices/${invoice.id}`, { dueDate: '2099-01-01', version: later.version })).status).toBe(200);
    await runOverdueInvoices();
    expect(await overdueEvents()).toHaveLength(2);
    const [row] = await db.select({ mark: schema.invoices.overdueAnnouncedAt }).from(schema.invoices).where(eq(schema.invoices.id, invoice.id));
    expect(row!.mark).toBeNull();
  });
});

describe('payloads carry their declared fields', () => {
  const taskCreated = (taskId: string) => getDb().db.select().from(events).where(and(eq(events.type, 'task.created'), eq(events.aggregateId, taskId)));

  it('a recurring invoice: its number and company', async () => {
    const { db } = getDb();
    const companyId = (await json(as('owner').post('/companies', { name: 'Recurring Co', status: 'active' }))).id;
    await db.insert(schema.recurringInvoices).values({
      id: ulid(), companyId, frequency: 'monthly', nextIssueDate: '2026-01-01', currency: 'EUR', itemsTemplate: [{ description: 'Retainer', quantity: 1, unitPrice: 900 }],
    });
    await runRecurringInvoices();
    const [invoice] = await db.select().from(schema.invoices).where(and(eq(schema.invoices.companyId, companyId), eq(schema.invoices.source, 'recurring')));
    const [ev] = await db.select().from(events).where(and(eq(events.type, 'invoice.created'), eq(events.aggregateId, invoice!.id)));
    expect(ev!.payload).toMatchObject({ number: invoice!.number, companyId, source: 'recurring' });
  });

  it('a recurring task: its id and ref', async () => {
    const { db } = getDb();
    const templateId = ulid();
    await db.insert(schema.taskTemplates).values({ id: templateId, projectId: ws.projectId, name: 'Weekly backup check', definition: {} });
    await db.insert(schema.recurringTasks).values({ id: ulid(), projectId: ws.projectId, templateId, frequency: 'weekly', nextRun: '2026-01-01' });
    await runRecurringTasks();
    const [task] = await db.select().from(schema.tasks).where(and(eq(schema.tasks.projectId, ws.projectId), eq(schema.tasks.title, 'Weekly backup check')));
    const [ev] = await taskCreated(task!.id);
    expect(ev!.payload).toEqual({ ref: `EVT-${task!.number}`, taskId: task!.id, projectId: ws.projectId });
  });

  it('a copied and a moved task: their own ids', async () => {
    const source = await newTask('owner', ws.projectId, 'To copy and move');
    const copy = await json(as('owner').post(`/tasks/${source.id}/duplicate`));
    const [copied] = await taskCreated(copy.id);
    expect(copied!.payload).toMatchObject({ taskId: copy.id, projectId: ws.projectId, ref: copy.ref });
    const typeId = (await json(as('owner').post('/project-types', { name: 'Move target', revenueSource: 'none' }))).id;
    const target = await json(as('owner').post('/projects', { name: 'Elsewhere', key: 'ELS', projectTypeId: typeId }));
    const moved = await json(as('owner').post(`/tasks/${source.id}/move`, { targetProjectId: target.id }));
    const movedId = moved.id ?? moved.task?.id;
    const [ev] = await taskCreated(movedId);
    expect(ev!.payload).toMatchObject({ taskId: movedId, projectId: target.id, movedFrom: source.id });
  });
});

describe('bulk task edits', () => {
  it('refuse an edit that changes nothing, and announce only the tasks they changed', async () => {
    const a = await newTask('owner', ws.projectId, 'Bulk low');
    const b = await newTask('owner', ws.projectId, 'Bulk already high');
    const { db } = getDb();
    await db.update(schema.tasks).set({ priority: 'high' }).where(eq(schema.tasks.id, b.id));
    expect((await as('owner').post('/tasks/bulk', { taskIds: [a.id, b.id] })).status).toBe(400);
    expect((await json(as('owner').post('/tasks/bulk', { taskIds: [a.id, b.id], priority: 'high' }))).updated).toBe(2);
    const updated = await db.select({ id: events.aggregateId }).from(events).where(and(eq(events.type, 'task.updated'), inArray(events.aggregateId, [a.id, b.id])));
    expect(updated.map((e) => e.id)).toEqual([a.id]);
  });
});


describe('publication events (content plan 2026-11-30-001, U8, R24)', () => {
  const TEXT = 'The words of the post, which no event carries';
  const TOPIC = 'Launch teaser';

  async function brandIn(projectId: string, name: string) {
    const brand = await json(as('owner').post('/content/brands', { projectId, name }));
    const account = await json(as('owner').post(`/content/brands/${brand.id}/accounts`, { networkId: 'cnet_x', handle: `@${name.toLowerCase()}` }));
    const rubric = await json(as('owner').post(`/content/brands/${brand.id}/rubrics`, { name: 'News' }));
    return { id: brand.id as string, account: account.id as string, rubric: rubric.id as string };
  }

  async function inReview(brand: { account: string; rubric: string }) {
    const draft = await json(as('owner').post('/content/items', {
      accountId: brand.account, rubricId: brand.rubric, topic: TOPIC, publishAt: '2026-12-02T09:00:00Z', parts: [{ body: TEXT }],
    }));
    const res = await as('owner').post(`/content/items/${draft.id}/submit`, { version: draft.version });
    expect(res.status).toBe(200);
    return json(res);
  }

  async function approve(item: { id: string; version: number }) {
    const res = await as('owner').post(`/content/items/${item.id}/approve`, { version: item.version });
    expect(res.status).toBe(200);
    return json(res);
  }

  let content: { solovei: Awaited<ReturnType<typeof brandIn>>; other: Awaited<ReturnType<typeof brandIn>>; hidden: Awaited<ReturnType<typeof brandIn>> };
  let publisher: { id: string };

  beforeAll(async () => {
    const typeId = (await json(as('owner').post('/project-types', { name: 'Content', revenueSource: 'none' }))).id;
    const social = await json(as('owner').post('/projects', { name: 'Social', key: 'SOC', projectTypeId: typeId }));
    const vault = await json(as('owner').post('/projects', { name: 'Vault', key: 'VLT', projectTypeId: typeId, visibility: 'private' }));
    content = { solovei: await brandIn(social.id, 'Solovei'), other: await brandIn(social.id, 'Other'), hidden: await brandIn(vault.id, 'Hidden') };
    publisher = await createAgent(users, { name: 'Publisher' });
    // An agent reaches only the projects it is a member of: Social, not Vault.
    await addProjectMember(users, social.id, publisher.id);
    await drainOutbox();
  });

  it('an approval in the filtered brand starts the publisher with the item\'s id, brand and status, and it reads the item with get_content', async () => {
    const automation = await create('owner', {
      name: 'Publish approved', runAs: 'agent', agentUserId: publisher.id,
      instruction: 'Publish {{event.itemId}} of brand {{event.brandId}} ({{event.status}}).',
      event: { type: 'content.approved', filters: { brandId: content.solovei.id } },
    });
    expect(automation.event).toEqual({ type: 'content.approved', filters: { brandId: content.solovei.id } });

    // Another brand: no run.
    await approve(await inReview(content.other));
    await drainOutbox();
    expect(await runsOf(automation.id)).toHaveLength(0);

    const item = await approve(await inReview(content.solovei));
    await drainOutbox();
    const runs = await runsOf(automation.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.prompt).toBe(`Publish ${item.id} of brand ${content.solovei.id} (approved).`);

    let read: any;
    const seen = playing(async (_input, mcp) => {
      read = await mcp.callTool({ name: 'get_content', arguments: { id: item.id } });
      return report('Read the approved snapshot.');
    });
    await execute(runs[0]!.id);
    const prompt = seen[0]!.prompt;
    expect(prompt).toContain('Automation: "Publish approved" · When a publication is approved');
    expect(prompt).toContain(`Event: content.approved · content_item ${item.id} · itemId ${item.id} · brandId ${content.solovei.id} · status approved`);
    expect(prompt).toContain(`Read it with: get_content (id ${item.id}). The event carries no text of its own.`);
    // The brief names the record; its topic and text are read under the agent's own access, not handed over.
    expect(prompt).not.toContain(TOPIC);
    expect(prompt).not.toContain(TEXT);
    expect(read.isError).toBeFalsy();
    expect(textOf(read)).toContain(TEXT);
    // And the run's log, which its owner reads, does not quote it either.
    const logged = await getDb().db.select().from(schema.agentRunEvents).where(eq(schema.agentRunEvents.runId, runs[0]!.id));
    expect(logged.length).toBeGreaterThan(0);
    expect(JSON.stringify(logged)).not.toContain(TEXT);
  });

  it('a publication in a private project the agent is not on starts nothing; returned, submitted and published start theirs', async () => {
    const onReturn = await create('owner', {
      name: 'Fix returned', runAs: 'agent', agentUserId: publisher.id, instruction: 'Fix {{event.itemId}}, now {{event.status}}.', event: { type: 'content.returned' },
    });
    const hidden = await inReview(content.hidden);
    expect((await as('owner').post(`/content/items/${hidden.id}/return`, { version: hidden.version, comment: 'Shorter, please' })).status).toBe(200);
    await drainOutbox();
    expect(await runsOf(onReturn.id)).toHaveLength(0);

    const visible = await inReview(content.solovei);
    expect((await as('owner').post(`/content/items/${visible.id}/return`, { version: visible.version, comment: 'Shorter, please' })).status).toBe(200);
    await drainOutbox();
    const returned = await runsOf(onReturn.id);
    expect(returned).toHaveLength(1);
    expect(returned[0]!.prompt).toBe(`Fix ${visible.id}, now draft.`);

    // A person's own automations: one on submit, one on publish.
    const onSubmit = await create('member', { name: 'Review prep', instruction: 'Check {{event.itemId}} ({{event.status}}).', event: { type: 'content.submitted' } });
    const onPublish = await create('owner', { name: 'Log it', instruction: 'Log {{event.itemId}} ({{event.status}}).', event: { type: 'content.published', filters: { brandId: content.solovei.id } } });
    const submitted = await inReview(content.solovei);
    await drainOutbox();
    expect((await runsOf(onSubmit.id)).map((r) => r.prompt)).toEqual([`Check ${submitted.id} (in_review).`]);
    const approved = await approve(submitted);
    const published = await as('owner').post(`/content/items/${approved.id}/published`, { url: 'https://x.com/solovei/status/1', snapshotHash: approved.snapshotHash });
    expect(published.status).toBe(200);
    await drainOutbox();
    expect((await runsOf(onPublish.id)).map((r) => r.prompt)).toEqual([`Log ${approved.id} (published).`]);
  });

  it('refuses a filter the publication events do not declare', async () => {
    for (const filters of [{ status: 'approved' }, { projectId: ws.projectId }, { accountId: content.solovei.account }]) {
      expect((await as('owner').post('/automations', {
        name: 'x', runAs: 'me', instruction: 'x', event: { type: 'content.approved', filters },
      })).status).toBe(400);
    }
    expect((await as('owner').post('/automations', {
      name: 'x', runAs: 'me', instruction: 'Read {{event.topic}}.', event: { type: 'content.submitted' },
    })).status).toBe(400);
  });
});
