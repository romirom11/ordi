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
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { buildServer, type ConfirmPolicy, type ProposedCall, type StoredProposal } from '@ordi/mcp/server';
import { OrdiClient } from '@ordi/mcp/client';
import { getDb, schema, eq, and, desc, sql, inArray, lte, lt, isNull, or, asc } from '@ordi/db';
import { ulid } from 'ulid';
import { AGENT_PROPOSAL_TTL_DAYS, ASSISTANT_CLIENT_LABEL, MCP_PINNED_UPSERT_TOOLS, type AgentProposalStatus } from '@ordi/shared';
import type { Actor } from '../../context';
import { err } from '../../lib/errors';
import { generateToken, sha256 } from '../../lib/crypto';
import { writeActivity } from '../../core/activity';
import { broadcaster } from '../../core/events';
import { loadRolePermissions } from '../../core/rbac';
import { accessibleProjectIds, assertProject } from '../../core/access';
import { activeRunSecrets, scrubDeep, stillCarriesSecret } from '../../core/agent-write-scrub';
import { MARKER_WRITE_REFUSAL } from '../../core/agent-run-reads';
import { PASTED_SECRET_MARKER } from './pasted-secrets';
import { env } from '../../env';
import { recordRunEvent } from './run-events';
import { agentActor } from './run-service';
import { describeProposal, readerScope, type ProposalTarget, type ReaderScope } from './proposal-summary';
import { personalAgentAsking } from './external';
import { assistantHooks } from './assistant-hooks';

const { agentProposals, agentRuns, agentProfiles, apiTokens, users, tasks, projects, externalAgents, rolePermissions } = schema;

type ProposalRow = typeof agentProposals.$inferSelect;
type TokenRow = typeof apiTokens.$inferSelect;

/**
 * The subject of a proposal a person's own agent made outside any run: it
 * waits on the agent's owner, and only they read or decide it.
 */
const PERSONAL_AGENT_SUBJECT = 'personal_agent';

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

type Person = { id: string; name: string };

/** The active people among the ids, in the order given; agents never decide. */
async function activePeople(ids: (string | null | undefined)[]): Promise<Person[]> {
  const wanted = [...new Set(ids.filter((id): id is string => !!id))];
  if (!wanted.length) return [];
  const { db } = getDb();
  const rows = await db.select({ id: users.id, name: users.name }).from(users)
    .where(and(inArray(users.id, wanted), eq(users.isActive, true), eq(users.actorType, 'user')));
  return wanted.map((id) => rows.find((r) => r.id === id)).filter((r): r is Person => !!r);
}

/** Every active person holding agents.manage, the longest-standing first. */
async function agentsManagers(): Promise<Person[]> {
  const { db } = getDb();
  return db.select({ id: users.id, name: users.name }).from(users)
    .innerJoin(rolePermissions, and(eq(rolePermissions.roleId, users.roleId), eq(rolePermissions.permission, 'agents.manage')))
    .where(and(eq(users.isActive, true), eq(users.actorType, 'user')))
    .orderBy(asc(users.createdAt), asc(users.id));
}

/** Whether the person can open the project now; any project-less subject passes. */
async function canOpen(userId: string, projectId: string | null): Promise<boolean> {
  if (!projectId) return true;
  return (await accessibleProjectIds(await agentActor(userId), { fresh: true })).includes(projectId);
}

/**
 * Who decides: the person who asked the run for the work (assigned the task,
 * wrote the comment), else the task's reporter, else its creator, else the
 * person who set the agent up (or owns it, for a personal agent), else the
 * longest-standing holder of agents.manage – the first of them who can open
 * the run's project, since one who cannot could never decide. Null only
 * when nobody can.
 */
async function waitingOnFor(agentUserId: string, run: typeof agentRuns.$inferSelect | null): Promise<Person | null> {
  const { db } = getDb();
  // A conversation's proposal is its person's alone (ORD-47): nobody else decides it.
  if (run?.subject === 'conversation') return (await activePeople([run.requestedBy]))[0] ?? null;
  const [task] = run?.taskId
    ? await db.select({ reporterId: tasks.reporterId, createdBy: tasks.createdBy }).from(tasks).where(eq(tasks.id, run.taskId))
    : [];
  const [profile] = await db.select({ createdBy: agentProfiles.createdBy }).from(agentProfiles).where(eq(agentProfiles.userId, agentUserId));
  const [ext] = await db.select({ ownerUserId: externalAgents.ownerUserId }).from(externalAgents).where(eq(externalAgents.userId, agentUserId));
  const named = await activePeople([run?.requestedBy, task?.reporterId, task?.createdBy, profile?.createdBy, ext?.ownerUserId]);
  for (const person of [...named, ...await agentsManagers()]) {
    if (await canOpen(person.id, run?.projectId ?? null)) return person;
  }
  return null;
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
  // Nor the mark a run reads in place of a pasted secret (ORD-74): approved,
  // the call would store it over the real value.
  if (token.purpose === 'run' && JSON.stringify(args).includes(PASTED_SECRET_MARKER)) throw new Error(MARKER_WRITE_REFUSAL);
  // A person's own agent asks its owner and nobody else: the proposal is
  // theirs alone, as an assistant conversation's is.
  const personal = run ? null : await personalAgentAsking(token.userId);
  const waitingOn = personal
    ? (await activePeople([personal.ownerUserId]))[0] ?? null
    : await waitingOnFor(token.userId, run ?? null);
  // A proposal nobody can decide would only wait out its week: say so now.
  if (!waitingOn) throw new Error('Nobody in this workspace can approve this action (no active person who can open this project asked for the work or holds agents.manage). Do not try it again; tell the person it needs someone who can approve it.');
  const id = ulid();
  const row = {
    id, runId: run?.id ?? null, agentUserId: token.userId,
    subject: run?.subject ?? (personal ? PERSONAL_AGENT_SUBJECT : null), taskId: run?.taskId ?? null, conversationId: run?.conversationId ?? null, automationId: run?.automationId ?? null,
    tool: call.tool, arguments: args, targetId: call.target ?? null, waitingOn: waitingOn.id,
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
 * A proposal made in an assistant conversation is as private as the
 * conversation (ORD-47): only its person reads or decides it, and only from
 * a signed-in session – not agents.manage, not a narrower token of theirs.
 */
function ownConversationProposal(actor: Actor, row: Pick<ProposalRow, 'waitingOn'>): boolean {
  return actor.actorType === 'user' && actor.tokenScopes === null && row.waitingOn === actor.userId;
}

/**
 * A proposal only its person reads or decides: an assistant conversation's,
 * a personal automation's (ORD-48) – that run is its owner's own assistant
 * turn, so the proposal waits on the person whose token made it – or one
 * from a person's own agent, which waits on its owner.
 */
function personsOwnProposal(row: Pick<ProposalRow, 'conversationId' | 'subject' | 'agentUserId' | 'waitingOn'>): boolean {
  return Boolean(row.conversationId) || (row.subject === 'automation' && row.agentUserId === row.waitingOn)
    || row.subject === PERSONAL_AGENT_SUBJECT;
}

/**
 * Who may decide: a signed-in person, the one it waits on or a holder of
 * agents.manage, who can open the task it is on. A conversation's: its person only.
 */
function mayDecide(actor: Actor, row: ProposalRow, taskReadable: boolean): boolean {
  if (actor.actorType !== 'user') return false;
  if (personsOwnProposal(row)) return ownConversationProposal(actor, row);
  if (row.taskId && !taskReadable) return false;
  return row.waitingOn === actor.userId || actor.access.permissions.has('agents.manage');
}

async function toViews(actor: Actor, rows: ProposalRow[]): Promise<ProposalView[]> {
  if (!rows.length) return [];
  const { db } = getDb();
  const people = [...new Set(rows.flatMap((r) => [r.agentUserId, r.waitingOn, r.decidedBy]).filter((id): id is string => !!id))];
  const found = await db.select({ id: users.id, name: users.name, actorType: users.actorType }).from(users).where(inArray(users.id, people));
  const names = new Map(found.map((u) => [u.id, u.name]));
  const persons = new Set(found.filter((u) => u.actorType === 'user').map((u) => u.id));
  const person = (id: string | null) => (id ? { id, name: names.get(id) ?? '' } : null);
  const now = new Date();
  // One reach per read, whatever the number of cards and the records they name.
  const scope = readerScope(actor);
  const views: ProposalView[] = [];
  for (const row of rows) {
    const task = await readableTask(scope, row.taskId);
    const described = await describeProposal(actor, row.tool, row.arguments as Record<string, unknown>, scope, row.targetId);
    const status = effectiveStatus(row, now);
    const mine = row.decidedBy === actor.userId;
    views.push({
      id: row.id, status, tool: row.tool, title: described.title, summary: described.summary, target: described.target,
      arguments: described.visible ? row.arguments as Record<string, unknown> : null,
      // A conversation's proposal is the ordi assistant's, made with the person's own token; so is a personal automation's.
      agent: row.subject === 'conversation' || (row.subject === 'automation' && persons.has(row.agentUserId))
        ? { id: row.agentUserId, name: ASSISTANT_CLIENT_LABEL } : person(row.agentUserId)!, runId: row.runId, subject: row.subject, taskId: task ? row.taskId : null, task,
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

type Reader = Pick<ReturnType<typeof getDb>['db'], 'select'>;

/**
 * A proposal on a task the reader cannot open does not exist for them; one
 * on no task, for anyone but its decider. Reads through `reader` only, with
 * the projects the reader can open loaded beforehand: inside a transaction
 * holding a row lock it takes no other connection, so decisions at once
 * cannot exhaust the pool waiting on each other.
 */
async function assertReadableVia(reader: Reader, actor: Actor, row: ProposalRow, projectIds: readonly string[]): Promise<void> {
  if (personsOwnProposal(row)) {
    if (!ownConversationProposal(actor, row)) throw err.notFound('Proposal not found');
    return;
  }
  if (row.taskId) {
    const [t] = await reader.select({ projectId: tasks.projectId }).from(tasks).where(and(eq(tasks.id, row.taskId), isNull(tasks.deletedAt)));
    if (!t || !projectIds.includes(t.projectId)) throw err.notFound('Proposal not found');
    return;
  }
  if (row.waitingOn !== actor.userId && !actor.access.permissions.has('agents.manage')) throw err.notFound('Proposal not found');
}

async function assertReadable(actor: Actor, row: ProposalRow): Promise<void> {
  await assertReadableVia(getDb().db, actor, row, await accessibleProjectIds(actor));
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
 * The proposals made in one conversation, oldest first: the panel's cards.
 * The caller has checked the conversation is the reader's own.
 */
export async function listConversationProposals(actor: Actor, conversationId: string, limit = 100): Promise<ProposalView[]> {
  const rows = await getDb().db.select().from(agentProposals).where(eq(agentProposals.conversationId, conversationId))
    .orderBy(asc(agentProposals.createdAt)).limit(limit);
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
  // A conversation's proposals, a personal automation's and a personal agent's are for its person's signed-in session only.
  const conversations = actor.tokenScopes === null ? sql`true`
    : and(
      isNull(agentProposals.conversationId),
      sql`not coalesce(${agentProposals.subject} = 'automation' and ${agentProposals.agentUserId} = ${agentProposals.waitingOn}, false)`,
      sql`${agentProposals.subject} is distinct from ${PERSONAL_AGENT_SUBJECT}`,
    );
  return and(eq(agentProposals.waitingOn, actor.userId), eq(agentProposals.status, 'pending'), sql`${agentProposals.expiresAt} > now()`, onReadableTask, conversations);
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
  // Loaded before the lock is taken: inside the transaction every read goes through it.
  const projectIds = await accessibleProjectIds(actor);
  const outcome = await db.transaction(async (tx) => {
    const [row] = await tx.select().from(agentProposals).where(eq(agentProposals.id, id)).for('update');
    if (!row) throw err.notFound('Proposal not found');
    await assertReadableVia(tx, actor, row, projectIds);
    if (!mayDecide(actor, row, true)) throw err.forbidden('This proposal waits on someone else');
    if (row.status === 'pending' && row.expiresAt <= new Date()) {
      await tx.update(agentProposals).set({ status: 'expired' }).where(eq(agentProposals.id, id));
      await writeExpired(tx, row);
      return { row, refused: 'expired' as const };
    }
    if (row.status === 'expired') return { row, refused: 'expired' as const };
    if (row.status !== 'pending') return { row, refused: 'decided' as const };
    const now = new Date();
    await tx.update(agentProposals).set({ status: to, decidedBy: actor.userId, decidedAt: now, ...(to === 'declined' ? { declineReason: reason || null } : {}) })
      .where(eq(agentProposals.id, id));
    await writeActivity(tx, {
      entityType: 'agent_proposal', entityId: id, action: to, actorId: actor.userId, actorType: actor.actorType,
      // A conversation's or a personal automation's decline reason stays with its person, out of the audit trail.
      diff: { tool: row.tool, agentUserId: row.agentUserId, taskId: row.taskId, ...(to === 'declined' && reason && !personsOwnProposal(row) ? { reason } : {}) },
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

type Outcome = { ok: boolean; text: string; unknown?: true };

/** The outcome a tools/call answer carries: its result, or the protocol error. */
function outcomeOf(answer: { result?: unknown; error?: { message?: string } }): Outcome {
  if (answer.error) return { ok: false, text: answer.error.message ?? 'The call failed' };
  const result = answer.result as { isError?: boolean } | undefined;
  return { ok: result?.isError !== true, text: resultText(result ?? {}) };
}

/**
 * Runs one call of the catalog as the approver: a token of theirs, the same
 * buildServer an MCP client gets (no confirm policy: the person is the
 * confirmation), over an in-memory transport. A proposed upsert_task or
 * upsert_content is pinned to the record its key found, so the tool itself
 * refuses once the key names another one – in the same lookup it writes by.
 *
 * A call that does not answer within the timeout has an unknown outcome: it
 * may still be running. Its token is revoked only once the handler has
 * answered – and that late answer is handed to `late`, to replace the
 * unknown with what happened – or once the token has expired anyway.
 */
async function runAsApprover(
  actor: Actor,
  proposal: Pick<ProposalRow, 'id' | 'tool' | 'arguments' | 'targetId'>,
  late: (outcome: Outcome) => Promise<void>,
): Promise<Outcome> {
  const { db } = getDb();
  const args = proposal.arguments as Record<string, unknown>;
  const [me] = await db.select({ roleId: users.roleId }).from(users).where(eq(users.id, actor.userId));
  if (!me) throw err.notFound('User not found');
  const timeout = approvalTimeoutMs;
  const raw = `ordi_${generateToken(24)}`;
  const tokenId = ulid();
  const expiresAt = new Date(Date.now() + timeout + APPROVAL_TOKEN_MARGIN_MS);
  await db.insert(apiTokens).values({
    id: tokenId, userId: actor.userId, name: `approved proposal ${proposal.id}`, hash: sha256(raw), prefix: raw.slice(0, 12),
    scopes: [...(await loadRolePermissions(me.roleId))], readOnly: actor.readOnly,
    purpose: 'approval', confirmPolicy: 'none', expiresAt,
  });
  const revoke = () => db.update(apiTokens).set({ revokedAt: new Date() }).where(eq(apiTokens.id, tokenId)).then(() => {}, () => {});
  const api = new OrdiClient({ baseUrl: `http://localhost:${env.port}`, token: raw, publicUrl: env.appUrl });
  const server = buildServer(api, (MCP_PINNED_UPSERT_TOOLS as readonly string[]).includes(proposal.tool) ? { pinnedUpsertTarget: proposal.targetId } : {});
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
    const res = await client.callTool({ name: proposal.tool, arguments: args }, undefined, { timeout });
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
        if (answer) await late(outcomeOf(answer)).catch(() => {});
        await revoke();
        await close();
      });
    } else {
      await close();
      await revoke();
    }
  }
}

/**
 * A timed-out call answered after all: what it did replaces "outcome
 * unknown", unless the row has moved on since.
 */
async function recordLateOutcome(actor: Actor, row: ProposalRow, outcome: Outcome): Promise<void> {
  const text = outcome.text.length > RESULT_MAX ? `${outcome.text.slice(0, RESULT_MAX)}…` : outcome.text;
  const { db } = getDb();
  const changed = await db.transaction(async (tx) => {
    const done = await tx.update(agentProposals)
      .set(outcome.ok ? { status: 'approved', result: text, error: null, executedAt: new Date() } : { error: text, executedAt: new Date() })
      .where(and(eq(agentProposals.id, row.id), eq(agentProposals.status, 'failed'), eq(agentProposals.error, OUTCOME_UNKNOWN)))
      .returning({ id: agentProposals.id });
    if (!done.length) return false;
    await writeActivity(tx, {
      entityType: 'agent_proposal', entityId: row.id, action: outcome.ok ? 'executed' : 'failed', actorId: actor.userId, actorType: actor.actorType,
      diff: { tool: row.tool, agentUserId: row.agentUserId, taskId: row.taskId, late: true },
    });
    return true;
  });
  if (!changed) return;
  if (row.runId) await recordRunEvent(row.runId, 'log', { message: `Proposal ${row.id} (${row.tool}) answered late: it ${outcome.ok ? 'ran' : 'failed'}.` }).catch(() => {});
  broadcastProposal(row, await projectOf(row.taskId));
}

async function projectOf(taskId: string | null): Promise<string | null> {
  if (!taskId) return null;
  const [t] = await getDb().db.select({ projectId: tasks.projectId }).from(tasks).where(eq(tasks.id, taskId));
  return t?.projectId ?? null;
}

export async function approveProposal(actor: Actor, id: string): Promise<ProposalView> {
  const row = await decide(actor, id, 'approved');
  // Whatever stops the call before it runs is its outcome: the row never stays approved for the sweep to guess at.
  const outcome: Outcome = await runAsApprover(actor, row, (lateOutcome) => recordLateOutcome(actor, row, lateOutcome))
    .catch((e: unknown) => ({ ok: false, text: e instanceof Error ? e.message : String(e) }));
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
      diff: { tool: row.tool, agentUserId: row.agentUserId, taskId: row.taskId, ...(outcome.unknown ? { error: OUTCOME_UNKNOWN } : {}) },
    });
  });
  if (row.runId) await recordRunEvent(row.runId, 'log', { message: `Proposal ${id} (${row.tool}) was approved and ${outcome.ok ? 'ran' : outcome.unknown ? 'did not answer in time; it may or may not have run' : 'failed'}.` }).catch(() => {});
  broadcastProposal(row, await projectOf(row.taskId));
  await tellConversation(row);
  return getProposal(actor, id);
}

export async function declineProposal(actor: Actor, id: string, reason?: string): Promise<ProposalView> {
  const row = await decide(actor, id, 'declined', reason);
  if (row.runId) await recordRunEvent(row.runId, 'log', { message: `Proposal ${id} (${row.tool}) was declined.` }).catch(() => {});
  broadcastProposal(row, await projectOf(row.taskId));
  await tellConversation(row);
  return getProposal(actor, id);
}

/** R5: a conversation's proposal, once decided, is posted back as its next turn, so the assistant goes on from it. */
async function tellConversation(row: Pick<ProposalRow, 'id' | 'conversationId'>): Promise<void> {
  if (!row.conversationId) return;
  await assistantHooks()?.proposalDecided(row.id).catch(() => {});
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
