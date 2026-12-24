/**
 * One MCP tool call made as a person (plan 2026-11-28-001, KTD3; plan
 * 2026-12-24-003, KTD5): an approved proposal's and an accepted suggestion's.
 * It is the tool path itself, so there is no second implementation of any
 * action, and the call can do what that person can and nothing more.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { buildServer } from '@ordi/mcp/server';
import { OrdiApiError, OrdiClient } from '@ordi/mcp/client';
import { getDb, schema, eq } from '@ordi/db';
import { ulid } from 'ulid';
import type { Actor } from '../../context';
import { generateToken, sha256 } from '../../lib/crypto';
import { env } from '../../env';

const { apiTokens } = schema;

/** How long the person's token for one call lives. */
const APPROVAL_TOKEN_MS = 5 * 60_000;
export const OUTCOME_UNKNOWN = 'outcome unknown: the call may or may not have run';

/** Text of a tool result, as the agent would have read it. */
function resultText(res: unknown): string {
  const content = (res as { content?: unknown }).content;
  if (!Array.isArray(content)) return JSON.stringify(res);
  return content.map((b: any) => (b?.type === 'text' ? String(b.text) : `[${b?.type ?? 'content'}]`)).join('\n');
}

/** How long an approved call may take before its outcome is recorded as unknown. */
let approvalTimeoutMs = APPROVAL_TOKEN_MS;
/** The approver's token outlives the call's timeout by this much, so expiry never decides a call near the limit. */
const APPROVAL_TOKEN_MARGIN_MS = 60_000;

/** For tests: a shorter wait for a slow approved call. Returns the restore. */
export function setApprovalTimeoutForTests(ms: number): () => void {
  const before = approvalTimeoutMs;
  approvalTimeoutMs = ms;
  return () => { approvalTimeoutMs = before; };
}

export interface PersonCallOutcome { ok: boolean; text: string; unknown?: true }

/** The outcome a tools/call answer carries: its result, or the protocol error. */
function outcomeOf(answer: { result?: unknown; error?: { message?: string } }): PersonCallOutcome {
  if (answer.error) return { ok: false, text: answer.error.message ?? 'The call failed' };
  const result = answer.result as { isError?: boolean } | undefined;
  return { ok: result?.isError !== true, text: resultText(result ?? {}) };
}

/**
 * Whether what a failed call did is unknown: a write left and no answer came
 * (the connection dropped, a 5xx), or one went through and the call was then
 * cut off. A refusal (4xx), and a server that was never reached, are definite.
 */
function watchWrites(api: OrdiClient): () => boolean {
  let wrote = false;
  let unanswered = false;
  const watched = <A extends unknown[], R>(send: (...args: A) => Promise<R>, write: boolean) => async (...args: A): Promise<R> => {
    try {
      const answer = await send(...args);
      if (write) wrote = true;
      return answer;
    } catch (e) {
      const refused = e instanceof OrdiApiError && e.status < 500;
      const neverLeft = (e as { cause?: { code?: unknown } }).cause?.code === 'ECONNREFUSED';
      if (!refused && (wrote || (write && !neverLeft))) unanswered = true;
      throw e;
    }
  };
  api.get = watched(api.get.bind(api), false) as OrdiClient['get'];
  for (const method of ['post', 'patch', 'del', 'postForm'] as const) api[method] = watched((api[method] as (...args: any[]) => Promise<any>).bind(api), true) as any;
  return () => unanswered;
}

export interface PersonCall {
  /** What the call's token is called: its reason. */
  name: string;
  /** Kept on the token. `approval`: the person read these very arguments in a signed-in session or in a messenger's message about them (proposal-details.ts), which an accepted suggestion does not say. */
  purpose: 'approval' | 'suggestion';
  tool: string;
  arguments: Record<string, unknown>;
  /**
   * The permissions the call may use, chosen by the caller: an approver's
   * whole role for a proposal, the accepting request's own for a suggestion,
   * so a narrow token never widens itself. The role narrows them again.
   */
  scopes: string[];
  /** An approved upsert is held to the record its key found when it was proposed. */
  pinnedUpsertTarget?: string | null;
  /** The agent run this is done in: what the call writes then starts no automation (R44). */
  runId?: string | null;
}

/**
 * Runs one call of the catalog as a person: a token of theirs, the same
 * buildServer an MCP client gets (no confirm policy: the person is the
 * confirmation), over an in-memory transport.
 *
 * A call that does not answer within the timeout has an unknown outcome: it
 * may still be running. Its token is revoked only once the handler has
 * answered – and that late answer is handed to `late`, to replace the
 * unknown with what happened – or once the token has expired anyway.
 */
export async function runAsPerson(actor: Actor, call: PersonCall, late: (outcome: PersonCallOutcome) => Promise<void>): Promise<PersonCallOutcome> {
  const { db } = getDb();
  const timeout = approvalTimeoutMs;
  const raw = `ordi_${generateToken(24)}`;
  const tokenId = ulid();
  const expiresAt = new Date(Date.now() + timeout + APPROVAL_TOKEN_MARGIN_MS);
  await db.insert(apiTokens).values({
    id: tokenId, userId: actor.userId, name: call.name, hash: sha256(raw), prefix: raw.slice(0, 12),
    scopes: call.scopes, readOnly: actor.readOnly, runId: call.runId ?? null,
    purpose: call.purpose, confirmPolicy: 'none', expiresAt,
  });
  const revoke = () => db.update(apiTokens).set({ revokedAt: new Date() }).where(eq(apiTokens.id, tokenId)).then(() => {}, () => {});
  const api = new OrdiClient({ baseUrl: `http://localhost:${env.port}`, token: raw, publicUrl: env.appUrl });
  const unanswered = watchWrites(api);
  const server = buildServer(api, call.pinnedUpsertTarget !== undefined ? { pinnedUpsertTarget: call.pinnedUpsertTarget } : {});
  const client = new Client({ name: 'ordi-approval', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  // The handler is done when the server answers the tools/call request. On
  // a timeout the client would cancel it, and a cancelled request is never
  // answered – the handler runs on regardless – so that one cancellation is
  // not passed on: the answer then still arrives, and is kept.
  let callId: string | number | undefined;
  let answered!: (answer: { result?: unknown; error?: { message?: string } }) => void;
  const finished = new Promise<{ result?: unknown; error?: { message?: string } }>((resolve) => { answered = resolve; });
  const sendRequest = clientTransport.send.bind(clientTransport);
  clientTransport.send = (message, options) => {
    if ('method' in message && message.method === 'tools/call' && 'id' in message) callId = message.id;
    if ('method' in message && message.method === 'notifications/cancelled' && (message.params as { requestId?: unknown } | undefined)?.requestId === callId) return Promise.resolve();
    return sendRequest(message, options);
  };
  const sendAnswer = serverTransport.send.bind(serverTransport);
  serverTransport.send = (message, options) => {
    if ('id' in message && message.id === callId && ('result' in message || 'error' in message)) {
      answered(message as { result?: unknown; error?: { message?: string } });
    }
    return sendAnswer(message, options);
  };
  // The late answer is for a request the client gave up on: not an error.
  client.onerror = () => {};
  const close = async () => {
    await client.close().catch(() => {});
    await server.close().catch(() => {});
  };
  let timedOut = false;
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const res = await client.callTool({ name: call.tool, arguments: call.arguments }, undefined, { timeout });
    if (res.isError === true && unanswered()) return { ok: false, text: OUTCOME_UNKNOWN, unknown: true };
    return { ok: res.isError !== true, text: resultText(res) };
  } catch (e) {
    if (e instanceof McpError && e.code === ErrorCode.RequestTimeout) {
      timedOut = true;
      return { ok: false, text: OUTCOME_UNKNOWN, unknown: true };
    }
    return { ok: false, text: e instanceof Error ? e.message : String(e) };
  } finally {
    if (timedOut) {
      // Still running: wait for its answer, or for the token to expire.
      let timer: NodeJS.Timeout | undefined;
      const expired = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), Math.max(0, expiresAt.getTime() - Date.now())); timer.unref(); });
      void Promise.race([finished, expired]).then(async (answer) => {
        clearTimeout(timer);
        // Late and still without an answer from the API: it stays unknown.
        const outcome = answer ? outcomeOf(answer) : null;
        if (outcome && (outcome.ok || !unanswered())) await late(outcome).catch(() => {});
        await revoke();
        await close();
      });
    } else {
      await close();
      await revoke();
    }
  }
}
