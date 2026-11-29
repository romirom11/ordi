/**
 * Run event log (plan 2026-09-05-001, R33, R41, KTD7). Rows in
 * agent_run_events with a per-run sequence, mirrored to SSE so the task page
 * shows the run live. Known secret values are scrubbed before storage.
 */
import { createHmac } from 'node:crypto';
import { getDb, schema, sql, eq } from '@ordi/db';
import { ulid } from 'ulid';
import { broadcaster } from '../../core/events';
import { env } from '../../env';

const { agentRunEvents } = schema;

export type RunEventType =
  | 'status' | 'init' | 'assistant' | 'tool_use' | 'tool_result' | 'connector_call' | 'rate_limit' | 'result' | 'error' | 'log';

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

/** How long a replica trusts the block ids it looked up: a re-claim mints a new token, rarely within this. */
const NONCE_CACHE_MS = 10_000;
const noncesByRun = new Map<string, { ids: string[]; at: number }>();

/**
 * The block ids of the run's current start, for scrubbing on whichever
 * replica a write or an event lands: from the run's token, looked up once
 * every few seconds. Empty before the run starts.
 */
export async function currentBriefNonces(runId: string): Promise<string[]> {
  const hit = noncesByRun.get(runId);
  if (hit && Date.now() - hit.at < NONCE_CACHE_MS) return hit.ids;
  const [row] = await getDb().db.select({ tokenId: schema.agentRuns.tokenId }).from(schema.agentRuns).where(eq(schema.agentRuns.id, runId));
  if (!row?.tokenId) return [];
  const ids = runBriefNonces(runId, row.tokenId);
  noncesByRun.set(runId, { ids, at: Date.now() });
  return ids;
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
  noncesByRun.delete(runId);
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

interface RunScope { projectId: string; taskId: string }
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
  const [run] = await db.select({ projectId: schema.agentRuns.projectId, taskId: schema.agentRuns.taskId })
    .from(schema.agentRuns).where(sql`${schema.agentRuns.id} = ${runId}`);
  if (!run) return null;
  scopeByRun.set(runId, run);
  return run;
}

/**
 * Append one event. The sequence is assigned in SQL; the worker and the
 * gateway write concurrently, so a collision on (run_id, seq) is retried
 * rather than surfacing as a failed tool call.
 */
export async function recordRunEvent(runId: string, type: RunEventType, payload: Record<string, unknown>): Promise<void> {
  const { db } = getDb();
  const clean = stripNul(scrub(payload, [...(secretsByRun.get(runId) ?? []), ...(await currentBriefNonces(runId))])) as Record<string, unknown>;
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
  const scope = await scopeFor(runId);
  broadcaster.broadcast({
    event: 'agent.run_event',
    data: { runId, taskId: scope?.taskId, projectId: scope?.projectId, seq: Number(row?.seq ?? 0), eventType: type, payload: clean, createdAt: row?.created_at ?? new Date().toISOString() },
    // Never unscoped: an unknown run is not broadcast to the workspace.
    projectScope: [scope?.projectId ?? '__none__'],
  });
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
