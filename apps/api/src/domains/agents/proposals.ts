/**
 * Proposals: an agent's irreversible action, waiting for a person (plan
 * 2026-11-28-001, R1-R9, KTD2, KTD3).
 *
 * The MCP endpoint (core/mcp.routes.ts) builds the catalog with
 * proposalPolicy() for a token whose confirm policy is `irreversible`; a
 * destructive tool call then lands here instead of running. The proposal
 * waits on one person – who asked the run for the work, else the task's
 * reporter or creator, else whoever set the agent up – and shows in their
 * Inbox and in the task's run block.
 *
 * Approving runs the stored call through the same catalog (buildServer, over
 * an in-memory MCP client) with a five-minute token of the approver: the
 * approval path is the tool path, with the approver's own permissions and
 * project access, so approving never grants more than the approver has. A
 * call they may not make fails as it would for them, and the proposal is
 * `failed`. The row is locked while it is decided: of two approvals racing,
 * one runs the call and the other is a conflict.
 *
 * Deciding needs a signed-in person (the route takes no API token): an agent
 * never approves its own proposal, whatever token it holds.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildServer, type ConfirmPolicy, type ProposedCall, type StoredProposal } from '@ordi/mcp/server';
import { OrdiClient } from '@ordi/mcp/client';
import { getDb, schema, eq, and, desc, sql, inArray, lte, lt, isNull, or, asc } from '@ordi/db';
import { ulid } from 'ulid';
import { AGENT_PROPOSAL_TTL_DAYS, type AgentProposalStatus } from '@ordi/shared';
import type { Actor } from '../../context';
import { err } from '../../lib/errors';
import { generateToken, sha256 } from '../../lib/crypto';
import { writeActivity } from '../../core/activity';
import { broadcaster } from '../../core/events';
import { loadRolePermissions } from '../../core/rbac';
import { accessibleProjectIds, assertProject } from '../../core/access';
import { activeRunSecrets, scrubDeep, stillCarriesSecret } from '../../core/agent-write-scrub';
import { env } from '../../env';
import { recordRunEvent } from './run-events';
import { describeProposal, readerScope, type ProposalTarget, type ReaderScope } from './proposal-summary';

const { agentProposals, agentRuns, agentProfiles, apiTokens, users, tasks, projects, externalAgents, rolePermissions } = schema;

type ProposalRow = typeof agentProposals.$inferSelect;
type TokenRow = typeof apiTokens.$inferSelect;

/** How long the approver's token for one approved call lives. */
const APPROVAL_TOKEN_MS = 5 * 60_000;
/** The longest result text kept on the proposal. */
const RESULT_MAX = 20_000;
/** An approved call with no outcome recorded after this long lost its process. */
const OUTCOME_LOST_MS = 15 * 60_000;
export const OUTCOME_UNKNOWN = 'outcome unknown: the call may or may not have run';
/** Approval tokens are kept this long after they end, then deleted. */
const APPROVAL_TOKEN_KEEP_MS = 86_400_000;

export interface ProposalView {
  id: string;
  /** `pending` past its expiry reads as `expired`, whether or not the sweep has run. */
  status: AgentProposalStatus;
  tool: string;
  title: string;
  /** The sentence a person reads, resolved for this reader (proposal-summary.ts). */
  summary: string;
  target: ProposalTarget;
  /** The stored arguments, only for a reader who may open the record they change. */
  arguments: Record<string, unknown> | null;
  agent: { id: string; name: string };
  runId: string | null;
  subject: string | null;
  taskId: string | null;
  task: { id: string; projectId: string; ref: string; title: string } | null;
  waitingOn: { id: string; name: string } | null;
  decidedBy: { id: string; name: string } | null;
  decidedAt: string | null;
  declineReason: string | null;
  /** The call's outcome, for the person who approved it: it ran with their rights. */
  result: string | null;
  error: string | null;
  expiresAt: string;
  createdAt: string;
  /** This reader may approve or decline it now. */
  canDecide: boolean;
}

function effectiveStatus(row: ProposalRow, now = new Date()): AgentProposalStatus {
  return row.status === 'pending' && row.expiresAt <= now ? 'expired' : row.status as AgentProposalStatus;
}

/* ─────────────────────────── Storing ─────────────────────────── */

/** A person who can decide: active and not an agent. */
async function firstPerson(ids: (string | null | undefined)[]): Promise<{ id: string; name: string } | null> {
  const wanted = [...new Set(ids.filter((id): id is string => !!id))];
  if (!wanted.length) return null;
  const { db } = getDb();
  const rows = await db.select({ id: users.id, name: users.name }).from(users)
    .where(and(inArray(users.id, wanted), eq(users.isActive, true), eq(users.actorType, 'user')));
  for (const id of wanted) {
    const row = rows.find((r) => r.id === id);
    if (row) return row;
  }
  return null;
}

/** The longest-standing active person holding agents.manage: who decides when nobody else is there. */
async function agentsManager(): Promise<{ id: string; name: string } | null> {
  const { db } = getDb();
  const [row] = await db.select({ id: users.id, name: users.name }).from(users)
    .innerJoin(rolePermissions, and(eq(rolePermissions.roleId, users.roleId), eq(rolePermissions.permission, 'agents.manage')))
    .where(and(eq(users.isActive, true), eq(users.actorType, 'user')))
    .orderBy(asc(users.createdAt), asc(users.id)).limit(1);
  return row ?? null;
}

/**
 * Who decides: the person who asked the run for the work (assigned the task,
 * wrote the comment), else the task's reporter, else its creator, else the
 * person who set the agent up (or owns it, for a personal agent), else a
 * holder of agents.manage. Null only when the workspace has none of them.
 */
async function waitingOnFor(agentUserId: string, run: typeof agentRuns.$inferSelect | null) {
  const { db } = getDb();
  const [task] = run?.taskId
    ? await db.select({ reporterId: tasks.reporterId, createdBy: tasks.createdBy }).from(tasks).where(eq(tasks.id, run.taskId))
    : [];
  const [profile] = await db.select({ createdBy: agentProfiles.createdBy }).from(agentProfiles).where(eq(agentProfiles.userId, agentUserId));
  const [ext] = await db.select({ ownerUserId: externalAgents.ownerUserId }).from(externalAgents).where(eq(externalAgents.userId, agentUserId));
  return (await firstPerson([run?.requestedBy, task?.reporterId, task?.createdBy, profile?.createdBy, ext?.ownerUserId])) ?? agentsManager();
}

function broadcastProposal(row: Pick<ProposalRow, 'id' | 'taskId' | 'runId' | 'waitingOn'>, projectId: string | null): void {
  // Ids only: what a proposal says is resolved per reader on read.
  const data = { proposalId: row.id, taskId: row.taskId, runId: row.runId };
  if (row.waitingOn) broadcaster.broadcast({ event: 'agent.proposal', data, userScope: [row.waitingOn] });
  if (projectId) broadcaster.broadcast({ event: 'agent.proposal', data, projectScope: [projectId] });
}

async function storeProposal(token: TokenRow, call: ProposedCall): Promise<StoredProposal> {
  const { db } = getDb();
  const [run] = await db.select().from(agentRuns).where(eq(agentRuns.tokenId, token.id));
  // The run's secret values never land in ordi: not in a proposal either,
  // since the call runs later with a token the write scrub does not cover.
  let args: Record<string, unknown> = call.arguments;
  const secrets = await activeRunSecrets(token.id);
  if (secrets) {
    args = scrubDeep(args, secrets.values) as Record<string, unknown>;
    if (stillCarriesSecret(args, secrets.values)) {
      throw new Error('The arguments contain the value of a project secret. Read secrets from the environment and never write them to ordi.');
    }
  }
  const waitingOn = await waitingOnFor(token.userId, run ?? null);
  // A proposal nobody can decide would only wait out its week: say so now.
  if (!waitingOn) throw new Error('Nobody in this workspace can approve this action (no active person holds agents.manage). Do not try it again; tell the person it needs someone who can approve it.');
  const id = ulid();
  const row = {
    id, runId: run?.id ?? null, agentUserId: token.userId,
    subject: run?.subject ?? null, taskId: run?.taskId ?? null, conversationId: run?.conversationId ?? null, automationId: run?.automationId ?? null,
    tool: call.tool, arguments: args, waitingOn: waitingOn?.id ?? null,
    expiresAt: new Date(Date.now() + AGENT_PROPOSAL_TTL_DAYS * 86_400_000),
  };
  await db.transaction(async (tx) => {
    await tx.insert(agentProposals).values(row);
    await writeActivity(tx, {
      entityType: 'agent_proposal', entityId: id, action: 'proposed', actorId: token.userId, actorType: 'agent',
      diff: { tool: call.tool, runId: row.runId, taskId: row.taskId, waitingOn: row.waitingOn },
    });
  });
  if (run) await recordRunEvent(run.id, 'log', { message: `${call.tool} was not run: it waits for ${waitingOn.name} to approve it (proposal ${id}).` });
  broadcastProposal(row, run?.projectId ?? null);
  return { proposalId: id, waitingOn: waitingOn.name };
}

/** The policy the MCP endpoint builds the catalog with for a token whose confirm policy is `irreversible`. */
export function proposalPolicy(token: TokenRow): ConfirmPolicy {
  return { propose: (call) => storeProposal(token, call) };
}

/* ─────────────────────────── Reading ─────────────────────────── */

/** The task a proposal is on, when it is live and the reader can open its project now. */
async function readableTask(scope: ReaderScope, taskId: string | null) {
  if (!taskId) return null;
  const { db } = getDb();
  const [t] = await db.select({ id: tasks.id, projectId: tasks.projectId, number: tasks.number, title: tasks.title, key: projects.key })
    .from(tasks).innerJoin(projects, eq(projects.id, tasks.projectId)).where(and(eq(tasks.id, taskId), isNull(tasks.deletedAt)));
  if (!t || !(await scope.projectIds()).has(t.projectId)) return null;
  return { id: t.id, projectId: t.projectId, ref: `${t.key}-${t.number}`, title: t.title };
}

/**
 * Who may decide: a signed-in person, the one it waits on or a holder of
 * agents.manage, who can open the task it is on.
 */
function mayDecide(actor: Actor, row: ProposalRow, taskReadable: boolean): boolean {
  if (actor.actorType !== 'user') return false;
  if (row.taskId && !taskReadable) return false;
  return row.waitingOn === actor.userId || actor.access.permissions.has('agents.manage');
}

async function toViews(actor: Actor, rows: ProposalRow[]): Promise<ProposalView[]> {
  if (!rows.length) return [];
  const { db } = getDb();
  const people = [...new Set(rows.flatMap((r) => [r.agentUserId, r.waitingOn, r.decidedBy]).filter((id): id is string => !!id))];
  const names = new Map((await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, people))).map((u) => [u.id, u.name]));
  const person = (id: string | null) => (id ? { id, name: names.get(id) ?? '' } : null);
  const now = new Date();
  // One reach per read, whatever the number of cards and the records they name.
  const scope = readerScope(actor);
  const views: ProposalView[] = [];
  for (const row of rows) {
    const task = await readableTask(scope, row.taskId);
    const described = await describeProposal(actor, row.tool, row.arguments as Record<string, unknown>, scope);
    const status = effectiveStatus(row, now);
    const mine = row.decidedBy === actor.userId;
    views.push({
      id: row.id, status, tool: row.tool, title: described.title, summary: described.summary, target: described.target,
      arguments: described.visible ? row.arguments as Record<string, unknown> : null,
      agent: person(row.agentUserId)!, runId: row.runId, subject: row.subject, taskId: task ? row.taskId : null, task,
      waitingOn: person(row.waitingOn), decidedBy: person(row.decidedBy), decidedAt: row.decidedAt?.toISOString() ?? null,
      declineReason: row.declineReason,
      result: mine ? row.result : null, error: mine ? row.error : null,
      expiresAt: row.expiresAt.toISOString(), createdAt: row.createdAt.toISOString(),
      canDecide: status === 'pending' && mayDecide(actor, row, !!task),
    });
  }
  return views;
}

async function loadProposal(id: string): Promise<ProposalRow> {
  const { db } = getDb();
  const [row] = await db.select().from(agentProposals).where(eq(agentProposals.id, id));
  if (!row) throw err.notFound('Proposal not found');
  return row;
}

/** A proposal on a task the reader cannot open does not exist for them; one on no task, for anyone but its decider. */
async function assertReadable(actor: Actor, row: ProposalRow): Promise<void> {
  if (row.taskId) {
    const [t] = await getDb().db.select({ projectId: tasks.projectId }).from(tasks).where(and(eq(tasks.id, row.taskId), isNull(tasks.deletedAt)));
    if (!t) throw err.notFound('Proposal not found');
    await assertProject(actor, t.projectId, 'viewer').catch(() => { throw err.notFound('Proposal not found'); });
    return;
  }
  if (row.waitingOn !== actor.userId && !actor.access.permissions.has('agents.manage')) throw err.notFound('Proposal not found');
}

export async function getProposal(actor: Actor, id: string): Promise<ProposalView> {
  const row = await loadProposal(id);
  await assertReadable(actor, row);
  return (await toViews(actor, [row]))[0]!;
}

/** The proposals on one task, newest first: the run block's cards. Visibility follows the task, as the runs' does. */
export async function listTaskProposals(actor: Actor, taskId: string, limit: number): Promise<ProposalView[]> {
  const { db } = getDb();
  const [task] = await db.select({ projectId: tasks.projectId }).from(tasks).where(and(eq(tasks.id, taskId), isNull(tasks.deletedAt)));
  if (!task) throw err.notFound('Task not found');
  await assertProject(actor, task.projectId, 'viewer');
  const rows = await db.select().from(agentProposals).where(eq(agentProposals.taskId, taskId))
    .orderBy(desc(agentProposals.createdAt)).limit(limit);
  return toViews(actor, rows);
}

/**
 * Pending, unexpired proposals waiting on this person (the Inbox). One on a
 * task drops out once they can no longer open its project, as every Inbox
 * row does.
 */
export async function pendingProposalsFor(actor: Actor, limit = 100): Promise<ProposalView[]> {
  const rows = await pendingRowsFor(actor, limit);
  return toViews(actor, rows);
}

/** Pending, unexpired, waiting on the actor, and on no task or on one in a project they can open. */
async function pendingFor(actor: Actor) {
  const projectIds = await accessibleProjectIds(actor);
  const onReadableTask = projectIds.length
    ? sql`(${agentProposals.taskId} is null or exists (select 1 from ${tasks} t where t.id = ${agentProposals.taskId} and t.deleted_at is null and t.project_id = any(${sql.param(projectIds)}::text[])))`
    : sql`${agentProposals.taskId} is null`;
  return and(eq(agentProposals.waitingOn, actor.userId), eq(agentProposals.status, 'pending'), sql`${agentProposals.expiresAt} > now()`, onReadableTask);
}

async function pendingRowsFor(actor: Actor, limit: number): Promise<ProposalRow[]> {
  return getDb().db.select().from(agentProposals).where(await pendingFor(actor))
    .orderBy(desc(agentProposals.createdAt)).limit(limit);
}

export async function countPendingProposalsFor(actor: Actor): Promise<number> {
  const [row] = await getDb().db.select({ n: sql<number>`count(*)::int` }).from(agentProposals).where(await pendingFor(actor));
  return Number(row?.n ?? 0);
}

/* ─────────────────────────── Deciding ─────────────────────────── */

/**
 * Locks the row and moves a pending proposal to `to`, or refuses: not the
 * reader's to decide (403), already decided or expired (409, with the
 * proposal as it stands). A pending row found past its expiry is marked
 * expired on the way.
 */
async function decide(actor: Actor, id: string, to: 'approved' | 'declined', reason?: string): Promise<ProposalRow> {
  if (actor.actorType !== 'user') throw err.forbidden('Only a person decides on a proposal');
  const { db } = getDb();
  const outcome = await db.transaction(async (tx) => {
    const [row] = await tx.select().from(agentProposals).where(eq(agentProposals.id, id)).for('update');
    if (!row) throw err.notFound('Proposal not found');
    await assertReadable(actor, row);
    if (!mayDecide(actor, row, true)) throw err.forbidden('This proposal waits on someone else');
    if (row.status === 'pending' && row.expiresAt <= new Date()) {
      await tx.update(agentProposals).set({ status: 'expired' }).where(eq(agentProposals.id, id));
      await writeExpired(tx, row);
      return { row, refused: 'expired' as const };
    }
    if (row.status !== 'pending') return { row, refused: 'decided' as const };
    const now = new Date();
    await tx.update(agentProposals).set({ status: to, decidedBy: actor.userId, decidedAt: now, ...(to === 'declined' ? { declineReason: reason || null } : {}) })
      .where(eq(agentProposals.id, id));
    await writeActivity(tx, {
      entityType: 'agent_proposal', entityId: id, action: to, actorId: actor.userId, actorType: actor.actorType,
      diff: { tool: row.tool, agentUserId: row.agentUserId, taskId: row.taskId, ...(to === 'declined' && reason ? { reason } : {}) },
    });
    return { row: { ...row, status: to, decidedBy: actor.userId, decidedAt: now }, refused: null };
  });
  if (outcome.refused) {
    const [current] = await toViews(actor, [await loadProposal(id)]);
    throw err.conflict(outcome.refused === 'expired' ? 'This proposal has expired' : 'This proposal was already decided', current);
  }
  return outcome.row;
}

/** R8: an expiry is a decision too, the system's. */
async function writeExpired(tx: Parameters<typeof writeActivity>[0], row: Pick<ProposalRow, 'id' | 'tool' | 'agentUserId' | 'taskId'>): Promise<void> {
  await writeActivity(tx, {
    entityType: 'agent_proposal', entityId: row.id, action: 'expired', actorId: null, actorType: 'system',
    diff: { tool: row.tool, agentUserId: row.agentUserId, taskId: row.taskId },
  });
}

/** Text of a tool result, as the agent would have read it. */
function resultText(res: unknown): string {
  const content = (res as { content?: unknown }).content;
  if (!Array.isArray(content)) return JSON.stringify(res);
  return content.map((b: any) => (b?.type === 'text' ? String(b.text) : `[${b?.type ?? 'content'}]`)).join('\n');
}

/**
 * Runs one call of the catalog as the approver: a token of theirs for five
 * minutes, the same buildServer an MCP client gets (no confirm policy: the
 * person is the confirmation), over an in-memory transport. The token is
 * revoked as soon as the call returns.
 */
async function runAsApprover(actor: Actor, proposalId: string, tool: string, args: Record<string, unknown>): Promise<{ ok: boolean; text: string }> {
  const { db } = getDb();
  const [me] = await db.select({ roleId: users.roleId }).from(users).where(eq(users.id, actor.userId));
  if (!me) throw err.notFound('User not found');
  const raw = `ordi_${generateToken(24)}`;
  const tokenId = ulid();
  await db.insert(apiTokens).values({
    id: tokenId, userId: actor.userId, name: `approved proposal ${proposalId}`, hash: sha256(raw), prefix: raw.slice(0, 12),
    scopes: [...(await loadRolePermissions(me.roleId))], readOnly: actor.readOnly,
    purpose: 'approval', confirmPolicy: 'none', expiresAt: new Date(Date.now() + APPROVAL_TOKEN_MS),
  });
  const server = buildServer(new OrdiClient({ baseUrl: `http://localhost:${env.port}`, token: raw, publicUrl: env.appUrl }));
  const client = new Client({ name: 'ordi-approval', version: '1.0.0' });
  try {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const res = await client.callTool({ name: tool, arguments: args });
    return { ok: res.isError !== true, text: resultText(res) };
  } catch (e) {
    return { ok: false, text: e instanceof Error ? e.message : String(e) };
  } finally {
    await db.update(apiTokens).set({ revokedAt: new Date() }).where(eq(apiTokens.id, tokenId));
    await client.close().catch(() => {});
    await server.close().catch(() => {});
  }
}

async function projectOf(taskId: string | null): Promise<string | null> {
  if (!taskId) return null;
  const [t] = await getDb().db.select({ projectId: tasks.projectId }).from(tasks).where(eq(tasks.id, taskId));
  return t?.projectId ?? null;
}

export async function approveProposal(actor: Actor, id: string): Promise<ProposalView> {
  const row = await decide(actor, id, 'approved');
  const outcome = await runAsApprover(actor, id, row.tool, row.arguments as Record<string, unknown>);
  const text = outcome.text.length > RESULT_MAX ? `${outcome.text.slice(0, RESULT_MAX)}…` : outcome.text;
  const { db } = getDb();
  await db.transaction(async (tx) => {
    // Still `approved`: a sweep that gave up on it meanwhile has said so already.
    const done = await tx.update(agentProposals)
      .set({ ...(outcome.ok ? { result: text } : { status: 'failed', error: text }), executedAt: new Date() })
      .where(and(eq(agentProposals.id, id), eq(agentProposals.status, 'approved'))).returning({ id: agentProposals.id });
    if (!done.length) return;
    await writeActivity(tx, {
      entityType: 'agent_proposal', entityId: id, action: outcome.ok ? 'executed' : 'failed', actorId: actor.userId, actorType: actor.actorType,
      diff: { tool: row.tool, agentUserId: row.agentUserId, taskId: row.taskId },
    });
  });
  if (row.runId) await recordRunEvent(row.runId, 'log', { message: `Proposal ${id} (${row.tool}) was approved and ${outcome.ok ? 'ran' : 'failed'}.` }).catch(() => {});
  broadcastProposal(row, await projectOf(row.taskId));
  return getProposal(actor, id);
}

export async function declineProposal(actor: Actor, id: string, reason?: string): Promise<ProposalView> {
  const row = await decide(actor, id, 'declined', reason);
  if (row.runId) await recordRunEvent(row.runId, 'log', { message: `Proposal ${id} (${row.tool}) was declined.` }).catch(() => {});
  broadcastProposal(row, await projectOf(row.taskId));
  return getProposal(actor, id);
}

/**
 * The hourly clean-up:
 * - pending proposals past their expiry are marked expired (reads already
 *   treat them so), each with its activity line;
 * - an approved call whose outcome was never recorded 15 minutes on lost its
 *   process mid-way: it is failed, outcome unknown, since it may have run;
 * - approval tokens a day past their end are deleted.
 */
export async function sweepAgentProposals(now = new Date()): Promise<{ expired: number; outcomeUnknown: number; tokensDeleted: number }> {
  const { db } = getDb();
  const expired = await db.transaction(async (tx) => {
    const rows = await tx.update(agentProposals).set({ status: 'expired' })
      .where(and(eq(agentProposals.status, 'pending'), lte(agentProposals.expiresAt, now)))
      .returning({ id: agentProposals.id, tool: agentProposals.tool, agentUserId: agentProposals.agentUserId, taskId: agentProposals.taskId });
    for (const row of rows) await writeExpired(tx, row);
    return rows.length;
  });
  const outcomeUnknown = await db.transaction(async (tx) => {
    const rows = await tx.update(agentProposals).set({ status: 'failed', error: OUTCOME_UNKNOWN })
      .where(and(eq(agentProposals.status, 'approved'), isNull(agentProposals.executedAt), lt(agentProposals.decidedAt, new Date(now.getTime() - OUTCOME_LOST_MS))))
      .returning({ id: agentProposals.id, tool: agentProposals.tool, agentUserId: agentProposals.agentUserId, taskId: agentProposals.taskId });
    for (const row of rows) {
      await writeActivity(tx, {
        entityType: 'agent_proposal', entityId: row.id, action: 'failed', actorId: null, actorType: 'system',
        diff: { tool: row.tool, agentUserId: row.agentUserId, taskId: row.taskId, error: OUTCOME_UNKNOWN },
      });
    }
    return rows.length;
  });
  const before = new Date(now.getTime() - APPROVAL_TOKEN_KEEP_MS);
  const tokens = await db.delete(apiTokens)
    .where(and(eq(apiTokens.purpose, 'approval'), or(lt(apiTokens.revokedAt, before), lt(apiTokens.expiresAt, before))))
    .returning({ id: apiTokens.id });
  return { expired, outcomeUnknown, tokensDeleted: tokens.length };
}
