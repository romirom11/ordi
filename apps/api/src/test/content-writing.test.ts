/**
 * AI in the content editor (plan 2026-12-24-004, U2, R6-R8): a person asks
 * for a text, the turn runs as the assistant's with no tools at all, and the
 * answer is a suggestion that changes nothing. Who may ask, what it counts
 * toward, what the panel does not see, and the brief an agent gets instead.
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ulid } from 'ulid';
import { getDb, schema, eq, and, inArray } from '@ordi/db';
import { app, resetDb, seedRolesAndUsers, reqAs, json } from './helpers';
import { addCredential, addProjectMember } from './agents-helpers';
import { runtimeAdapter, setRuntimeAdapter, type RuntimeOutcome, type RuntimeRunInput } from '../domains/agents/runtime';
import { startTextTurn, textTurn } from '../domains/assistant/service';
import { executeRun } from '../workers/agent-runs';
import { agentActor, localRunBackend, toClaimedRun } from '../domains/agents/run-service';
import { SUPPORTED_RUN_SUBJECTS } from '../domains/agents/run-backend';
import { claimRuns } from '../domains/agents/runs';
import { env } from '../env';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;
let project: string;
let account: string;
let other: string;
let idea: string;
let otherIdea: string;
let restore: (() => void) | null = null;
let titlesAsked = 0;

const as = (key: string) => reqAs(users[key]!.cookie);

/** A runtime that answers with `text`; what it was given is returned. */
function answering(text: string, outcome: Partial<RuntimeOutcome> = {}): RuntimeRunInput[] {
  const seen: RuntimeRunInput[] = [];
  restore?.();
  restore = setRuntimeAdapter({
    runtime: 'claude_code',
    available: async () => ({ ok: true, version: 'test', error: null }),
    verify: async () => ({ ok: true, error: null, model: 'test' }),
    suggestBranchSlug: async () => null,
    suggestConversationTitle: async () => { titlesAsked += 1; return null; },
    run: async (input) => {
      seen.push(input);
      return {
        status: 'succeeded', sessionId: `s-${ulid()}`, message: text, error: null, retryAt: null, report: null,
        usage: { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, costUsd: 0.01, turns: 1, durationMs: 1 }, ...outcome,
      };
    },
  });
  return seen;
}

async function runNext(): Promise<void> {
  const [claimed] = await claimRuns('writing-test-worker', 1, SUPPORTED_RUN_SUBJECTS);
  if (!claimed) throw new Error('no turn to run');
  await executeRun(localRunBackend, toClaimedRun(claimed));
}

const ask = (who: string, body: Record<string, unknown> = {}) =>
  as(who).post('/content/suggestions', { action: 'tone', accountId: account, parts: [{ body: 'We listened to 40 calls.' }], ...body });

beforeAll(async () => {
  env.agentWorkDir = await mkdtemp(join(tmpdir(), 'ordi-writing-'));
  await resetDb();
  users = await seedRolesAndUsers();
  const type = await json(as('owner').post('/project-types', { name: 'Marketing', revenueSource: 'none' }));
  project = (await json(as('owner').post('/projects', { name: 'Acme', key: 'ACM', projectTypeId: type.id }))).id;
  await addProjectMember(users, project, users.member!.userId);
  const brand = await json(as('owner').post('/content/brands', {
    projectId: project, name: 'Solovei', language: 'en', tone: 'Dry and exact', bannedWords: ['synergy'],
    facts: [{ text: '40 clients', confirmed: true }], accounts: [{ networkId: 'cnet_x', handle: '@solovei' }],
  }));
  account = brand.accounts[0].id;
  idea = (await json(as('owner').post('/content/ideas', { brandId: brand.id, topic: 'What 1000 calls teach', description: 'Three habits' }))).id;
  const second = await json(as('owner').post('/content/brands', { projectId: project, name: 'Ordi', accounts: [{ networkId: 'cnet_telegram', handle: '@ordi' }] }));
  other = second.accounts[0].id;
  otherIdea = (await json(as('owner').post('/content/ideas', { brandId: second.id, topic: 'Not for Solovei' }))).id;
});

afterEach(async () => {
  restore?.();
  restore = null;
  await getDb().db.update(schema.agentRuns).set({ status: 'cancelled' }).where(inArray(schema.agentRuns.status, ['queued', 'claimed', 'running', 'waiting_quota']));
});

describe('a suggestion', () => {
  it('is refused with the reason while the assistant is off or has no credential, and starts nothing', async () => {
    const off = await ask('member');
    expect(off.status).toBe(422);
    expect((await json(off)).error.details.reason).toBe('assistant_off');
    await as('owner').patch('/assistant/settings', { enabled: true });
    expect((await json(ask('member'))).error.details.reason).toBe('no_credential');
    expect(await getDb().db.select().from(schema.agentRuns)).toEqual([]);
    await addCredential(users);
  });

  it('is written by a turn with no tools at all, by the brand card, and changes nothing', async () => {
    const seen = answering('We listened to 40 calls. Dry.');
    const res = await ask('member');
    expect(res.status).toBe(201);
    const asked = await json(res);
    expect(asked).toEqual({ id: expect.any(String), status: 'working', parts: [], error: null });
    await runNext();

    const input = seen[0]!;
    expect(titlesAsked).toBe(0);
    expect(input.mcpServers).toEqual({});
    expect(input.allowedTools).toEqual([]);
    expect(input.builtInTools).toBe(false);
    expect(input.systemAppend).toContain('Tone: Dry and exact');
    expect(input.systemAppend).toContain('"synergy"');
    expect(input.systemAppend).not.toContain('You are the ordi assistant');
    expect(input.prompt).toContain('<text>\nWe listened to 40 calls.\n</text>');

    expect(await json(as('member').get(`/content/suggestions/${asked.id}`)))
      .toEqual({ id: asked.id, status: 'ready', parts: [{ body: 'We listened to 40 calls. Dry.' }], error: null });
    expect((await json(as('member').get('/content/items'))).data).toEqual([]);
  });

  it('holds no working token from its start on, so a worker that does not know noTools reaches nothing', async () => {
    const { id } = await json(ask('member'));
    const [claimed] = await claimRuns('old-worker', 1, SUPPORTED_RUN_SUBJECTS);
    await localRunBackend.prepare(claimed!.id);
    const started = await localRunBackend.start(claimed!.id, { branch: null, reused: false, repoFullName: null, pullRequestTemplate: null });
    expect(started).toMatchObject({ token: '', noTools: true });
    const [run] = await getDb().db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, claimed!.id));
    const [token] = await getDb().db.select().from(schema.apiTokens).where(eq(schema.apiTokens.id, run!.tokenId!));
    expect(token!.revokedAt).toBeTruthy();
    await as('member').post(`/content/suggestions/${id}/stop`, {});
  });

  it('counts as an assistant turn and toward the limit, and stays out of the conversations', async () => {
    const before = (await json(as('member').get('/assistant'))).usage.turns;
    answering('Shorter.');
    const { id } = await json(ask('member', { action: 'shorten' }));
    await runNext();
    expect((await json(as('member').get('/assistant'))).usage.turns).toBe(before + 1);
    expect((await json(as('member').get('/assistant/conversations'))).data).toEqual([]);
    // Nor can the panel open it and go on with tools.
    expect((await as('member').get(`/assistant/conversations/${id}`)).status).toBe(404);
    expect((await as('member').post(`/assistant/conversations/${id}/messages`, { text: 'Now publish it' })).status).toBe(404);

    await as('owner').patch('/assistant/settings', { monthlyTurnLimit: before + 1 });
    expect((await json(ask('member'))).error.details).toMatchObject({ reason: 'turn_limit', limit: before + 1 });
    await as('owner').patch('/assistant/settings', { monthlyTurnLimit: null });
  });

  it('is its asker\'s alone', async () => {
    answering('x');
    const { id } = await json(ask('member'));
    expect((await as('owner').get(`/content/suggestions/${id}`)).status).toBe(404);
    expect((await as('owner').post(`/content/suggestions/${id}/stop`, {})).status).toBe(404);
  });

  it('drafts from an idea of the same brand, in parts', async () => {
    const seen = answering('First.\n===\nSecond.');
    const { id } = await json(ask('member', { action: 'draft', parts: [], ideaId: idea }));
    await runNext();
    expect(seen[0]!.prompt).toContain('<idea>\nWhat 1000 calls teach\n\nThree habits\n</idea>');
    expect((await json(as('member').get(`/content/suggestions/${id}`))).parts).toEqual([{ body: 'First.' }, { body: 'Second.' }]);
    expect((await ask('member', { action: 'draft', parts: [], ideaId: otherIdea })).status).toBe(400);
    expect((await ask('member', { action: 'draft', parts: [] })).status).toBe(400);
  });

  it('says so when it failed, came back empty, was stopped or waits for the limit', async () => {
    const statusOf = async (id: string) => json(as('member').get(`/content/suggestions/${id}`));
    answering('', { status: 'failed', error: 'overloaded' });
    const failed = await json(ask('member'));
    await runNext();
    expect(await statusOf(failed.id)).toMatchObject({ status: 'failed', error: expect.stringContaining('overloaded'), parts: [] });

    answering('```\n\n```');
    const empty = await json(ask('member'));
    await runNext();
    expect((await statusOf(empty.id)).status).toBe('failed');

    const stopped = await json(ask('member'));
    expect((await json(as('member').post(`/content/suggestions/${stopped.id}/stop`, {}))).status).toBe('cancelled');

    answering('', { status: 'rate_limited', retryAt: Date.now() + 3_600_000, error: 'limit' });
    const waits = await json(ask('member'));
    await runNext();
    expect((await statusOf(waits.id)).status).toBe('waiting');
    expect((await json(as('member').post(`/content/suggestions/${waits.id}/stop`, {}))).status).toBe('cancelled');
  });

  it('reads the end of its turn from the run when the answer was not recorded', async () => {
    const { db } = getDb();
    answering('Recovered.');
    const { id } = await json(ask('member'));
    await runNext();
    await db.delete(schema.assistantMessages).where(and(eq(schema.assistantMessages.conversationId, id), eq(schema.assistantMessages.role, 'assistant')));
    expect(await json(as('member').get(`/content/suggestions/${id}`))).toMatchObject({ status: 'ready', parts: [{ body: 'Recovered.' }] });
    await db.update(schema.agentRuns).set({ status: 'failed', error: 'worker lost' }).where(eq(schema.agentRuns.conversationId, id));
    expect(await json(as('member').get(`/content/suggestions/${id}`))).toMatchObject({ status: 'failed', error: 'worker lost' });
  });

  it('is for those who may write for the brand, from a signed-in session', async () => {
    // A guest, whose role has no assistant; someone off the project, who only reads it.
    expect((await ask('guest')).status).toBe(403);
    expect((await ask('sales')).status).toBe(403);
    const minted = await json(as('member').post('/auth/tokens', { name: 'script', scopes: ['assistant.use', 'projects.read'] }));
    const viaToken = await app.request('/api/v1/content/suggestions', {
      method: 'POST', headers: { authorization: `Bearer ${minted.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'tone', accountId: account, parts: [{ body: 'x' }] }),
    });
    expect(viaToken.status).toBe(403);
  });
});

describe('a text turn with a shape of its own', () => {
  const shape = { type: 'object', additionalProperties: false, required: ['verdict'], properties: { verdict: { type: 'string' } } };
  const start = async (answerSchema?: Record<string, unknown>) => {
    const actor = await agentActor(users.member!.userId);
    const { id } = await startTextTurn(actor, { prompt: 'Compare', systemAppend: 'Rules', title: 'Scope', ...(answerSchema ? { answerSchema } : {}) });
    return { id, read: () => textTurn(actor, id) };
  };

  it('hands the schema to the runtime, and the answer becomes the turn\'s text', async () => {
    const seen = answering('{"verdict":"inside"}');
    const turn = await start(shape);
    await runNext();
    expect(seen[0]).toMatchObject({ answerSchema: shape, structuredReport: false, mcpServers: {} });
    expect(await turn.read()).toEqual({ id: turn.id, status: 'ready', text: '{"verdict":"inside"}', error: null });
    // A turn that asks for none is run as before.
    await start();
    await runNext();
    expect('answerSchema' in seen[1]!).toBe(false);
  });

  it('is asked again in the model\'s own words when it could not be held to the shape, and both are counted', async () => {
    const seen = answering('outside, I think');
    const failing = { status: 'failed' as const, failure: 'answer_shape' as const, error: 'error_max_structured_output_retries' };
    const adapter = runtimeAdapter('claude_code');
    const plain = adapter.run;
    adapter.run = async (input) => ({ ...await plain(input), ...(input.answerSchema ? failing : {}) });
    const turn = await start(shape);
    await runNext();
    expect(seen.map((i) => Boolean(i.answerSchema))).toEqual([true, false]);
    expect(seen[1]!.resume).toBeNull();
    expect(await turn.read()).toMatchObject({ status: 'ready', text: 'outside, I think' });
    const [run] = await getDb().db.select().from(schema.agentRuns).where(eq(schema.agentRuns.conversationId, turn.id));
    expect(run!.usage).toMatchObject({ turns: 2, costUsd: 0.02 });
  });
});

describe('the writing brief', () => {
  it('hands the same rules and task over, and spends no turn', async () => {
    const runs = (await getDb().db.select().from(schema.agentRuns)).length;
    const res = await as('member').post('/content/writing-brief', { action: 'adapt', accountId: other, parts: [{ body: 'Hello' }] });
    expect(res.status).toBe(200);
    const brief = await json(res);
    expect(brief).toMatchObject({ brand: 'Ordi', network: { name: 'Telegram', charLimit: 4096 } });
    expect(brief.rules).toContain('at most 4096 characters');
    expect(brief.task).toContain('Adapt this text to Telegram.');
    expect(await getDb().db.select().from(schema.agentRuns)).toHaveLength(runs);
    expect((await as('sales').post('/content/writing-brief', { action: 'adapt', accountId: other, parts: [{ body: 'Hello' }] })).status).toBe(403);
    expect((await as('member').post('/content/writing-brief', { action: 'adapt', accountId: 'nope', parts: [{ body: 'Hello' }] })).status).toBeGreaterThanOrEqual(400);
  });
});
