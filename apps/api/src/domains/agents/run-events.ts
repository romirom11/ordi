/**
 * Run event log (plan 2026-09-05-001, R33, R41, KTD7). Rows in
 * agent_run_events with a per-run sequence, mirrored to SSE so the task page
 * shows the run live. Known secret values and signed file links are scrubbed
 * before storage.
 */
import { createHmac } from 'node:crypto';
import { getDb, schema, sql, eq, and, or, inArray } from '@ordi/db';
import { mcpToolsOfKind } from '@ordi/shared';
import { ulid } from 'ulid';
import { broadcaster } from '../../core/events';
import { env } from '../../env';
import { redactFileLinks } from '../../lib/file-tokens';
import { reviewLogPayload } from './review-log';
import { PRIVATE_RESULT_TEXT, isPrivateTool, privateToolLine } from './private-tools';

const { agentRunEvents } = schema;

export type RunEventType =
  | 'status' | 'init' | 'assistant' | 'partial' | 'tool_use' | 'tool_result' | 'connector_call' | 'rate_limit' | 'result' | 'error' | 'log';

/** Values that must never reach the log: registered per run by the worker. */
const secretsByRun = new Map<string, string[]>();

/**
 * The block ids of one start of a run (ORD-61): the brief's, and the one of
 * the brief for a lost session. They mark the platform's own <people_text>
 * blocks, so they are secrets of the run's like its token. Derived from the
 * run and the token that start minted, with the API's secret: fresh on every
 * start (a retry is another run, a re-claim mints another token), the
 * session-lost brief's apart from the first one's, known to every replica,
 * and unknowable to anyone without that secret.
 */
export function runBriefNonces(runId: string, tokenId: string): [string, string] {
  const id = (kind: string) => createHmac('sha256', env.authSecret).update(`ordi-brief-id:${kind}:${runId}:${tokenId}`).digest('hex').slice(0, 24);
  return [id('brief'), id('session-lost')];
}

/** The name of the api token a start of a run mints: how the starts of a run are found again. */
export function runTokenName(runId: string): string {
  return `agent run ${runId}`;
}

/** How far back a session chain is followed: far more starts than any task sees. */
const CHAIN_LIMIT = 200;

/**
 * Every run whose conversation this run's may continue: its parents
 * (retries and follow-ups) and the runs that shared a session with them, on
 * the same task and agent. Their briefs' ids can still be in the model's
 * context.
 */
async function sessionChain(runId: string): Promise<Array<{ id: string; agentUserId: string }>> {
  const { db } = getDb();
  const { agentRuns } = schema;
  const out = new Map<string, { id: string; agentUserId: string }>();
  const queue = [runId];
  const sessions = new Set<string>();
  while (queue.length && out.size < CHAIN_LIMIT) {
    const id = queue.pop()!;
    if (out.has(id)) continue;
    const [row] = await db.select({
      id: agentRuns.id, parentRunId: agentRuns.parentRunId, sessionId: agentRuns.sessionId, agentUserId: agentRuns.agentUserId,
      taskId: agentRuns.taskId, conversationId: agentRuns.conversationId, automationId: agentRuns.automationId,
    }).from(agentRuns).where(eq(agentRuns.id, id));
    if (!row) continue;
    out.set(row.id, { id: row.id, agentUserId: row.agentUserId });
    if (row.parentRunId) queue.push(row.parentRunId);
    if (row.sessionId && !sessions.has(row.sessionId)) {
      sessions.add(row.sessionId);
      const same = await db.select({ id: agentRuns.id }).from(agentRuns)
        .where(and(sameSubject(row), eq(agentRuns.agentUserId, row.agentUserId), eq(agentRuns.sessionId, row.sessionId)));
      for (const r of same) queue.push(r.id);
    }
  }
  return [...out.values()];
}

/** Runs of the same subject as this one: its task, its conversation or its automation. */
function sameSubject(row: { taskId: string | null; conversationId: string | null; automationId: string | null }) {
  const { agentRuns } = schema;
  if (row.taskId) return eq(agentRuns.taskId, row.taskId);
  if (row.conversationId) return eq(agentRuns.conversationId, row.conversationId);
  if (row.automationId) return eq(agentRuns.automationId, row.automationId);
  return sql`false`;
}

/** The block ids of a run's session, by the run and its current token: they only grow with a new token. */
const noncesByStart = new Map<string, string[]>();
const NONCE_CACHE_SIZE = 1000;

/**
 * Every block id the model of this run may have seen (ORD-61): those of
 * each start of the run – a re-claim mints a new token and new ids, the
 * earlier ones stay in a resumed conversation – and of each start of the
 * runs whose session it continues. For scrubbing on whichever replica a
 * write or an event lands. Cached per run and current token, so a token
 * rotation is seen at once. Empty before the run starts.
 */
export async function sessionBriefNonces(runId: string, currentTokenId?: string | null): Promise<string[]> {
  const { db } = getDb();
  let tokenId = currentTokenId ?? null;
  if (!tokenId) {
    const [row] = await db.select({ tokenId: schema.agentRuns.tokenId }).from(schema.agentRuns).where(eq(schema.agentRuns.id, runId));
    tokenId = row?.tokenId ?? null;
  }
  if (!tokenId) return [];
  const key = `${runId}:${tokenId}`;
  const hit = noncesByStart.get(key);
  if (hit) return hit;
  const chain = await sessionChain(runId);
  const names = new Map(chain.map((r) => [runTokenName(r.id), r]));
  const tokens = names.size
    ? await db.select({ id: schema.apiTokens.id, name: schema.apiTokens.name, userId: schema.apiTokens.userId }).from(schema.apiTokens)
      .where(inArray(schema.apiTokens.name, [...names.keys()]))
    : [];
  const ids = new Set(runBriefNonces(runId, tokenId));
  for (const t of tokens) {
    const run = names.get(t.name);
    // Only the agent's own run tokens: a token someone named alike adds nothing.
    if (run && run.agentUserId === t.userId) for (const id of runBriefNonces(run.id, t.id)) ids.add(id);
  }
  const all = [...ids];
  if (noncesByStart.size >= NONCE_CACHE_SIZE) noncesByStart.delete(noncesByStart.keys().next().value!);
  noncesByStart.set(key, all);
  return all;
}

export function registerRunSecrets(runId: string, values: string[]): void {
  secretsByRun.set(runId, values.filter((v) => v && v.length >= 8));
}

/** What this process registered for a run (empty on a replica that did not start it). */
export function registeredRunSecrets(runId: string): string[] {
  return secretsByRun.get(runId) ?? [];
}

export function forgetRunSecrets(runId: string): void {
  secretsByRun.delete(runId);
  for (const key of noncesByStart.keys()) if (key.startsWith(`${runId}:`)) noncesByStart.delete(key);
}

export function scrub(value: unknown, secrets: string[]): unknown {
  if (!secrets.length) return value;
  if (typeof value === 'string') {
    let out = value;
    for (const s of secrets) out = out.split(s).join('[redacted]');
    return out;
  }
  if (Array.isArray(value)) return value.map((v) => scrub(v, secrets));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = scrub(v, secrets);
    return out;
  }
  return value;
}

/**
 * Every signed file link in an event, absolute or root-relative, replaced by
 * a placeholder (lib/file-tokens redactFileLinks). A link opens its file for
 * whoever holds it, and the log goes to everyone who sees the run's task, a
 * guest of the project included: a link the agent was handed for its own
 * work (a publication's media) and then pasted into a command must not
 * reach them through it.
 */
export function withoutFileLinks(value: unknown): unknown {
  if (typeof value === 'string') return redactFileLinks(value);
  if (Array.isArray(value)) return value.map(withoutFileLinks);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = withoutFileLinks(v);
    return out;
  }
  return value;
}

/**
 * Postgres refuses `\u0000` in jsonb ("unsupported Unicode escape sequence"),
 * and a tool result – a binary read, a build log – can carry NUL bytes. They
 * are dropped from every string so a run never dies on its own log line.
 */
export function stripNul(value: unknown): unknown {
  if (typeof value === 'string') return value.includes('\u0000') ? value.replace(/\u0000/g, '') : value;
  if (Array.isArray(value)) return value.map(stripNul);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = stripNul(v);
    return out;
  }
  return value;
}

/**
 * A conversation's or an automation's run has neither: its events are not
 * broadcast to a project. A conversation's go to the person whose it is
 * (`userId`, KTD8) and to nobody else.
 */
interface RunScope { projectId: string | null; taskId: string | null; userId?: string | null; /** A review's: its log leaves out what it read (review-log.ts). */ review?: boolean }
const scopeByRun = new Map<string, RunScope>();

export function registerRunScope(runId: string, scope: RunScope): void {
  scopeByRun.set(runId, scope);
}

export function forgetRunScope(runId: string): void {
  scopeByRun.delete(runId);
}

/**
 * The project the event belongs to decides who may see it on the stream.
 * Events recorded outside the worker (queueing, a cancel request, a gateway
 * call from another replica) look the run up once instead of going out
 * unscoped.
 */
async function scopeFor(runId: string): Promise<RunScope | null> {
  const known = scopeByRun.get(runId);
  if (known) return known;
  const { db } = getDb();
  const [run] = await db.select({ projectId: schema.agentRuns.projectId, taskId: schema.agentRuns.taskId, subject: schema.agentRuns.subject, requestedBy: schema.agentRuns.requestedBy })
    .from(schema.agentRuns).where(sql`${schema.agentRuns.id} = ${runId}`);
  if (!run) return null;
  const scope = { projectId: run.projectId, taskId: run.taskId, userId: run.subject === 'conversation' ? run.requestedBy : null, review: run.subject === 'pull_request' };
  scopeByRun.set(runId, scope);
  return scope;
}

/**
 * Append one event. The sequence is assigned in SQL; the worker and the
 * gateway write concurrently, so a collision on (run_id, seq) is retried
 * rather than surfacing as a failed tool call.
 */
/**
 * A brand tool's call as the log keeps it (private-tools.ts): its name and a
 * neutral line instead of its arguments, and no result text. A result names
 * only its call's id, so the call is looked up in the log: the runtimes
 * record a call before it runs (a hook, or one ordered stream), and the
 * worker already sends such a result without its text.
 */
async function withoutPrivateToolContent(runId: string, type: RunEventType, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (type === 'tool_use') {
    const line = privateToolLine(payload.name, payload.input);
    return line === null ? payload : { toolUseId: payload.toolUseId ?? null, name: payload.name, input: line };
  }
  if (type !== 'tool_result' || typeof payload.toolUseId !== 'string' || !payload.toolUseId) return payload;
  const { db } = getDb();
  const [call] = await db.select({ payload: agentRunEvents.payload }).from(agentRunEvents)
    .where(and(eq(agentRunEvents.runId, runId), eq(agentRunEvents.type, 'tool_use'), sql`${agentRunEvents.payload}->>'toolUseId' = ${payload.toolUseId}`))
    .orderBy(sql`${agentRunEvents.seq} desc`).limit(1);
  if (!isPrivateTool((call?.payload as { name?: unknown } | undefined)?.name)) return payload;
  return { toolUseId: payload.toolUseId, text: PRIVATE_RESULT_TEXT, isError: payload.isError === true };
}

export async function recordRunEvent(runId: string, type: RunEventType, payload: Record<string, unknown>): Promise<void> {
  const { db } = getDb();
  const scope = await scopeFor(runId);
  payload = scope?.review ? reviewLogPayload(type, payload) : await withoutPrivateToolContent(runId, type, payload);
  const clean = stripNul(withoutFileLinks(scrub(payload, [...(secretsByRun.get(runId) ?? []), ...(await sessionBriefNonces(runId))]))) as Record<string, unknown>;
  let row: { seq: number; created_at: string } | undefined;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      [row] = await db.execute(sql`
        insert into agent_run_events (id, run_id, seq, type, payload)
        values (${ulid()}, ${runId}, (select coalesce(max(seq), 0) + 1 from agent_run_events where run_id = ${runId}), ${type}, ${JSON.stringify(clean)}::jsonb)
        returning seq, created_at
      `) as unknown as { seq: number; created_at: string }[];
      break;
    } catch (e) {
      if ((e as { code?: string }).code !== '23505' || attempt === 4) throw e;
    }
  }
  const data = { runId, taskId: scope?.taskId, projectId: scope?.projectId, seq: Number(row?.seq ?? 0), eventType: type, payload: clean, createdAt: row?.created_at ?? new Date().toISOString() };
  // A conversation's run streams to its person alone (the assistant's panel).
  if (!scope?.projectId && scope?.userId) broadcaster.broadcast({ event: 'agent.run_event', data: { ...data, conversation: true }, userScope: [scope.userId], sessionOnly: true });
  // Never unscoped: an unknown run is not broadcast to the workspace.
  else broadcaster.broadcast({ event: 'agent.run_event', data, projectScope: [scope?.projectId ?? '__none__'] });
}

/**
 * Whether the run called a tool that may have changed something, by its log:
 * an ordi tool that is not a read, or a connector's tool the connector does
 * not mark read-only. A call that failed counts too: what the run tried and
 * could not do is news.
 */
export async function runCalledWriteTool(runId: string): Promise<boolean> {
  const writes = mcpToolsOfKind('write', 'destructive').map((name) => `mcp__ordi__${name}`);
  const [call] = await getDb().db.select({ id: agentRunEvents.id }).from(agentRunEvents)
    .where(and(eq(agentRunEvents.runId, runId), or(
      and(eq(agentRunEvents.type, 'tool_use'), inArray(sql`${agentRunEvents.payload}->>'name'`, writes)),
      and(eq(agentRunEvents.type, 'connector_call'), sql`${agentRunEvents.payload}->>'readOnly' is distinct from 'true'`),
    ))).limit(1);
  return !!call;
}

/**
 * Events of one run, oldest first. Without `afterSeq` this is the TAIL – the
 * last `limit` rows – because a long run's result, error and "pushed" lines
 * live at the end and the first page of a thousand-event log is the part
 * nobody needs. `afterSeq > 0` is the incremental fetch and reads forward
 * from that sequence instead.
 */
export async function listRunEvents(runId: string, afterSeq = 0, limit = 500) {
  const { db } = getDb();
  const rows = afterSeq > 0
    ? await db.select().from(agentRunEvents)
      .where(sql`${agentRunEvents.runId} = ${runId} and ${agentRunEvents.seq} > ${afterSeq}`)
      .orderBy(agentRunEvents.seq).limit(limit)
    : (await db.select().from(agentRunEvents)
      .where(sql`${agentRunEvents.runId} = ${runId}`)
      .orderBy(sql`${agentRunEvents.seq} desc`).limit(limit)).reverse();
  return rows.map((r) => ({ id: r.id, seq: r.seq, type: r.type, payload: r.payload, createdAt: r.createdAt.toISOString() }));
}
