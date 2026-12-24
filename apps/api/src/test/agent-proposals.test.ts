/**
 * An agent's irreversible action waits for a person (plan 2026-11-28-001,
 * U4, R1-R9). A task run's token carries its profile's confirm policy; under
 * `irreversible` a destructive tool call over the hosted MCP endpoint is
 * stored as a proposal and runs nothing. Approving runs it once, as the
 * approver; declining, expiry and a second approval are refused; a summary
 * never names a record its reader cannot open. A token with policy `none`
 * behaves exactly as before.
 *
 * The MCP route needs Node's req/res and calls the API back over localhost,
 * so the app listens on a real port for this file and env.port points at it.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { AddressInfo } from 'node:net';
import { createServer, type ServerResponse } from 'node:http';
import { serve, type ServerType } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { getDb, schema, eq, and } from '@ordi/db';
import { ulid } from 'ulid';
import { app, resetDb, seedRolesAndUsers, reqAs, json } from './helpers';
import { setupWorkspace, createAgent, addProjectMember, addCredential, type Workspace } from './agents-helpers';
import { SUPPORTED_RUN_SUBJECTS } from '../domains/agents/run-backend';
import { claimRuns, finishRun, queueRun, startRun } from '../domains/agents/runs';
import { OUTCOME_UNKNOWN, declineProposal, setApprovalTimeoutForTests, sweepAgentProposals } from '../domains/agents/proposals';
import { agentActor } from '../domains/agents/run-service';
import { SUMMARY_TOOLS } from '../domains/agents/proposal-summary';
import { generateToken, sha256 } from '../lib/crypto';
import { env } from '../env';
import { MCP_SOMETIMES_APPROVAL_TOOLS, mcpApprovalTools } from '@ordi/shared';
import { MCP_INTERNAL_HEADER } from '../core/mcp-internal';
import { PASTED_SECRET_MARKER } from '../domains/agents/pasted-secrets';

let ws: Workspace;
let http: ServerType;
let origin = '';
let agentId = '';
let privateProjectId = '';
let invoiceId = '';
const savedPort = env.port;

beforeAll(async () => {
  await resetDb();
  const users = await seedRolesAndUsers();
  ws = await setupWorkspace(users, 'AGT');
  await addCredential(users);
  agentId = (await createAgent(users)).id;
  await addProjectMember(users, ws.projectId, agentId);

  const owner = reqAs(users.owner!.cookie);
  const type = await json(owner.post('/project-types', { name: 'Private type', revenueSource: 'none' }));
  const priv = await json(owner.post('/projects', { name: 'Secret Merger Plans', key: 'PRIV', projectTypeId: type.id, visibility: 'private' }));
  privateProjectId = priv.id;

  const { db } = getDb();
  const companyId = ulid();
  await db.insert(schema.companies).values({ id: companyId, name: 'Acme Confidential' });
  invoiceId = ulid();
  await db.insert(schema.invoices).values({ id: invoiceId, companyId, number: 'INV-0042', issueDate: '2026-11-28', publicToken: generateToken() });

  // No hostname: both localhost addresses reach it, as the MCP route calls back on localhost.
  http = serve({ fetch: app.fetch, port: 0 });
  await new Promise<void>((resolve) => (http.listening ? resolve() : http.once('listening', () => resolve())));
  const port = (http.address() as AddressInfo).port;
  env.port = port;
  origin = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  env.port = savedPort;
  await new Promise<void>((resolve) => http.close(() => resolve()));
});

/** A started task run of the agent, requested by `requestedBy`: its token, and a finisher. */
async function startedRun(requestedBy: string, on: { taskId: string; projectId: string } = ws) {
  const runId = await queueRun({ agentUserId: agentId, taskId: on.taskId, projectId: on.projectId, trigger: 'manual', requestedBy });
  if (!runId) throw new Error('run not queued');
  const [claimed] = await claimRuns('proposal-test-worker', 1, SUPPORTED_RUN_SUBJECTS);
  const started = await startRun(claimed!.id);
  if (!started) throw new Error('run not started');
  return { runId, token: started.token, finish: () => finishRun(runId, { status: 'succeeded' }) };
}

async function mcpWith(token: string) {
  const client = new Client({ name: 'agent', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${origin}/api/v1/mcp?preload=run`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }));
  return client;
}

const textOf = (res: any): string => res.content[0].text;

/** One call by the agent in a fresh run requested by the member; the run ends after it. */
async function agentCalls(name: string, args: Record<string, unknown>, requestedBy = ws.users.member!.userId, on: { taskId: string; projectId: string } = ws) {
  const run = await startedRun(requestedBy, on);
  const client = await mcpWith(run.token);
  try {
    const res = await client.callTool({ name, arguments: args });
    return { res, runId: run.runId };
  } finally {
    await client.close();
    await run.finish();
  }
}

async function taskTitle(): Promise<string> {
  const [t] = await getDb().db.select({ title: schema.tasks.title }).from(schema.tasks).where(eq(schema.tasks.id, ws.taskId));
  return t!.title;
}

async function proposalRow(id: string) {
  const [row] = await getDb().db.select().from(schema.agentProposals).where(eq(schema.agentProposals.id, id));
  return row!;
}

async function activity(id: string) {
  return getDb().db.select().from(schema.activityLog)
    .where(and(eq(schema.activityLog.entityType, 'agent_proposal'), eq(schema.activityLog.entityId, id)))
    .orderBy(schema.activityLog.createdAt);
}

describe('the run token', () => {
  it('carries purpose run and the profile\'s policy, which is on by default and for existing profiles', async () => {
    const agent = await json(reqAs(ws.users.owner!.cookie).get(`/agents/${agentId}`));
    expect(agent.confirmIrreversible).toBe(true);
    const run = await startedRun(ws.users.member!.userId);
    const [token] = await getDb().db.select().from(schema.apiTokens).where(eq(schema.apiTokens.hash, sha256(run.token)));
    expect(token).toMatchObject({ purpose: 'run', confirmPolicy: 'irreversible' });
    await run.finish();
  });

  it('a token made without the columns – every token before the migration – is personal with policy none', async () => {
    const { db } = getDb();
    const id = ulid();
    await db.insert(schema.apiTokens).values({ id, userId: ws.users.owner!.userId, name: 'old', hash: sha256(generateToken()), prefix: 'ordi_old', scopes: [] });
    const [row] = await db.select().from(schema.apiTokens).where(eq(schema.apiTokens.id, id));
    expect(row).toMatchObject({ purpose: 'personal', confirmPolicy: 'none' });
  });
});

describe('a proposed skill', () => {
  it('is read by who decides it: a colleague on the same task sees neither its name nor its text', async () => {
    const colleague = ws.users.manager!;
    await getDb().db.insert(schema.projectMembers).values({ projectId: ws.projectId, userId: colleague.userId, role: 'member' }).onConflictDoNothing();
    const { res } = await agentCalls('create_skill', { name: 'Raise plan', instruction: 'Compare what we pay.' });
    const { proposalId } = JSON.parse(textOf(res));
    const forDecider = await json(reqAs(ws.users.member!.cookie).get(`/agent-proposals/${proposalId}`));
    expect(forDecider).toMatchObject({ canDecide: true, arguments: { instruction: 'Compare what we pay.' } });
    const seen = await reqAs(colleague.cookie).get(`/agent-proposals/${proposalId}`);
    expect(seen.status).toBe(200);
    const text = await seen.text();
    expect(text).not.toMatch(/Raise plan|Compare what we pay/);
    expect(JSON.parse(text)).toMatchObject({ canDecide: false, arguments: null });
  });
});

describe('a destructive call under the policy', () => {
  it('stores a proposal waiting on the person who asked, and changes nothing', async () => {
    const before = await taskTitle();
    const { res, runId } = await agentCalls('update_task', { taskId: 'AGT-1', title: 'Rewritten by the agent' });
    expect(res.isError).toBeFalsy();
    const body = JSON.parse(textOf(res));
    expect(body).toMatchObject({ proposed: true, waitingOn: 'Member' });
    expect(body.message).toMatch(/do not call the tool again/i);
    expect(await taskTitle()).toBe(before);

    const row = await proposalRow(body.proposalId);
    expect(row).toMatchObject({
      status: 'pending', tool: 'update_task', runId, subject: 'task', taskId: ws.taskId,
      agentUserId: agentId, waitingOn: ws.users.member!.userId, arguments: { taskId: 'AGT-1', title: 'Rewritten by the agent' },
    });
    expect(row.expiresAt.getTime() - row.createdAt.getTime()).toBeGreaterThan(6.9 * 86_400_000);
    expect((await activity(row.id)).map((a) => [a.action, a.actorId])).toEqual([['proposed', agentId]]);
  });

  it('is refused before it is stored when it carries the pasted-secret mark (ORD-74)', async () => {
    const { db } = getDb();
    const count = async () => (await db.select({ id: schema.agentProposals.id }).from(schema.agentProposals)).length;
    const before = await count();
    for (const [tool, args] of [
      ['update_task', { taskId: 'AGT-1', text: `Staging password: ${PASTED_SECRET_MARKER}\n\nDone: imported.` }],
      ['update_kb_page', { pageId: ulid(), text: `export API_KEY="${PASTED_SECRET_MARKER}"` }],
    ] as const) {
      const { res } = await agentCalls(tool, args);
      expect(res.isError).toBe(true);
      expect(textOf(res)).toContain('nothing was saved');
    }
    expect(await count()).toBe(before);
  });

  it('update_task runs at once when it moves the task, and waits when it rewrites the text or the title (ORD-47)', async () => {
    const { db } = getDb();
    // A task of its own: the other scenarios read AGT-1's trail.
    const other = await json(reqAs(ws.users.owner!.cookie).post('/tasks', { projectId: ws.projectId, title: 'Move me', statusId: ws.todoStatusId }));
    const moved = await agentCalls('update_task', { taskId: other.id, priority: 'high', status: 'In review' });
    expect(moved.res.isError, textOf(moved.res)).toBeFalsy();
    expect(JSON.parse(textOf(moved.res)).proposed).toBeUndefined();
    const read = async () => (await db.select({ title: schema.tasks.title, priority: schema.tasks.priority, statusId: schema.tasks.statusId }).from(schema.tasks).where(eq(schema.tasks.id, other.id)))[0];
    expect(await read()).toEqual({ title: 'Move me', priority: 'high', statusId: ws.reviewStatusId });
    expect(await db.select().from(schema.agentProposals).where(eq(schema.agentProposals.runId, moved.runId))).toEqual([]);

    for (const args of [{ taskId: other.id, text: 'A new body' }, { taskId: other.id, title: 'A new title', priority: 'low' }]) {
      const { res } = await agentCalls('update_task', args);
      expect(JSON.parse(textOf(res)).proposed, JSON.stringify(args)).toBe(true);
    }
    expect(await read()).toEqual({ title: 'Move me', priority: 'high', statusId: ws.reviewStatusId });
  });

  it('a write the agent makes in the same run still runs', async () => {
    const { res } = await agentCalls('comment_on_task', { taskId: 'AGT-1', text: 'Working on it' });
    expect(res.isError).toBeFalsy();
    expect(JSON.parse(textOf(res)).proposed).toBeUndefined();
  });

  it('shows in the Inbox of the person it waits on, with the count', async () => {
    const member = reqAs(ws.users.member!.cookie);
    const countBefore = (await json(member.get('/inbox/count'))).proposals;
    const { res } = await agentCalls('update_task', { taskId: 'AGT-1', title: 'Another rewrite' });
    const { proposalId } = JSON.parse(textOf(res));
    const count = await json(member.get('/inbox/count'));
    expect(count.proposals).toBe(countBefore + 1);
    const inbox = await json(member.get('/inbox'));
    expect(inbox.totals.proposals).toBe(count.proposals);
    const card = inbox.proposals.find((p: any) => p.id === proposalId);
    expect(card).toMatchObject({
      status: 'pending', tool: 'update_task', canDecide: true,
      summary: 'Rewrite a task: AGT-1 Fix the flaky login test – Project AGT',
      task: { id: ws.taskId, ref: 'AGT-1' }, agent: { id: agentId }, waitingOn: { id: ws.users.member!.userId },
    });
    // Nobody else's Inbox has it.
    const sales = await json(reqAs(ws.users.sales!.cookie).get('/inbox'));
    expect(sales.proposals.map((p: any) => p.id)).not.toContain(proposalId);
  });
});

describe('approving', () => {
  it('runs the call once, as the approver, and records who decided', async () => {
    const { res } = await agentCalls('update_task', { taskId: 'AGT-1', title: 'Approved title' });
    const { proposalId } = JSON.parse(textOf(res));
    const approved = await json(reqAs(ws.users.member!.cookie).post(`/agent-proposals/${proposalId}/approve`));
    expect(approved).toMatchObject({ status: 'approved', decidedBy: { id: ws.users.member!.userId }, canDecide: false });
    expect(approved.result).toBeTruthy();
    expect(await taskTitle()).toBe('Approved title');
    // The change is the member's, not the agent's.
    const [change] = await getDb().db.select().from(schema.activityLog)
      .where(and(eq(schema.activityLog.entityType, 'task'), eq(schema.activityLog.entityId, ws.taskId), eq(schema.activityLog.action, 'updated')));
    expect(change?.actorId).toBe(ws.users.member!.userId);
    expect((await activity(proposalId)).map((a) => [a.action, a.actorId])).toEqual([
      ['proposed', agentId], ['approved', ws.users.member!.userId], ['executed', ws.users.member!.userId],
    ]);
    // The five-minute token is revoked and never listed with the person's own.
    const approvalTokens = await getDb().db.select().from(schema.apiTokens)
      .where(and(eq(schema.apiTokens.userId, ws.users.member!.userId), eq(schema.apiTokens.purpose, 'approval')));
    expect(approvalTokens).toHaveLength(1);
    expect(approvalTokens[0]!.revokedAt).not.toBeNull();
    // The call's five minutes, and a minute more so expiry never decides a call near the limit.
    const life = approvalTokens[0]!.expiresAt!.getTime() - approvalTokens[0]!.createdAt.getTime();
    expect(life).toBeGreaterThan(5 * 60_000 + 59_000);
    expect(life).toBeLessThanOrEqual(6 * 60_000 + 1000);
    const listed = await json(reqAs(ws.users.member!.cookie).get('/auth/tokens'));
    expect(listed.data.map((t: any) => t.id)).not.toContain(approvalTokens[0]!.id);
    // Another reader of the task sees the outcome, not the result the approver's rights produced.
    const seen = await json(reqAs(ws.users.sales!.cookie).get(`/agent-proposals/${proposalId}`));
    expect(seen).toMatchObject({ status: 'approved', result: null });
  });

  it('a racing second approval conflicts, and the call runs once', async () => {
    const { res } = await agentCalls('update_task', { taskId: 'AGT-1', title: 'Raced title' });
    const { proposalId } = JSON.parse(textOf(res));
    const owner = reqAs(ws.users.owner!.cookie);
    const member = reqAs(ws.users.member!.cookie);
    const [a, b] = await Promise.all([member.post(`/agent-proposals/${proposalId}/approve`), owner.post(`/agent-proposals/${proposalId}/approve`)]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const executed = (await activity(proposalId)).filter((x) => x.action === 'executed' || x.action === 'failed');
    expect(executed).toHaveLength(1);
    // And again after the fact.
    const again = await member.post(`/agent-proposals/${proposalId}/approve`);
    expect(again.status).toBe(409);
    expect((await json(again)).error.details).toMatchObject({ id: proposalId, status: 'approved' });
  });

  it('an approver without the permission gets failed, and nothing changes', async () => {
    // update_project needs project admin; the member who asked is a member only.
    const { res } = await agentCalls('update_project', { project: 'AGT', name: 'Renamed by approval' });
    const { proposalId } = JSON.parse(textOf(res));
    const decided = await json(reqAs(ws.users.member!.cookie).post(`/agent-proposals/${proposalId}/approve`));
    expect(decided.status).toBe('failed');
    expect(decided.error).toMatch(/forbidden|not_found/);
    const [p] = await getDb().db.select({ name: schema.projects.name }).from(schema.projects).where(eq(schema.projects.id, ws.projectId));
    expect(p!.name).toBe('Project AGT');
    expect((await proposalRow(proposalId)).status).toBe('failed');
    expect((await activity(proposalId)).map((a) => a.action)).toEqual(['proposed', 'approved', 'failed']);
  });

  it('sending an invoice for an approver without finance fails as forbidden; the invoice stays a draft', async () => {
    const { res } = await agentCalls('send_invoice', { invoiceId });
    const { proposalId } = JSON.parse(textOf(res));
    const decided = await json(reqAs(ws.users.member!.cookie).post(`/agent-proposals/${proposalId}/approve`));
    expect(decided.status).toBe('failed');
    expect(decided.error).toContain('[forbidden]');
    const [inv] = await getDb().db.select({ status: schema.invoices.status }).from(schema.invoices).where(eq(schema.invoices.id, invoiceId));
    expect(inv!.status).toBe('draft');
  });
});

describe('who decides', () => {
  it('not the agent, with its run token, even on its own proposal', async () => {
    const run = await startedRun(ws.users.member!.userId);
    const client = await mcpWith(run.token);
    const res = await client.callTool({ name: 'update_task', arguments: { taskId: 'AGT-1', title: 'Self-approved' } });
    await client.close();
    const { proposalId } = JSON.parse(textOf(res));
    const attempt = await app.request(`/api/v1/agent-proposals/${proposalId}/approve`, { method: 'POST', headers: { Authorization: `Bearer ${run.token}` } });
    expect(attempt.status).toBe(403);
    await run.finish();
    expect((await proposalRow(proposalId)).status).toBe('pending');
  });

  it('not a reader of the task it does not wait on; an agents.manage holder may', async () => {
    const { res } = await agentCalls('update_task', { taskId: 'AGT-1', title: 'Decided by the owner' });
    const { proposalId } = JSON.parse(textOf(res));
    const sales = reqAs(ws.users.sales!.cookie);
    expect((await json(sales.get(`/agent-proposals?taskId=${ws.taskId}`))).data.find((p: any) => p.id === proposalId)?.canDecide).toBe(false);
    expect((await sales.post(`/agent-proposals/${proposalId}/approve`)).status).toBe(403);
    expect((await sales.post(`/agent-proposals/${proposalId}/decline`, {})).status).toBe(403);
    const owner = reqAs(ws.users.owner!.cookie);
    expect((await json(owner.get(`/agent-proposals/${proposalId}`))).canDecide).toBe(true);
    expect((await json(owner.post(`/agent-proposals/${proposalId}/decline`, { reason: 'Not now' }))).status).toBe('declined');
  });
});

describe('a decision holding its lock', () => {
  it('takes no second connection: with one connection of the pool free, it still goes straight through', async () => {
    const { proposalId } = JSON.parse(textOf((await agentCalls('update_task', { taskId: 'AGT-1', title: 'Pool' })).res));
    const member = await agentActor(ws.users.member!.userId);
    // Hold nine of the pool's ten connections (postgres.js runs a query only
    // once it is awaited: then() starts each now).
    const { sql } = getDb();
    const busy = Array.from({ length: 9 }, () => sql`select pg_sleep(3)`.then(() => {}));
    await new Promise((r) => setTimeout(r, 200));
    const started = Date.now();
    const declined = await declineProposal(member, proposalId);
    const took = Date.now() - started;
    await Promise.all(busy);
    expect(declined.status).toBe('declined');
    // A decision that asked the pool for another connection while holding
    // the row lock would have waited for the sleeps to end.
    expect(took).toBeLessThan(2000);
  }, 20_000);
});

describe('declining and expiry', () => {
  it('declining records the reason and runs nothing; approving after it conflicts', async () => {
    const before = await taskTitle();
    const { res } = await agentCalls('update_task', { taskId: 'AGT-1', title: 'Declined title' });
    const { proposalId } = JSON.parse(textOf(res));
    const member = reqAs(ws.users.member!.cookie);
    const declined = await json(member.post(`/agent-proposals/${proposalId}/decline`, { reason: 'Keep the old title' }));
    expect(declined).toMatchObject({ status: 'declined', declineReason: 'Keep the old title', decidedBy: { id: ws.users.member!.userId } });
    expect((await member.post(`/agent-proposals/${proposalId}/approve`)).status).toBe(409);
    expect(await taskTitle()).toBe(before);
    expect((await activity(proposalId)).map((a) => a.action)).toEqual(['proposed', 'declined']);
  });

  it('a proposal expires after 7 days: it leaves the Inbox and cannot be approved', async () => {
    const { res } = await agentCalls('update_task', { taskId: 'AGT-1', title: 'Too late' });
    const { proposalId } = JSON.parse(textOf(res));
    const { db } = getDb();
    const row = await proposalRow(proposalId);
    const eightDaysLater = new Date(row.createdAt.getTime() + 8 * 86_400_000);
    // Seven days on, it is still pending.
    expect((await sweepAgentProposals(new Date(row.createdAt.getTime() + 6 * 86_400_000))).expired).toBe(0);
    await db.update(schema.agentProposals).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(schema.agentProposals.id, proposalId));

    const member = reqAs(ws.users.member!.cookie);
    expect((await json(member.get('/inbox'))).proposals.map((p: any) => p.id)).not.toContain(proposalId);
    expect(await json(member.get(`/agent-proposals/${proposalId}`))).toMatchObject({ status: 'expired', canDecide: false });
    const attempt = await member.post(`/agent-proposals/${proposalId}/approve`);
    expect(attempt.status).toBe(409);
    expect((await json(attempt)).error.message).toMatch(/expired/);
    expect((await proposalRow(proposalId)).status).toBe('expired');
    expect(await taskTitle()).not.toBe('Too late');
    // The expiry is the system's decision, in the log (R8).
    const expiredLine = (await activity(proposalId)).find((a) => a.action === 'expired');
    expect(expiredLine).toMatchObject({ actorId: null, actorType: 'system' });
    expect((await sweepAgentProposals(eightDaysLater)).expired).toBeGreaterThanOrEqual(0);
  });

  it('the sweep marks every pending proposal past its expiry', async () => {
    const { res } = await agentCalls('update_task', { taskId: 'AGT-1', title: 'Swept' });
    const { proposalId } = JSON.parse(textOf(res));
    const row = await proposalRow(proposalId);
    expect((await sweepAgentProposals(new Date(row.expiresAt.getTime() + 1))).expired).toBeGreaterThanOrEqual(1);
    expect((await proposalRow(proposalId)).status).toBe('expired');
    expect((await activity(proposalId)).map((a) => [a.action, a.actorType])).toEqual([['proposed', 'agent'], ['expired', 'system']]);
    // Already marked expired: approving it is refused as expired, not as decided.
    const attempt = await reqAs(ws.users.member!.cookie).post(`/agent-proposals/${proposalId}/approve`);
    expect(attempt.status).toBe(409);
    expect((await json(attempt)).error.message).toMatch(/expired/);
  });

  it('an approved call whose outcome was never recorded is failed as unknown after 15 minutes', async () => {
    const { db } = getDb();
    const lost = JSON.parse(textOf((await agentCalls('update_task', { taskId: 'AGT-1', title: 'Lost' })).res)).proposalId as string;
    const recent = JSON.parse(textOf((await agentCalls('update_task', { taskId: 'AGT-1', title: 'Still running' })).res)).proposalId as string;
    const member = ws.users.member!.userId;
    // What a process that died between the decision and the outcome leaves behind.
    await db.update(schema.agentProposals).set({ status: 'approved', decidedBy: member, decidedAt: new Date(Date.now() - 20 * 60_000) }).where(eq(schema.agentProposals.id, lost));
    await db.update(schema.agentProposals).set({ status: 'approved', decidedBy: member, decidedAt: new Date(Date.now() - 5 * 60_000) }).where(eq(schema.agentProposals.id, recent));
    const swept = await sweepAgentProposals();
    expect(swept.outcomeUnknown).toBe(1);
    expect(await proposalRow(lost)).toMatchObject({ status: 'failed', error: OUTCOME_UNKNOWN, executedAt: null });
    expect((await proposalRow(recent)).status).toBe('approved');
    expect((await activity(lost)).at(-1)).toMatchObject({ action: 'failed', actorId: null, actorType: 'system' });
    // The approver reads why.
    expect((await json(reqAs(ws.users.member!.cookie).get(`/agent-proposals/${lost}`))).error).toBe(OUTCOME_UNKNOWN);
    // An outcome that arrives late does not overwrite it either: the row is no longer approved.
    await db.update(schema.agentProposals).set({ status: 'failed', error: 'done elsewhere' }).where(eq(schema.agentProposals.id, recent));
  });

  it('approval tokens are deleted a day after they end; newer ones are kept', async () => {
    const { db } = getDb();
    const mk = async (revokedAt: Date) => {
      const id = ulid();
      await db.insert(schema.apiTokens).values({ id, userId: ws.users.member!.userId, name: 'approved proposal x', hash: sha256(generateToken()), prefix: 'ordi_x', scopes: [], purpose: 'approval', revokedAt, expiresAt: revokedAt });
      return id;
    };
    const old = await mk(new Date(Date.now() - 2 * 86_400_000));
    const fresh = await mk(new Date(Date.now() - 60_000));
    expect((await sweepAgentProposals()).tokensDeleted).toBeGreaterThanOrEqual(1);
    const left = (await db.select({ id: schema.apiTokens.id }).from(schema.apiTokens).where(eq(schema.apiTokens.purpose, 'approval'))).map((r) => r.id);
    expect(left).not.toContain(old);
    expect(left).toContain(fresh);
  });
});

describe('the run token is MCP-only', () => {
  it('refuses the token on REST, so an agent with a shell cannot step around the proposal', async () => {
    const run = await startedRun(ws.users.member!.userId);
    const bearer = (extra: Record<string, string> = {}) => ({ Authorization: `Bearer ${run.token}`, 'content-type': 'application/json', ...extra });
    try {
      const send = await app.request(`/api/v1/invoices/${invoiceId}/send`, { method: 'POST', headers: bearer(), body: '{}' });
      expect(send.status).toBe(403);
      expect((await json(send)).error.message).toMatch(/only through ordi's MCP server/);
      const patch = await app.request(`/api/v1/tasks/${ws.taskId}`, { method: 'PATCH', headers: bearer(), body: JSON.stringify({ title: 'Around the policy' }) });
      expect(patch.status).toBe(403);
      // A guessed marker is no marker.
      const forged = await app.request(`/api/v1/tasks/${ws.taskId}`, { method: 'PATCH', headers: bearer({ [MCP_INTERNAL_HEADER]: 'x'.repeat(64) }), body: JSON.stringify({ title: 'Around the policy' }) });
      expect(forged.status).toBe(403);
      expect((await app.request(`/api/v1/tasks/${ws.taskId}`, { headers: bearer() })).status).toBe(403);
      expect(await taskTitle()).not.toBe('Around the policy');
      const [inv] = await getDb().db.select({ status: schema.invoices.status }).from(schema.invoices).where(eq(schema.invoices.id, invoiceId));
      expect(inv!.status).toBe('draft');

      // The same token through ordi's MCP server: reads and writes run, the send is a proposal.
      const client = await mcpWith(run.token);
      expect((await client.callTool({ name: 'get_task', arguments: { taskId: 'AGT-1' } })).isError).toBeFalsy();
      const sent = await client.callTool({ name: 'send_invoice', arguments: { invoiceId } });
      expect(JSON.parse(textOf(sent)).proposed).toBe(true);
      await client.close();
    } finally {
      await run.finish();
    }
  });

  it('a run token with policy none is a REST credential as before', async () => {
    const owner = reqAs(ws.users.owner!.cookie);
    const agent = await json(owner.get(`/agents/${agentId}`));
    await owner.patch(`/agents/${agentId}`, { confirmIrreversible: false, version: agent.version });
    try {
      const run = await startedRun(ws.users.member!.userId);
      const res = await app.request(`/api/v1/tasks/${ws.taskId}`, { headers: { Authorization: `Bearer ${run.token}` } });
      expect(res.status).toBe(200);
      await run.finish();
    } finally {
      const now = await json(owner.get(`/agents/${agentId}`));
      await owner.patch(`/agents/${agentId}`, { confirmIrreversible: true, version: now.version });
    }
  });
});

describe('upsert_task over an existing task', () => {
  it('on a task it never fingerprinted, it is a proposal; approved, it runs as the approver', async () => {
    const { db } = getDb();
    const [t] = await db.select({ customFields: schema.tasks.customFields }).from(schema.tasks).where(eq(schema.tasks.id, ws.taskId));
    await db.update(schema.tasks).set({ customFields: { ...(t!.customFields as Record<string, unknown>), external_key: 'login-test' } }).where(eq(schema.tasks.id, ws.taskId));
    const before = await taskTitle();
    const { res } = await agentCalls('upsert_task', { project: 'AGT', key: 'login-test', title: 'Overwritten by upsert' });
    const body = JSON.parse(textOf(res));
    expect(body.proposed).toBe(true);
    expect(await taskTitle()).toBe(before);
    const card = await json(reqAs(ws.users.member!.cookie).get(`/agent-proposals/${body.proposalId}`));
    expect(card).toMatchObject({ tool: 'upsert_task', summary: `Create or update a task by key: AGT-1 ${before} – Project AGT` });
    expect((await proposalRow(body.proposalId)).targetId).toBe(ws.taskId);
    const approved = await json(reqAs(ws.users.member!.cookie).post(`/agent-proposals/${body.proposalId}/approve`));
    expect(approved.status).toBe('approved');
    expect(await taskTitle()).toBe('Overwritten by upsert');
  });

  it('approval refuses once the key names another task, and changes neither', async () => {
    const { db } = getDb();
    const owner = reqAs(ws.users.owner!.cookie);
    const other = await json(owner.post('/tasks', { projectId: ws.projectId, title: 'Another task', statusId: ws.todoStatusId }));
    const fields = async (id: string) => ((await db.select({ customFields: schema.tasks.customFields }).from(schema.tasks).where(eq(schema.tasks.id, id)))[0]!.customFields ?? {}) as Record<string, unknown>;
    // A key a person set: no fingerprint of an earlier upsert, so updating it waits.
    const { mcp_content_hash: _hash, ...unhashed } = await fields(ws.taskId);
    await db.update(schema.tasks).set({ customFields: { ...unhashed, external_key: 'moving-key' } }).where(eq(schema.tasks.id, ws.taskId));
    const before = await taskTitle();
    const { res } = await agentCalls('upsert_task', { project: 'agt', key: 'moving-key', title: 'Meant for AGT-1' });
    const { proposalId } = JSON.parse(textOf(res));
    // The project by its key in any case, as the tool resolves it.
    expect((await proposalRow(proposalId)).targetId).toBe(ws.taskId);
    // The key moves to another task before anyone approves.
    const { external_key: _k, ...rest } = await fields(ws.taskId);
    await db.update(schema.tasks).set({ customFields: rest }).where(eq(schema.tasks.id, ws.taskId));
    await db.update(schema.tasks).set({ customFields: { ...(await fields(other.id)), external_key: 'moving-key' } }).where(eq(schema.tasks.id, other.id));
    const decided = await json(reqAs(ws.users.member!.cookie).post(`/agent-proposals/${proposalId}/approve`));
    expect(decided.status).toBe('failed');
    expect(decided.error).toMatch(/key now names a different task/);
    expect(await taskTitle()).toBe(before);
    const [o] = await db.select({ title: schema.tasks.title }).from(schema.tasks).where(eq(schema.tasks.id, other.id));
    expect(o!.title).toBe('Another task');
  });
});

describe('ids that would reach another record (review 2)', () => {
  it('a ../ id cannot send an invoice or rewrite a task, through any tool', async () => {
    const { db } = getDb();
    const [agentUser] = await db.select({ roleId: schema.users.roleId }).from(schema.users).where(eq(schema.users.id, agentId));
    const granted = ['finance.send', 'finance.read', 'finance.write', 'crm.read', 'crm.write'];
    const had = new Set((await db.select({ p: schema.rolePermissions.permission }).from(schema.rolePermissions).where(eq(schema.rolePermissions.roleId, agentUser!.roleId))).map((r) => r.p));
    const added = granted.filter((p) => !had.has(p));
    for (const permission of added) await db.insert(schema.rolePermissions).values({ roleId: agentUser!.roleId, permission });
    try {
      const before = await taskTitle();
      const cancel = await agentCalls('cancel_sales_activity', { activityId: `../invoices/${invoiceId}/send?` });
      expect(cancel.res.isError).toBe(true);
      const [inv] = await db.select({ status: schema.invoices.status, sentAt: schema.invoices.sentAt }).from(schema.invoices).where(eq(schema.invoices.id, invoiceId));
      expect(inv).toMatchObject({ status: 'draft', sentAt: null });
      const deal = await agentCalls('update_deal', { dealId: `../tasks/${ws.taskId}?`, title: 'Rewritten via update_deal traversal' });
      expect(deal.res.isError).toBe(true);
      const milestone = await agentCalls('update_milestone', { milestoneId: `../tasks/${ws.taskId}?`, name: 'Rewritten via update_milestone traversal' });
      expect(milestone.res.isError).toBe(true);
      expect(await taskTitle()).toBe(before);
    } finally {
      for (const permission of added) await db.delete(schema.rolePermissions).where(and(eq(schema.rolePermissions.roleId, agentUser!.roleId), eq(schema.rolePermissions.permission, permission)));
    }
  });

  it('a marker header of another alphabet or length is a 403, not a 500', async () => {
    const run = await startedRun(ws.users.member!.userId);
    try {
      for (const marker of ['é'.repeat(64), 'x', 'ÿ'.repeat(200)]) {
        const res = await app.request(`/api/v1/tasks/${ws.taskId}`, { headers: { Authorization: `Bearer ${run.token}`, [MCP_INTERNAL_HEADER]: marker } });
        expect(res.status, marker.slice(0, 3)).toBe(403);
      }
    } finally {
      await run.finish();
    }
  });
});

describe('a slow approved call', () => {
  /** An API that holds every request until released, in place of this one for the approved call. */
  async function hangingApi() {
    const held: ServerResponse[] = [];
    const server = createServer((_req, response) => { held.push(response); });
    await new Promise<void>((resolve) => server.listen(0, () => resolve()));
    const realPort = env.port;
    env.port = (server.address() as AddressInfo).port;
    const restore = setApprovalTimeoutForTests(300);
    return {
      held,
      release: (status: number, body: string) => { for (const r of held) if (!r.writableEnded) r.writeHead(status, { 'content-type': 'application/json' }).end(body); },
      close: async () => {
        restore();
        env.port = realPort;
        for (const r of held) if (!r.writableEnded) r.end();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  }
  const tokenOf = async (proposalId: string) => (await getDb().db.select().from(schema.apiTokens).where(eq(schema.apiTokens.name, `approved proposal ${proposalId}`)))[0]!;
  const until = async (done: () => Promise<boolean>) => { for (let i = 0; i < 60 && !(await done()); i++) await new Promise((r) => setTimeout(r, 50)); };

  it('times out as outcome unknown; the late failure replaces it, and only then the token goes', async () => {
    const { res } = await agentCalls('update_task', { taskId: 'AGT-1', title: 'Slow write' });
    const { proposalId } = JSON.parse(textOf(res));
    const api = await hangingApi();
    try {
      const decided = await json(reqAs(ws.users.member!.cookie).post(`/agent-proposals/${proposalId}/approve`));
      expect(decided).toMatchObject({ status: 'failed', error: OUTCOME_UNKNOWN });
      expect((await proposalRow(proposalId)).executedAt).not.toBeNull();
      const token = await tokenOf(proposalId);
      expect(token.revokedAt).toBeNull();
      // The token outlives the call's timeout by a minute.
      expect(token.expiresAt!.getTime() - token.createdAt.getTime()).toBeGreaterThan(300 + 59_000);
      // The handler answers late, with a failure: it replaces the unknown, then the token goes.
      api.release(503, '{}');
      await until(async () => !!(await tokenOf(proposalId)).revokedAt);
      expect((await tokenOf(proposalId)).revokedAt).not.toBeNull();
      const row = await proposalRow(proposalId);
      expect(row.status).toBe('failed');
      expect(row.error).not.toBe(OUTCOME_UNKNOWN);
      expect(row.error).toMatch(/503|http_error/);
      expect((await activity(proposalId)).at(-1)).toMatchObject({ action: 'failed', actorId: ws.users.member!.userId, diff: { late: true } });
      expect(await taskTitle()).not.toBe('Slow write');
    } finally {
      await api.close();
    }
  });

  it('a late success turns the proposal approved, with its result', async () => {
    const { res } = await agentCalls('remove_project_resource', { resourceId: 'res-slow' });
    const { proposalId } = JSON.parse(textOf(res));
    const api = await hangingApi();
    try {
      const decided = await json(reqAs(ws.users.member!.cookie).post(`/agent-proposals/${proposalId}/approve`));
      expect(decided).toMatchObject({ status: 'failed', error: OUTCOME_UNKNOWN });
      api.release(200, '{}');
      await until(async () => (await proposalRow(proposalId)).status === 'approved');
      const row = await proposalRow(proposalId);
      expect(row).toMatchObject({ status: 'approved', error: null });
      expect(row.result).toContain('removed');
      expect((await activity(proposalId)).at(-1)).toMatchObject({ action: 'executed', diff: { late: true } });
      await until(async () => !!(await tokenOf(proposalId)).revokedAt);
      expect((await tokenOf(proposalId)).revokedAt).not.toBeNull();
    } finally {
      await api.close();
    }
  });
});

describe('who it waits on, in a private project', () => {
  it('only someone who can open the project; nobody, and it is refused', async () => {
    const { db } = getDb();
    const owner = reqAs(ws.users.owner!.cookie);
    const type = await json(owner.post('/project-types', { name: 'Closed type', revenueSource: 'none' }));
    const closed = await json(owner.post('/projects', { name: 'Closed Room', key: 'CLSD', projectTypeId: type.id, visibility: 'private' }));
    await addProjectMember(ws.users, closed.id, agentId);
    const statuses = (await json(owner.get(`/projects/${closed.id}/task-statuses`))).data as { id: string }[];
    const task = await json(owner.post('/tasks', { projectId: closed.id, title: 'Closed work', statusId: statuses[0]!.id }));
    const on = { taskId: task.id, projectId: closed.id };
    const member = ws.users.member!.userId; // asked for the work, but cannot open CLSD
    const canOpen = async (userId: string) => {
      const who = Object.values(ws.users).find((u) => u.userId === userId)!;
      return (await reqAs(who.cookie).get(`/projects/${closed.id}`)).status === 200;
    };
    expect(await canOpen(member)).toBe(false);
    const deactivated: string[] = [];
    try {
      for (let i = 0; i < 10; i++) {
        const { res } = await agentCalls('update_task', { taskId: task.id, title: 'Closed rewrite' }, member, on);
        if (res.isError) {
          expect(textOf(res)).toMatch(/Nobody in this workspace can approve this action/);
          break;
        }
        const chosen = (await proposalRow(JSON.parse(textOf(res)).proposalId)).waitingOn!;
        expect(chosen).not.toBe(member);
        expect(await canOpen(chosen)).toBe(true);
        // Until nobody who can open it is left.
        await db.update(schema.users).set({ isActive: false }).where(eq(schema.users.id, chosen));
        deactivated.push(chosen);
      }
      expect(deactivated.length).toBeGreaterThanOrEqual(1);
    } finally {
      for (const id of deactivated) await db.update(schema.users).set({ isActive: true }).where(eq(schema.users.id, id));
    }
  });
});

describe('nobody to wait on', () => {
  it('falls back to a holder of agents.manage, and with none refuses to propose', async () => {
    const { db } = getDb();
    const owner = ws.users.owner!.userId;
    const admin = ws.users.admin!.userId;
    // The run was asked for by no person, and the task's and agent's people are gone.
    await db.update(schema.users).set({ isActive: false }).where(eq(schema.users.id, owner));
    try {
      const first = await agentCalls('update_task', { taskId: 'AGT-1', title: 'Nobody asked' }, agentId);
      const proposal = await proposalRow(JSON.parse(textOf(first.res)).proposalId);
      expect(proposal.waitingOn).toBe(admin);

      await db.update(schema.users).set({ isActive: false }).where(eq(schema.users.id, admin));
      const countBefore = (await db.select().from(schema.agentProposals)).length;
      const second = await agentCalls('update_task', { taskId: 'AGT-1', title: 'Nobody asked' }, agentId);
      expect(second.res.isError).toBe(true);
      expect(textOf(second.res)).toMatch(/nothing was done.*Nobody in this workspace can approve this action/);
      expect((await db.select().from(schema.agentProposals)).length).toBe(countBefore);
    } finally {
      await db.update(schema.users).set({ isActive: true }).where(eq(schema.users.id, owner));
      await db.update(schema.users).set({ isActive: true }).where(eq(schema.users.id, admin));
    }
  });
});

describe('a deleted task', () => {
  it('takes its proposals with it: they cannot be read, listed or approved', async () => {
    const { res } = await agentCalls('update_task', { taskId: 'AGT-1', title: 'On a deleted task' });
    const { proposalId } = JSON.parse(textOf(res));
    const { db } = getDb();
    const member = reqAs(ws.users.member!.cookie);
    await db.update(schema.tasks).set({ deletedAt: new Date() }).where(eq(schema.tasks.id, ws.taskId));
    try {
      expect((await member.post(`/agent-proposals/${proposalId}/approve`)).status).toBe(404);
      expect((await member.get(`/agent-proposals/${proposalId}`)).status).toBe(404);
      expect((await member.get(`/agent-proposals?taskId=${ws.taskId}`)).status).toBe(404);
      expect((await json(member.get('/inbox'))).proposals.map((p: any) => p.id)).not.toContain(proposalId);
      expect((await proposalRow(proposalId)).status).toBe('pending');
    } finally {
      await db.update(schema.tasks).set({ deletedAt: null }).where(eq(schema.tasks.id, ws.taskId));
    }
  });
});

describe('summaries', () => {
  it('every tool that waits for approval has a summary resolver', () => {
    expect([...SUMMARY_TOOLS].sort()).toEqual([...mcpApprovalTools(), ...MCP_SOMETIMES_APPROVAL_TOOLS].sort());
  });

  it('a private project\'s name never reaches someone who cannot open it, nor do the arguments that carry it', async () => {
    const { res } = await agentCalls('update_project', { project: 'PRIV', summary: 'Secret Merger Plans go public' });
    const { proposalId } = JSON.parse(textOf(res));
    const member = reqAs(ws.users.member!.cookie);
    const forMember = await json(member.get(`/agent-proposals/${proposalId}`));
    expect(forMember.summary).toBe('Edit a project: a record you cannot open');
    expect(forMember.arguments).toBeNull();
    expect(forMember.target).toEqual({ label: null, context: null, link: null });
    const inbox = JSON.stringify(await json(member.get('/inbox')));
    const list = JSON.stringify(await json(member.get(`/agent-proposals?taskId=${ws.taskId}`)));
    for (const text of [JSON.stringify(forMember), inbox, list]) {
      expect(text).not.toContain('Secret Merger');
      expect(text).not.toContain(privateProjectId);
    }
    // The owner can open it, and reads the name.
    const forOwner = await json(reqAs(ws.users.owner!.cookie).get(`/agent-proposals/${proposalId}`));
    expect(forOwner.summary).toBe('Edit a project: Secret Merger Plans');
    expect(forOwner.arguments).toEqual({ project: 'PRIV', summary: 'Secret Merger Plans go public' });
  });

  it('an invoice reads by number and client for finance readers only', async () => {
    const { res } = await agentCalls('send_invoice', { invoiceId });
    const { proposalId } = JSON.parse(textOf(res));
    const forOwner = await json(reqAs(ws.users.owner!.cookie).get(`/agent-proposals/${proposalId}`));
    expect(forOwner.summary).toBe('Email an invoice to the client: INV-0042 – Acme Confidential');
    expect(forOwner.target.link).toBe(`/finance/invoices/${invoiceId}`);
    const forMember = JSON.stringify(await json(reqAs(ws.users.member!.cookie).get(`/agent-proposals/${proposalId}`)));
    expect(forMember).not.toContain('Acme');
    expect(forMember).not.toContain('INV-0042');
  });

  it('marking an invoice as sent waits too: it cannot go back to draft', async () => {
    const { res } = await agentCalls('mark_invoice_sent', { invoiceId });
    const { proposalId } = JSON.parse(textOf(res));
    const [inv] = await getDb().db.select({ status: schema.invoices.status }).from(schema.invoices).where(eq(schema.invoices.id, invoiceId));
    expect(inv!.status).toBe('draft');
    expect((await json(reqAs(ws.users.owner!.cookie).get(`/agent-proposals/${proposalId}`))).summary).toBe('Mark an invoice as sent: INV-0042 – Acme Confidential');
  });

  it('deleting an expense waits, and reads by what it was for finance readers only', async () => {
    const owner = reqAs(ws.users.owner!.cookie);
    const { id } = await json(owner.post('/expenses', { amount: 49.9, currency: 'USD', date: '2026-05-02', description: 'Brand font' }));
    const { proposalId } = JSON.parse(textOf((await agentCalls('delete_expense', { expenseId: id })).res));
    expect((await json(owner.get(`/agent-proposals/${proposalId}`))).summary).toBe('Delete an expense: Brand font – 49.90 USD, 2026-05-02');
    expect(JSON.stringify(await json(reqAs(ws.users.member!.cookie).get(`/agent-proposals/${proposalId}`)))).not.toContain('Brand font');
    expect((await json(owner.get('/expenses'))).data.map((e: any) => e.id)).toContain(id);
  });

  it('pricing hours waits too, and names its project only to someone who can open it', async () => {
    const { res } = await agentCalls('apply_rate_to_unbilled_time', { project: 'PRIV' });
    const { proposalId } = JSON.parse(textOf(res));
    const read = async (who: string) => json(reqAs(ws.users[who]!.cookie).get(`/agent-proposals/${proposalId}`));
    expect((await read('member')).summary).toBe('Price unbilled hours that have no rate: a record you cannot open');
    expect((await read('owner')).target).toMatchObject({ link: `/projects/${privateProjectId}?section=settings` });
  });

  it('removing a payment or a credit note names the invoice, the amount and the day', async () => {
    const { db } = getDb();
    const [payment] = await db.insert(schema.payments).values({ invoiceId, amount: '100.00', method: 'bank', date: '2026-10-05' }).returning();
    const [credit] = await db.insert(schema.creditNotes).values({ invoiceId, amount: '25.00', reason: 'Discount', date: '2026-10-06' }).returning();
    const owner = reqAs(ws.users.owner!.cookie);
    const summaryOf = async (tool: string, args: Record<string, unknown>) => {
      const { proposalId } = JSON.parse(textOf((await agentCalls(tool, args)).res));
      return { owner: (await json(owner.get(`/agent-proposals/${proposalId}`))).summary, member: JSON.stringify(await json(reqAs(ws.users.member!.cookie).get(`/agent-proposals/${proposalId}`))) };
    };
    const removal = await summaryOf('delete_payment', { paymentId: payment!.id });
    expect(removal.owner).toContain('INV-0042, 100.00');
    expect(removal.owner).toContain('2026-10-05');
    expect(removal.member).not.toContain('INV-0042');
    expect((await summaryOf('delete_credit_note', { creditNoteId: credit!.id })).owner).toContain('INV-0042, 25.00');
    // Waiting for approval changes nothing yet.
    expect(await db.select().from(schema.payments).where(eq(schema.payments.id, payment!.id))).toHaveLength(1);
  });

  it('sending a quote names the address it goes to, the one given or the billing email', async () => {
    const { db } = getDb();
    const [inv] = await db.select({ companyId: schema.invoices.companyId }).from(schema.invoices).where(eq(schema.invoices.id, invoiceId));
    await db.update(schema.companies).set({ billingEmail: 'billing@acme.test' }).where(eq(schema.companies.id, inv!.companyId));
    const quoteId = ulid();
    await db.insert(schema.quotes).values({ id: quoteId, companyId: inv!.companyId, number: 'QUO-0007', issueDate: '2026-12-01', publicToken: ulid() });
    const summary = async (args: Record<string, unknown>) => {
      const { proposalId } = JSON.parse(textOf((await agentCalls('send_quote', { quoteId, ...args })).res));
      return (await json(reqAs(ws.users.owner!.cookie).get(`/agent-proposals/${proposalId}`))).summary;
    };
    expect(await summary({})).toBe('Email a quote to the client: QUO-0007 – billing@acme.test – Acme Confidential');
    expect(await summary({ to: 'someone@else.test' })).toBe('Email a quote to the client: QUO-0007 – someone@else.test – Acme Confidential');
  });

  it('a recurring invoice that emails the client by itself waits, one that leaves drafts does not, and the card names the client', async () => {
    const owner = reqAs(ws.users.owner!.cookie);
    const { db } = getDb();
    const [inv] = await db.select({ companyId: schema.invoices.companyId }).from(schema.invoices).where(eq(schema.invoices.id, invoiceId));
    await db.update(schema.companies).set({ billingEmail: null }).where(eq(schema.companies.id, inv!.companyId));
    const rule = { companyId: inv!.companyId, items: [{ description: 'Retainer', unitPrice: 100 }], frequency: 'monthly', nextIssueDate: '2099-01-01', currency: 'EUR' };
    const { res } = await agentCalls('create_recurring_invoice', { ...rule, autoSend: true });
    expect(await db.select().from(schema.recurringInvoices)).toHaveLength(0);
    expect((await json(owner.get(`/agent-proposals/${JSON.parse(textOf(res)).proposalId}`))).summary)
      .toBe('Create a recurring invoice: Acme Confidential – 100.00 EUR, monthly, next 2099-01-01, to be emailed, but the client has no billing email');

    const { id } = await json(owner.post('/recurring-invoices', { ...rule, items: undefined, itemsTemplate: rule.items }));
    // Approved after someone changed the rule: refused, since that is not what the person read.
    // The tool reads the rule to tell whether the call waits, so the agent needs finance.read.
    const [agent] = await db.select({ roleId: schema.users.roleId }).from(schema.users).where(eq(schema.users.id, agentId));
    await db.insert(schema.rolePermissions).values({ roleId: agent!.roleId!, permission: 'finance.read' });
    const sending = JSON.parse(textOf((await agentCalls('update_recurring_invoice', { recurringInvoiceId: id, autoSend: true })).res));
    await owner.patch(`/recurring-invoices/${id}`, { itemsTemplate: [{ description: 'Retainer', unitPrice: 900 }] });
    await owner.post(`/agent-proposals/${sending.proposalId}/approve`);
    expect((await json(owner.get(`/agent-proposals/${sending.proposalId}`))).status).toBe('failed');
    expect((await db.select().from(schema.recurringInvoices))[0]!.autoSend).toBe(false);
    await owner.patch(`/recurring-invoices/${id}`, { itemsTemplate: rule.items });

    // The card reads out what the rule becomes, next to what it is.
    const cardOf = async (change: Record<string, unknown>) => {
      const { proposalId } = JSON.parse(textOf((await agentCalls('update_recurring_invoice', { recurringInvoiceId: id, ...change })).res));
      return (await json(owner.get(`/agent-proposals/${proposalId}`))).target.context;
    };
    await db.update(schema.companies).set({ billingEmail: 'ap@acme.test' }).where(eq(schema.companies.id, inv!.companyId!));
    const [vat] = await db.insert(schema.taxRates).values({ id: 'card-vat', name: 'Card VAT', ratePercent: '20' }).returning();
    expect(await cardOf({ autoSend: true, items: [{ description: 'Retainer', unitPrice: 900 }], taxRate: 'card vat', currency: 'USD', frequency: 'weekly', nextIssueDate: '2099-02-01' }))
      .toBe('100.00 EUR → 1080.00 USD, monthly → weekly, next 2099-01-01 → next 2099-02-01, left as a draft → emailed to ap@acme.test');
    await owner.patch(`/recurring-invoices/${id}`, { status: 'paused', autoSend: true });
    expect(await cardOf({ status: 'active' })).toBe('100.00 EUR, monthly, paused → next 2099-01-01, emailed to ap@acme.test');
    await owner.patch(`/recurring-invoices/${id}`, { status: 'active', autoSend: false });
    await db.delete(schema.taxRates).where(eq(schema.taxRates.id, vat!.id));
    await db.update(schema.companies).set({ billingEmail: null }).where(eq(schema.companies.id, inv!.companyId!));
    await db.delete(schema.rolePermissions).where(and(eq(schema.rolePermissions.roleId, agent!.roleId!), eq(schema.rolePermissions.permission, 'finance.read')));

    const deleting = JSON.parse(textOf((await agentCalls('delete_recurring_invoice', { recurringInvoiceId: id })).res));
    expect((await json(owner.get(`/agent-proposals/${deleting.proposalId}`))).summary).toBe('Delete a recurring invoice: Acme Confidential – 100.00 EUR, monthly, next 2099-01-01, left as a draft');
    expect((await owner.post(`/agent-proposals/${deleting.proposalId}/approve`)).status).toBe(200);
    expect(await db.select().from(schema.recurringInvoices)).toHaveLength(0);
  });

  it('a reminder rule waits before it emails clients, and reads as its day only to who keeps the rules', async () => {
    const owner = reqAs(ws.users.owner!.cookie);
    const { proposalId } = JSON.parse(textOf((await agentCalls('set_reminder_rule', { days: 7 })).res));
    expect((await json(owner.get('/reminder-rules'))).data).toEqual([]);
    expect((await json(owner.get(`/agent-proposals/${proposalId}`))).summary).toBe('Add or change a payment reminder rule: 7 days after the due date');
    expect((await json(reqAs(ws.users.member!.cookie).get(`/agent-proposals/${proposalId}`))).target.label).toBeNull();

    // Approving turns on the rule on the card, not one moved to another day since.
    const { db } = getDb();
    const { id } = await json(owner.post('/reminder-rules', { offsetDays: 3, active: false }));
    const [agent] = await db.select({ roleId: schema.users.roleId }).from(schema.users).where(eq(schema.users.id, agentId));
    await db.insert(schema.rolePermissions).values({ roleId: agent!.roleId!, permission: 'finance.settings' });
    const turnOn = async () => JSON.parse(textOf((await agentCalls('set_reminder_rule', { ruleId: id, active: true })).res)).proposalId as string;
    const approve = async (p: string) => { await owner.post(`/agent-proposals/${p}/approve`); return (await json(owner.get(`/agent-proposals/${p}`))).status; };
    const stale = await turnOn();
    expect((await json(owner.get(`/agent-proposals/${stale}`))).summary).toBe('Add or change a payment reminder rule: 3 days after the due date – off → on');
    await owner.patch(`/reminder-rules/${id}`, { offsetDays: -30 });
    expect(await approve(stale)).toBe('failed');
    expect((await json(owner.get('/reminder-rules'))).data).toMatchObject([{ offsetDays: -30, active: false }]);
    expect(await approve(await turnOn())).toBe('approved');
    expect((await json(owner.get('/reminder-rules'))).data).toMatchObject([{ offsetDays: -30, active: true }]);
    await db.delete(schema.rolePermissions).where(and(eq(schema.rolePermissions.roleId, agent!.roleId!), eq(schema.rolePermissions.permission, 'finance.settings')));
    await db.delete(schema.reminderRules);
  });

  it('a proposal on a task the reader cannot open does not exist for them', async () => {
    const { res } = await agentCalls('update_task', { taskId: 'AGT-1', title: 'Hidden' });
    const { proposalId } = JSON.parse(textOf(res));
    const guest = reqAs(ws.users.guest!.cookie);
    expect((await guest.get(`/agent-proposals/${proposalId}`)).status).toBe(404);
    expect((await guest.get(`/agent-proposals?taskId=${ws.taskId}`)).status).toBe(404);
  });
});

describe('brands (content plan KD8, revised 2026-12-01)', () => {
  it('update_brand runs at once from a run that asks before irreversible actions, and the change is the agent\'s', async () => {
    const owner = reqAs(ws.users.owner!.cookie);
    const brand = await json(owner.post('/content/brands', { projectId: ws.projectId, name: 'Direct Edit Brand', bannedWords: ['revolutionary'] }));
    const { res } = await agentCalls('update_brand', { brand: 'direct edit brand', bannedWords: { add: ['AgentPass'] } });
    const body = JSON.parse(textOf(res));
    expect(body, textOf(res)).toMatchObject({ action: 'updated', id: brand.id });
    expect(body.proposed).toBeUndefined();
    expect((await json(owner.get(`/content/brands/${brand.id}`))).card.bannedWords).toEqual(['revolutionary', 'AgentPass']);
    const trail = (await json(owner.get(`/content/brands/${brand.id}/activity`))).data as any[];
    expect(trail[0]).toMatchObject({ action: 'updated', actorId: agentId, actorType: 'agent' });
  });

  it('create_brand and set_rubrics run at once too', async () => {
    const owner = reqAs(ws.users.owner!.cookie);
    const { res } = await agentCalls('create_brand', {
      project: 'AGT', name: 'Agent Made Brand', accounts: [{ network: 'x', handle: '@agentmade' }], rubrics: [{ name: 'Cases', targetShare: 100 }],
    });
    const made = JSON.parse(textOf(res));
    expect(made, textOf(res)).toMatchObject({ action: 'created', name: 'Agent Made Brand', accounts: [{ handle: '@agentmade' }], rubrics: [{ name: 'Cases', targetShare: 100 }] });
    const { res: set } = await agentCalls('set_rubrics', { brand: made.id, rubrics: [{ name: 'Cases', targetShare: 60 }, { name: 'Analytics', targetShare: 40 }] });
    expect(JSON.parse(textOf(set)), textOf(set)).toMatchObject({ rubricTargetSum: 100 });
    expect((await json(owner.get(`/content/brands/${made.id}`))).rubrics.map((r: any) => r.name)).toEqual(['Cases', 'Analytics']);
  });

  it('delete_brand waits for a person, reads as the brand, and deletes as the approver once approved', async () => {
    const owner = reqAs(ws.users.owner!.cookie);
    const brand = await json(owner.post('/content/brands', { projectId: ws.projectId, name: 'Doomed Brand' }));
    const { res } = await agentCalls('delete_brand', { brand: 'doomed brand' }, ws.users.owner!.userId);
    const body = JSON.parse(textOf(res));
    expect(body, textOf(res)).toMatchObject({ proposed: true });
    expect((await owner.get(`/content/brands/${brand.id}`)).status).toBe(200);
    const card = await json(owner.get(`/agent-proposals/${body.proposalId}`));
    expect(card.summary).toBe('Delete a content brand: Doomed Brand – Project AGT');
    expect(card.target.link).toBe(`/content/brands/${brand.id}`);
    const approved = await json(owner.post(`/agent-proposals/${body.proposalId}/approve`));
    expect(approved.status, approved.error).toBe('approved');
    expect((await owner.get(`/content/brands/${brand.id}`)).status).toBe(404);
  });

  it('delete_brand names the brand the agent found by its id: approved, it deletes that one, never another the approver sees by the name', async () => {
    const owner = reqAs(ws.users.owner!.cookie);
    const type = await json(owner.post('/project-types', { name: 'Twin type', revenueSource: 'none' }));
    // The agent's brand sits in a project the approver cannot open; another
    // project the approver sees has a brand of the same name.
    const agentsOwn = await json(owner.post('/projects', { name: 'Agent Only', key: 'AGO', projectTypeId: type.id, visibility: 'private' }));
    const open = await json(owner.post('/projects', { name: 'Open Twin', key: 'OTW', projectTypeId: type.id, visibility: 'workspace' }));
    await owner.post(`/projects/${agentsOwn.id}/members`, { userId: agentId, role: 'member', canWriteTasks: true });
    const meant = await json(owner.post('/content/brands', { projectId: agentsOwn.id, name: 'Twin' }));
    const other = await json(owner.post('/content/brands', { projectId: open.id, name: 'Twin' }));

    const { res } = await agentCalls('delete_brand', { brand: 'twin' });
    const body = JSON.parse(textOf(res));
    expect(body.proposed, textOf(res)).toBe(true);
    const [row] = await getDb().db.select().from(schema.agentProposals).where(eq(schema.agentProposals.id, body.proposalId));
    expect(row!.arguments).toEqual({ brand: meant.id });
    expect(row!.targetId).toBe(meant.id);

    // The approver cannot open the agent's brand: the card names no brand, and approving deletes none.
    const member = reqAs(ws.users.member!.cookie);
    const card = await json(member.get(`/agent-proposals/${body.proposalId}`));
    expect(card.summary).toBe('Delete a content brand: a record you cannot open');
    const decided = await json(member.post(`/agent-proposals/${body.proposalId}/approve`));
    expect(decided.status).not.toBe('approved');
    expect((await owner.get(`/content/brands/${other.id}`)).status).toBe(200);
    expect((await owner.get(`/content/brands/${meant.id}`)).status).toBe(200);
  });

  it('an agent token with no confirm policy edits a brand directly', async () => {
    const owner = reqAs(ws.users.owner!.cookie);
    const brand = await json(owner.post('/content/brands', { projectId: ws.projectId, name: 'Token Brand' }));
    const { db } = getDb();
    const minted = generateToken();
    await db.insert(schema.apiTokens).values({ id: ulid(), userId: agentId, name: 'direct', hash: sha256(minted), prefix: minted.slice(0, 8), scopes: ['projects.read', 'projects.write'] });
    const res = await app.request(`/api/v1/content/brands/${brand.id}`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${minted}`, 'content-type': 'application/json' },
      body: JSON.stringify({ bannedWords: ['AgentPass'], version: brand.version }),
    });
    expect(res.status).toBe(200);
    expect((await json(owner.get(`/content/brands/${brand.id}`))).card.bannedWords).toEqual(['AgentPass']);
  });
});

describe('update_content and upsert_content (content plan U4)', () => {
  let brandId = '';
  let accountId = '';

  beforeAll(async () => {
    const owner = reqAs(ws.users.owner!.cookie);
    brandId = (await json(owner.post('/content/brands', { projectId: ws.projectId, name: 'Proposal Content', bannedSymbols: ['—'] }))).id;
    accountId = (await json(owner.post(`/content/brands/${brandId}/accounts`, { networkId: 'cnet_x', handle: '@proposal_content' }))).id;
  });

  const call = async (name: string, args: Record<string, unknown>) => {
    const { res } = await agentCalls(name, args);
    expect(res.isError, textOf(res)).toBeFalsy();
    return JSON.parse(textOf(res));
  };

  it('runs the agent\'s fix of its own draft, and waits to rewrite text a person wrote', async () => {
    const owner = reqAs(ws.users.owner!.cookie);
    const created = await call('create_content', { account: '@proposal_content', topic: 'Proposal topic', parts: ['First — draft'] });
    expect(created.warnings).toEqual([expect.stringContaining('—')]);
    const fixed = await call('update_content', { id: created.id, version: created.version, parts: ['First, draft'] });
    expect(fixed).not.toHaveProperty('proposed');
    expect(fixed.warnings).toEqual([]);

    // Roman rewrites it; the agent's next rewrite waits for a person.
    const edited = await json(owner.patch(`/content/items/${created.id}`, { version: fixed.version, parts: [{ body: 'Roman\'s version' }] }));
    const proposal = await call('update_content', { id: created.id, version: edited.version, parts: ['The agent\'s version'] });
    expect(proposal).toMatchObject({ proposed: true, waitingOn: 'Member' });
    expect((await json(owner.get(`/content/items/${created.id}`))).parts).toEqual([{ body: 'Roman\'s version' }]);
    const row = await proposalRow(proposal.proposalId);
    expect(row.targetId).toBe(created.id);

    const member = reqAs(ws.users.member!.cookie);
    const card = await json(member.get(`/agent-proposals/${proposal.proposalId}`));
    expect(card.summary).toBe('Change a publication: Proposal topic – Proposal Content');
    expect(card.target.link).toBe(`/content?item=${created.id}`);
    const approved = await json(member.post(`/agent-proposals/${proposal.proposalId}/approve`));
    expect(approved.status, approved.error).toBe('approved');
    const after = await json(owner.get(`/content/items/${created.id}`));
    expect(after.parts).toEqual([{ body: 'The agent\'s version' }]);
    expect(after.textBy).toMatchObject({ id: ws.users.member!.userId });

    // Now the member's text: the agent's next rewrite waits again. The
    // publication goes to review, where a guest of the project sees it, but
    // not the proposed text, which nobody has submitted.
    const again = await call('update_content', { id: created.id, version: after.version, parts: ['Another rewrite'] });
    expect(again).toMatchObject({ proposed: true });
    const rubricId = (await json(owner.post(`/content/brands/${brandId}/rubrics`, { name: 'Guest check' }))).id;
    const ready = await json(owner.patch(`/content/items/${created.id}`, { version: after.version, rubricId, publishAt: '2026-12-01T09:00:00.000Z' }));
    expect((await owner.post(`/content/items/${created.id}/submit`, { version: ready.version })).status).toBe(200);
    await owner.post(`/projects/${ws.projectId}/members`, { userId: ws.users.guest!.userId, role: 'member', canWriteTasks: true });
    const guest = reqAs(ws.users.guest!.cookie);
    expect((await guest.get(`/content/items/${created.id}`)).status).toBe(200);
    const forGuest = await json(guest.get(`/agent-proposals/${again.proposalId}`));
    expect(forGuest.summary).toBe('Change a publication: a record you cannot open');
    expect(forGuest.arguments).toBeNull();
    expect(JSON.stringify(forGuest)).not.toContain('Another rewrite');
    // It changed since the agent read it: approved, the call refuses and writes nothing.
    const stale = await json(member.post(`/agent-proposals/${again.proposalId}/approve`));
    expect(stale.status).toBe('failed');
    expect(stale.error).toMatch(/changed after you read it/);
    expect((await json(owner.get(`/content/items/${created.id}`))).parts).toEqual([{ body: 'The agent\'s version' }]);
  });

  it('re-runs its own plan at once, refuses a person\'s edit, and waits to force over it, pinned to the publication its key found', async () => {
    const owner = reqAs(ws.users.owner!.cookie);
    const args = { brand: 'Proposal Content', key: 'plan-dec-01', account: '@proposal_content', topic: 'Keyed', parts: ['v1'] };
    const created = await call('upsert_content', args);
    expect(created).toMatchObject({ action: 'created' });
    expect(await call('upsert_content', args)).toMatchObject({ action: 'unchanged', id: created.id });
    expect(await call('upsert_content', { ...args, parts: ['v2'] })).toMatchObject({ action: 'updated', id: created.id });

    const current = await json(owner.get(`/content/items/${created.id}`));
    await json(owner.patch(`/content/items/${created.id}`, { version: current.version, topic: 'Roman renamed it' }));
    const { res: refused } = await agentCalls('upsert_content', { ...args, parts: ['v3'] });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toMatch(/changed in ordi since it was last written by upsert/);

    const proposal = await call('upsert_content', { ...args, parts: ['v3'], force: true });
    expect(proposal).toMatchObject({ proposed: true });
    expect((await proposalRow(proposal.proposalId)).targetId).toBe(created.id);
    expect((await json(owner.get(`/content/items/${created.id}`))).parts).toEqual([{ body: 'v2' }]);

    const member = reqAs(ws.users.member!.cookie);
    const approved = await json(member.post(`/agent-proposals/${proposal.proposalId}/approve`));
    expect(approved.status, approved.error).toBe('approved');
    const after = await json(owner.get(`/content/items/${created.id}`));
    expect(after).toMatchObject({ parts: [{ body: 'v3' }], topic: 'Keyed' });
    const { db } = getDb();
    const twins = await db.select().from(schema.contentItems).where(and(eq(schema.contentItems.brandId, brandId), eq(schema.contentItems.externalKey, 'plan-dec-01')));
    expect(twins).toHaveLength(1);
    void accountId;
  });

  it('a forced upsert approved after a person edited again fails and writes nothing', async () => {
    const owner = reqAs(ws.users.owner!.cookie);
    const args = { brand: 'Proposal Content', key: 'plan-dec-02', account: '@proposal_content', topic: 'Keyed twice', parts: ['v1'] };
    const created = await call('upsert_content', args);
    const first = await json(owner.get(`/content/items/${created.id}`));
    const edited = await json(owner.patch(`/content/items/${created.id}`, { version: first.version, parts: [{ body: 'Roman\'s first edit' }] }));
    const proposal = await call('upsert_content', { ...args, parts: ['regenerated'], force: true });
    expect(proposal).toMatchObject({ proposed: true });
    expect((await proposalRow(proposal.proposalId)).arguments).toMatchObject({ force: true, version: edited.version });

    // Roman edits again while the proposal waits.
    await json(owner.patch(`/content/items/${created.id}`, { version: edited.version, parts: [{ body: 'Roman\'s second edit' }] }));
    const member = reqAs(ws.users.member!.cookie);
    const stale = await json(member.post(`/agent-proposals/${proposal.proposalId}/approve`));
    expect(stale.status).toBe('failed');
    expect(stale.error).toMatch(/changed after you read it/);
    expect((await json(owner.get(`/content/items/${created.id}`))).parts).toEqual([{ body: 'Roman\'s second edit' }]);
  });

  it('waits when the agent would only move an approved publication back to draft', async () => {
    const owner = reqAs(ws.users.owner!.cookie);
    const rubricId = (await json(owner.post(`/content/brands/${brandId}/rubrics`, { name: 'Status check' }))).id;
    const made = await json(owner.post('/content/items', {
      accountId, rubricId, publishAt: '2026-12-02T09:00:00.000Z', parts: [{ body: 'Approved text' }],
    }));
    const submitted = await json(owner.post(`/content/items/${made.id}/submit`, { version: made.version }));
    const approved = await json(owner.post(`/content/items/${made.id}/approve`, { version: submitted.version }));
    expect(approved.status).toBe('approved');
    const proposal = await call('update_content', { id: made.id, version: approved.version, status: 'draft' });
    expect(proposal).toMatchObject({ proposed: true });
    expect(await json(owner.get(`/content/items/${made.id}`))).toMatchObject({ status: 'approved', version: approved.version });
  });

  it('a personal assistant under its owner\'s id asks before rewriting the owner\'s own text, and fixes its own at once', async () => {
    const member = reqAs(ws.users.member!.cookie);
    const { db } = getDb();
    // A conversation run of the member's assistant: its token is the member's (runs.ts, startRun).
    const runId = ulid();
    const tokenId = ulid();
    const raw = `ordi_${generateToken(24)}`;
    const role = await db.select({ permission: schema.rolePermissions.permission }).from(schema.rolePermissions)
      .innerJoin(schema.users, eq(schema.users.roleId, schema.rolePermissions.roleId)).where(eq(schema.users.id, ws.users.member!.userId));
    await db.insert(schema.agentRuns).values({
      id: runId, agentUserId: ws.users.member!.userId, subject: 'conversation', conversationId: ulid(), trigger: 'manual',
      status: 'running', runtime: 'claude_code', requestedBy: ws.users.member!.userId, tokenId,
    });
    await db.insert(schema.apiTokens).values({
      id: tokenId, userId: ws.users.member!.userId, name: 'ordi assistant', hash: sha256(raw), prefix: raw.slice(0, 12),
      scopes: role.map((r) => r.permission), purpose: 'assistant', confirmPolicy: 'irreversible', runId,
    });
    const assistant = await mcpWith(raw);
    try {
      const said = async (name: string, args: Record<string, unknown>) => {
        const res = await assistant.callTool({ name, arguments: args });
        expect(res.isError, textOf(res)).toBeFalsy();
        return JSON.parse(textOf(res));
      };
      // The member wrote this by hand in the app.
      const byHand = await json(member.post('/content/items', { accountId, topic: 'By hand', parts: [{ body: 'Written by the member' }] }));
      const rewrite = await said('update_content', { id: byHand.id, version: byHand.version, parts: ['Rewritten by the assistant'] });
      expect(rewrite).toMatchObject({ proposed: true });
      expect((await json(member.get(`/content/items/${byHand.id}`))).parts).toEqual([{ body: 'Written by the member' }]);

      // Its own draft, written in the run, it fixes at once.
      const drafted = await said('create_content', { account: '@proposal_content', topic: 'By the assistant', parts: ['Draft — one'] });
      const fixed = await said('update_content', { id: drafted.id, version: drafted.version, parts: ['Draft, one'] });
      expect(fixed).not.toHaveProperty('proposed');
      expect(fixed.warnings).toEqual([]);
    } finally {
      await assistant.close();
    }
  });
});

describe('policy none', () => {
  it('an agent with "Ask before irreversible actions" off runs its destructive calls as before', async () => {
    const owner = reqAs(ws.users.owner!.cookie);
    const agent = await json(owner.get(`/agents/${agentId}`));
    const off = await json(owner.patch(`/agents/${agentId}`, { confirmIrreversible: false, version: agent.version }));
    expect(off.confirmIrreversible).toBe(false);
    try {
      const run = await startedRun(ws.users.member!.userId);
      const [token] = await getDb().db.select().from(schema.apiTokens).where(eq(schema.apiTokens.hash, sha256(run.token)));
      expect(token).toMatchObject({ purpose: 'run', confirmPolicy: 'none' });
      const client = await mcpWith(run.token);
      const res = await client.callTool({ name: 'update_task', arguments: { taskId: 'AGT-1', title: 'Ran without asking' } });
      await client.close();
      await run.finish();
      expect(res.isError).toBeFalsy();
      expect(JSON.parse(textOf(res)).proposed).toBeUndefined();
      expect(await taskTitle()).toBe('Ran without asking');
    } finally {
      const now = await json(owner.get(`/agents/${agentId}`));
      await owner.patch(`/agents/${agentId}`, { confirmIrreversible: true, version: now.version });
    }
  });

  it('a person\'s own token runs a destructive call directly, and stores no proposal', async () => {
    const { db } = getDb();
    const raw = `ordi_${generateToken(24)}`;
    const role = await db.select({ permission: schema.rolePermissions.permission }).from(schema.rolePermissions)
      .innerJoin(schema.users, eq(schema.users.roleId, schema.rolePermissions.roleId)).where(eq(schema.users.id, ws.users.owner!.userId));
    await db.insert(schema.apiTokens).values({ id: ulid(), userId: ws.users.owner!.userId, name: 'Claude Code', hash: sha256(raw), prefix: raw.slice(0, 12), scopes: role.map((r) => r.permission) });
    const countBefore = (await db.select().from(schema.agentProposals)).length;
    const client = await mcpWith(raw);
    const res = await client.callTool({ name: 'update_task', arguments: { taskId: 'AGT-1', title: 'Edited by a person' } });
    await client.close();
    expect(res.isError).toBeFalsy();
    expect(await taskTitle()).toBe('Edited by a person');
    expect((await db.select().from(schema.agentProposals)).length).toBe(countBefore);
  });

  it('a new agent asks by default; the setting can be created off', async () => {
    const created = await createAgent(ws.users, { name: 'Codex helper' });
    expect((await json(reqAs(ws.users.owner!.cookie).get(`/agents/${created.id}`))).confirmIrreversible).toBe(true);
    const off = await createAgent(ws.users, { name: 'Trusted helper', confirmIrreversible: false });
    expect((await json(reqAs(ws.users.owner!.cookie).get(`/agents/${off.id}`))).confirmIrreversible).toBe(false);
  });
});
