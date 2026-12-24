/** What the messenger suites share: a stand-in Telegram, a fake model over the real MCP endpoint, and the worker's steps one at a time. */
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve, type ServerType } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { getDb, schema, eq, inArray } from '@ordi/db';
import { ulid } from 'ulid';
import type { MessengerProvider } from '@ordi/shared';
import { app, json, reqAs, resetDb, seedRolesAndUsers } from './helpers';
import { addCredential, setupWorkspace, type Workspace } from './agents-helpers';
import { BOT_TOKEN, TelegramStandIn, type TelegramAccount } from './telegram-stand-in';
import { setRuntimeAdapter, type RuntimeAdapter, type RuntimeOutcome, type RuntimeRunInput } from '../domains/agents/runtime';
import { setGitRunner } from '../domains/agents/workspace';
import { executeRun } from '../workers/agent-runs';
import { localRunBackend, toClaimedRun } from '../domains/agents/run-service';
import { SUPPORTED_RUN_SUBJECTS } from '../domains/agents/run-backend';
import { claimRuns } from '../domains/agents/runs';
import { fetchOnce, takeLease, workOnce } from '../domains/messengers/worker';
import { timing } from '../domains/messengers/inbox';
import { approvalsSettled } from '../domains/messengers/approvals';
import { voicesHeard } from '../domains/messengers/voices';
import { env } from '../env';

export const telegram = new TelegramStandIn();
export const ANN: TelegramAccount = { id: 4001, name: 'Ann', username: 'ann_works', language: 'en' };
export const STRANGER: TelegramAccount = { id: 4999, name: 'Somebody', language: 'uk' };

export let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;
export let ws: Workspace;
let http: ServerType;
let workDir = '';
const saved = { port: env.port, workDir: env.agentWorkDir, telegram: env.telegramApiUrl, joinMs: timing.joinMs, apiUrl: env.apiUrl };
let restore: (() => void) | null = null;

export const as = (key: string) => reqAs(users[key]!.cookie);
export const idOf = (key: string) => users[key]!.userId;

export async function startSuite(key: string): Promise<void> {
  await resetDb();
  workDir = await mkdtemp(join(tmpdir(), 'ordi-messengers-'));
  env.agentWorkDir = workDir;
  timing.joinMs = 0;
  await telegram.start();
  env.telegramApiUrl = telegram.url;
  users = await seedRolesAndUsers();
  ws = await setupWorkspace(users, key);
  await addCredential(users, { label: 'Primary', secret: 'sk-ant-messengers-primary-key', slot: 'primary' });
  setGitRunner(async () => ({ stdout: '', stderr: '' }));
  http = serve({ fetch: app.fetch, port: 0 });
  await new Promise<void>((resolve) => (http.listening ? resolve() : http.once('listening', () => resolve())));
  env.port = (http.address() as AddressInfo).port;
  const res = await as('owner').patch('/assistant/settings', { enabled: true });
  if (res.status !== 200) throw new Error(await res.text());
}

export async function stopSuite(): Promise<void> {
  restore?.();
  Object.assign(env, { port: saved.port, agentWorkDir: saved.workDir, telegramApiUrl: saved.telegram, apiUrl: saved.apiUrl });
  timing.joinMs = saved.joinMs;
  await new Promise<void>((resolve) => http.close(() => resolve()));
  await telegram.stop();
  await rm(workDir, { recursive: true, force: true });
}

/** No bot, no links, no conversations: each scenario starts from here. */
export async function clean(): Promise<void> {
  const { db } = getDb();
  restore?.();
  restore = null;
  telegram.reset();
  await db.update(schema.agentRuns).set({ status: 'cancelled' }).where(inArray(schema.agentRuns.status, ['queued', 'waiting_quota', 'claimed', 'running']));
  for (const table of [schema.messengerMessages, schema.messengerUpdates, schema.messengerLinkCodes, schema.messengerLinks, schema.messengerConnections, schema.assistantMessages, schema.assistantConversations, schema.notifications, schema.suggestionDeliveries]) await db.delete(table);
  await db.update(schema.assistantSettings).set({ messengerAmounts: false });
  await db.update(schema.users).set({ isActive: true });
}

export async function connectBot(token = BOT_TOKEN, mode = 'polling'): Promise<void> {
  const res = await as('owner').put('/messengers/telegram', { token, mode });
  if (res.status !== 200) throw new Error(`${res.status} ${await res.text()}`);
}

/** The worker's round, once: fetch what is there, handle it, send what waits. */
export async function round(owner = 'worker-a'): Promise<void> {
  const row = await takeLease('telegram', owner);
  if (!row) throw new Error('no lease');
  await fetchOnce(row, owner, new AbortController().signal);
  await work();
}

/** Everything that waits, handled and sent, what a press started and what a voice message said included. */
export async function work(provider: MessengerProvider = 'telegram'): Promise<void> {
  // One voice message of a chat is listened to at a time.
  for (let i = 0; i < 6; i += 1) {
    await workOnce(provider);
    await approvalsSettled();
    await voicesHeard();
    if (!(await inbox()).some((u) => !u.handledAt && (u.body as { kind?: string } | null)?.kind === 'voice')) break;
  }
  await workOnce(provider);
}

/** The account presses the button that starts with these words, and what follows is done. */
export async function press(from: TelegramAccount, ...args: Parameters<TelegramStandIn['press']> extends [unknown, ...infer Rest] ? Rest : never): Promise<void> {
  telegram.press(from, ...args);
  await round();
}

/** The account says this to the bot, and the bot has handled it. */
export async function say(from: TelegramAccount, ...messages: Array<Record<string, any> | string>): Promise<void> {
  for (const m of messages) telegram.write(from, m);
  await round();
}

/** Links the account the way a person does: a code from the profile, given to the bot. */
export async function link(key: string, account: TelegramAccount): Promise<void> {
  const res = await as(key).post('/messengers/telegram/link-code');
  if (res.status !== 201) throw new Error(await res.text());
  await say(account, `/start ${(await json(res)).code}`);
  telegram.calls = [];
}

export type Play = (input: RuntimeRunInput, mcp: Client) => Promise<string>;

/** A runtime that plays the model with the run's own token, over the real MCP endpoint. */
export function playing(play: Play, opts: { sessionLost?: boolean } = {}): RuntimeRunInput[] {
  const seen: RuntimeRunInput[] = [];
  const usage = { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0, costUsd: 0.02, turns: 1, durationMs: 50 };
  const adapter: RuntimeAdapter = {
    runtime: 'claude_code',
    available: async () => ({ ok: true, version: 'test', error: null }),
    verify: async () => ({ ok: true, error: null, model: 'test' }),
    suggestBranchSlug: async () => null,
    suggestConversationTitle: async () => 'A title',
    run: async (input) => {
      seen.push(input);
      if (opts.sessionLost && input.resume) return { status: 'failed', failure: 'session_lost', sessionId: input.resume, message: '', error: 'No conversation found', usage, retryAt: null, report: null } satisfies RuntimeOutcome;
      const server = input.mcpServers.ordi as { url: string; headers: Record<string, string> };
      const mcp = new Client({ name: 'fake-model', version: '0' });
      await mcp.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: server.headers } }));
      try {
        return { status: 'succeeded', sessionId: `session-${ulid()}`, message: await play(input, mcp), error: null, usage, retryAt: null, report: null } satisfies RuntimeOutcome;
      } catch (e) {
        return { status: 'failed', failure: null, sessionId: null, message: '', error: (e as Error).message, usage, retryAt: null, report: null } satisfies RuntimeOutcome;
      } finally {
        await mcp.close();
      }
    },
  };
  restore?.();
  restore = setRuntimeAdapter(adapter);
  return seen;
}

/** The next due turn, run by the in-process worker. Null when there is none. */
export async function runTurn(): Promise<string | null> {
  const [claimed] = await claimRuns('messengers-test-worker', 1, SUPPORTED_RUN_SUBJECTS);
  if (!claimed) return null;
  await executeRun(localRunBackend, toClaimedRun(claimed));
  return claimed.id;
}

export const conversationsOf = (key: string) => getDb().db.select().from(schema.assistantConversations)
  .where(eq(schema.assistantConversations.ownerId, idOf(key))).orderBy(schema.assistantConversations.createdAt);
export const messagesIn = (id: string) => getDb().db.select().from(schema.assistantMessages)
  .where(eq(schema.assistantMessages.conversationId, id)).orderBy(schema.assistantMessages.createdAt);
export const outbox = () => getDb().db.select().from(schema.messengerMessages).orderBy(schema.messengerMessages.createdAt, schema.messengerMessages.part);
export const inbox = () => getDb().db.select().from(schema.messengerUpdates).orderBy(schema.messengerUpdates.updateId);
