/**
 * A person's own agent asks its owner before an irreversible action once the
 * owner switches "Ask before irreversible actions" on: a destructive MCP call
 * becomes a proposal that waits on the owner alone, and the agent's tokens
 * work only through ordi's MCP server, so the question cannot be gone around.
 * Off – the default – it behaves as before.
 *
 * The MCP route needs Node's req/res and calls the API back over localhost,
 * so the app listens on a real port for this file and env.port points at it.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { getDb, schema, eq } from '@ordi/db';
import { app, resetDb, seedRolesAndUsers, reqAs, json } from './helpers';
import { setupWorkspace, type Workspace } from './agents-helpers';
import { OUTCOME_UNKNOWN } from '../domains/agents/run-as-person';
import { env } from '../env';

let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;
let ws: Workspace;
let http: ServerType;
let origin = '';
let token = '';
const savedPort = env.port;

const owner = () => reqAs(users.owner!.cookie);

beforeAll(async () => {
  await resetDb();
  users = await seedRolesAndUsers();
  ws = await setupWorkspace(users, 'ASK');
  expect((await owner().post('/my-agent', { name: 'Jarvis' })).status).toBe(201);
  token = (await json(owner().post('/my-agent/tokens', { client: 'Claude Code', expiresInDays: 30 }))).token;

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

/** One MCP call as the agent, through the hosted endpoint. */
async function agentCalls(name: string, args: Record<string, unknown>) {
  const client = new Client({ name: 'claude-code', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${origin}/api/v1/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }));
  try {
    return await client.callTool({ name, arguments: args });
  } finally {
    await client.close();
  }
}

const textOf = (res: any): string => res.content[0].text;

const rest = (path: string) => app.request(`/api/v1${path}`, { headers: { authorization: `Bearer ${token}` } });

async function taskTitle(): Promise<string> {
  const [t] = await getDb().db.select({ title: schema.tasks.title }).from(schema.tasks).where(eq(schema.tasks.id, ws.taskId));
  return t!.title;
}

async function setConfirm(on: boolean) {
  const res = await owner().put('/my-agent/confirm', { confirmIrreversible: on });
  expect(res.status).toBe(200);
  return json(res);
}

describe('switched off, the default', () => {
  it('runs an irreversible call at once, and the token is a REST credential', async () => {
    expect((await json(owner().get('/my-agent'))).agent.confirmIrreversible).toBe(false);
    const res = await agentCalls('update_task', { taskId: ws.taskId, title: 'Renamed at once' });
    expect(res.isError).not.toBe(true);
    expect(await taskTitle()).toBe('Renamed at once');
    expect((await rest(`/tasks/${ws.taskId}`)).status).toBe(200);
  });
});

describe('switched on', () => {
  let proposalId = '';

  it('is switched by the owner only, never through a token', async () => {
    const put = await app.request('/api/v1/my-agent/confirm', {
      method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ confirmIrreversible: false }),
    });
    expect(put.status).toBe(403);
    expect(await setConfirm(true)).toMatchObject({ confirmIrreversible: true });
  });

  it('stores an irreversible call as a proposal for its owner, and runs nothing', async () => {
    const res = await agentCalls('update_task', { taskId: ws.taskId, title: 'Renamed after asking' });
    const body = JSON.parse(textOf(res));
    expect(body).toMatchObject({ proposed: true, waitingOn: 'Owner' });
    proposalId = body.proposalId;
    expect(await taskTitle()).toBe('Renamed at once');

    const inbox = await json(owner().get('/inbox'));
    expect(inbox.proposals.map((p: { id: string }) => p.id)).toContain(proposalId);
  });

  it('still runs what can be taken back', async () => {
    const res = await agentCalls('update_task', { taskId: ws.taskId, priority: 'high' });
    expect(textOf(res)).not.toContain('"proposed":true');
    const [t] = await getDb().db.select({ priority: schema.tasks.priority }).from(schema.tasks).where(eq(schema.tasks.id, ws.taskId));
    expect(t!.priority).toBe('high');
  });

  it('is its owner\'s alone: an agents.manage holder neither reads nor decides it', async () => {
    const admin = reqAs(users.admin!.cookie);
    expect((await admin.get(`/agent-proposals/${proposalId}`)).status).toBe(404);
    expect((await admin.post(`/agent-proposals/${proposalId}/approve`)).status).toBe(404);
    expect(await taskTitle()).toBe('Renamed at once');
  });

  it('runs once its owner approves', async () => {
    const approved = await json(owner().post(`/agent-proposals/${proposalId}/approve`));
    expect(approved).toMatchObject({ status: 'approved', decidedBy: { id: users.owner!.userId } });
    expect(await taskTitle()).toBe('Renamed after asking');
  });

  it('says the outcome is unknown when the change went through and its answer was lost', async () => {
    const asked = JSON.parse(textOf(await agentCalls('update_task', { taskId: ws.taskId, title: 'Renamed, answer lost' })));
    const real = env.port;
    // In front of the real API: a write reaches it, and the connection drops before the answer.
    const lossy = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const answer = await fetch(`http://127.0.0.1:${real}${req.url}`, {
        method: req.method, headers: { authorization: req.headers.authorization!, 'content-type': 'application/json' },
        ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
      });
      const text = await answer.text();
      if (req.method !== 'GET') return void req.socket.destroy();
      res.writeHead(answer.status, { 'content-type': 'application/json' });
      res.end(text);
    });
    await new Promise<void>((resolve) => { lossy.listen(0, resolve); });
    env.port = (lossy.address() as AddressInfo).port;
    try {
      const decided = await json(owner().post(`/agent-proposals/${asked.proposalId}/approve`));
      expect(decided).toMatchObject({ status: 'failed', error: OUTCOME_UNKNOWN });
    } finally {
      env.port = real;
      lossy.closeAllConnections();
      await new Promise<void>((resolve) => { lossy.close(() => resolve()); });
    }
    expect(await taskTitle()).toBe('Renamed, answer lost');
  });

  it('refuses the agent\'s token outside the MCP server, so the question cannot be gone around', async () => {
    const res = await rest(`/tasks/${ws.taskId}`);
    expect(res.status).toBe(403);
    expect((await json(res)).error.message).toContain('MCP');
  });

  it('switched off again, the token works as before', async () => {
    await setConfirm(false);
    expect((await rest(`/tasks/${ws.taskId}`)).status).toBe(200);
  });
});
