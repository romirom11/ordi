/**
 * A task given to an agent keeps a responsible person (PRD §8.5, plan
 * 2026-12-24-003 R25). There is no column for it: the person is the human
 * assignee beside the agent, so everything that reads assignees (My tasks,
 * filters, who a question goes to) already knows them.
 *
 * The rule, for a write that names an agent:
 * - named without a person, it leaves the people already on the task – handing
 *   work to an agent is not taking it away from them, and a client that
 *   repeats the same list changes nothing;
 * - with nobody beside the agent who is active and can open the project,
 *   whoever gave the task to the agent becomes responsible;
 * - a task an agent already had without a person stays that way: somebody took
 *   the person off, and nothing puts them back.
 * `agentOnly` on the write is how the person is taken off. A write that adds
 * and removes says so itself: everybody it does not remove stays, and whoever
 * it removes is not put back.
 */
import { getDb, schema, eq, and, asc, inArray, sql } from '@ordi/db';
import type { AgentRunStatus } from '@ordi/shared';
import type { Actor } from '../../context';
import { userCanOpenProject } from '../../core/access';

const { users, externalAgents, agentRuns, agentAutomations, agentProposals, taskAssignees, taskQuestions } = schema;

/**
 * The people an assignment by this actor may answer to, first choice first:
 * the person themselves; the owner of a personal agent or a team bot; for a
 * run, the owner of its automation or whoever asked for it.
 */
async function peopleBehind(actor: Actor): Promise<(string | null | undefined)[]> {
  if (actor.actorType === 'user') return [actor.userId];
  if (actor.ownerUserId) return [actor.ownerUserId];
  if (actor.actorType !== 'agent') return [];
  const { db } = getDb();
  if (actor.runId) {
    const [run] = await db.select({ requestedBy: agentRuns.requestedBy, ownerId: agentAutomations.ownerId })
      .from(agentRuns).leftJoin(agentAutomations, eq(agentAutomations.id, agentRuns.automationId))
      .where(eq(agentRuns.id, actor.runId));
    return [run?.ownerId, run?.requestedBy];
  }
  const [bot] = await db.select({ ownerUserId: externalAgents.ownerUserId })
    .from(externalAgents).where(eq(externalAgents.userId, actor.userId));
  return [bot?.ownerUserId];
}

/** What a write needs to know before its transaction; null when the rule has nothing to say. */
export interface Delegation {
  /** The assignees the write names, agents and people apart. */
  agents: string[];
  people: string[];
  /** Who becomes responsible for a task that has nobody; null when there is no such person. */
  giver: string | null;
  /** Whether a person can answer for the task: active, and able to open its project now. */
  canAnswer: (userId: string) => Promise<boolean>;
}

/**
 * Look at a write that sets `next` as the assignees: null unless it names an
 * agent. The giver must be able to answer for the task; behind an agent that
 * acts for nobody, the task's reporter is the next to ask – the reporter as
 * the write leaves them.
 */
export async function delegationOf(
  actor: Actor,
  task: { projectId: string; reporterId?: string | null },
  next: string[],
  agentOnly: boolean | undefined,
): Promise<Delegation | null> {
  if (agentOnly || !next.length) return null;
  const { db } = getDb();
  const rows = await db.select({ id: users.id, actorType: users.actorType }).from(users).where(inArray(users.id, next));
  const agents = rows.filter((r) => r.actorType === 'agent').map((r) => r.id);
  if (!agents.length) return null;
  const known = new Map<string, boolean>();
  const canAnswer = async (userId: string): Promise<boolean> => {
    if (!known.has(userId)) known.set(userId, await userCanOpenProject(userId, task.projectId));
    return known.get(userId)!;
  };
  let giver: string | null = null;
  for (const id of new Set([...await peopleBehind(actor), task.reporterId])) {
    if (!id) continue;
    const [user] = await db.select({ actorType: users.actorType }).from(users).where(eq(users.id, id));
    if (user?.actorType === 'user' && await canAnswer(id)) { giver = id; break; }
  }
  return { agents, people: rows.filter((r) => r.actorType === 'user').map((r) => r.id), giver, canAnswer };
}

/**
 * The people to keep or put on a task beside the agents of the write, read
 * inside its transaction. `inactive` is what the caller found under lock.
 * `removed` is for a write that adds and removes: whom it takes off.
 */
export async function responsibleBeside(
  tx: any,
  delegation: Delegation | null,
  current: string[],
  inactive: ReadonlySet<string>,
  removed?: string[],
): Promise<{ stay: string[]; giver: string | null }> {
  if (!delegation) return { stay: [], giver: null };
  const { agents, people, giver, canAnswer } = delegation;
  const rows: { id: string; actorType: string; isActive: boolean }[] = current.length
    ? await tx.select({ id: users.id, actorType: users.actorType, isActive: users.isActive }).from(users).where(inArray(users.id, current))
    : [];
  const stay = people.length && !removed ? [] : rows.filter((r) => r.actorType === 'user' && !removed?.includes(r.id)).map((r) => r.id);
  const none = { stay, giver: null };
  const beside = [...people, ...stay];
  // Only a task being given to an agent gets a giver, so an edit that repeats
  // the list, or takes the giver off by hand, does not put them back.
  if (!giver || inactive.has(giver) || current.includes(giver) || beside.includes(giver) || removed?.includes(giver)) return none;
  if (agents.every((id) => current.includes(id))) return none;
  // Somebody took the last person off before: an agent taking over from another does not undo it.
  if (!beside.length && rows.some((r) => r.actorType === 'agent' && r.isActive) && !rows.some((r) => r.actorType === 'user')) return none;
  // A person who has left the project stays where they are, but cannot answer for the task.
  for (const id of beside) if (!inactive.has(id) && await canAnswer(id)) return none;
  return { stay, giver };
}

/* ─────────────────── What the agents on a task are doing ─────────────────── */

export type AgentWorkState = 'working' | 'needs_input' | 'stopped' | 'done';

export interface TaskAgent {
  id: string;
  name: string;
  avatar: string | null;
  /** Null when ordi has not seen the agent start: it runs elsewhere, or was never started. */
  state: AgentWorkState | null;
  /** For `needs_input`: the person it waits on. */
  waitingOn: string | null;
}

const RUN_STATE: Record<AgentRunStatus, AgentWorkState> = {
  queued: 'working', claimed: 'working', running: 'working',
  needs_input: 'needs_input',
  waiting_quota: 'stopped', failed: 'stopped', cancelled: 'stopped',
  succeeded: 'done',
};

/**
 * The agents on each of these tasks with where their work stands: an open
 * question or a waiting approval first, else their latest run.
 */
export async function agentsOnTasks(taskIds: string[]): Promise<Map<string, TaskAgent[]>> {
  const out = new Map<string, TaskAgent[]>();
  if (!taskIds.length) return out;
  const { db } = getDb();
  const ids = [...new Set(taskIds)];
  const onTask = await db.select({ taskId: taskAssignees.taskId, id: users.id, name: users.name, avatar: users.avatar })
    .from(taskAssignees).innerJoin(users, eq(users.id, taskAssignees.userId))
    .where(and(inArray(taskAssignees.taskId, ids), eq(users.actorType, 'agent'), eq(users.isActive, true)))
    .orderBy(asc(users.name), asc(users.id));
  if (!onTask.length) return out;

  const delegated = [...new Set(onTask.map((r) => r.taskId))];
  const [runs, questions, proposals] = await Promise.all([
    db.selectDistinctOn([agentRuns.taskId, agentRuns.agentUserId], {
      taskId: agentRuns.taskId, agentId: agentRuns.agentUserId, status: agentRuns.status, requestedBy: agentRuns.requestedBy,
    }).from(agentRuns).where(inArray(agentRuns.taskId, delegated))
      .orderBy(agentRuns.taskId, agentRuns.agentUserId, sql`${agentRuns.createdAt} desc`, sql`${agentRuns.id} desc`),
    db.select({ taskId: taskQuestions.taskId, agentId: taskQuestions.askedBy, waitingOn: taskQuestions.addresseeId })
      .from(taskQuestions).where(and(inArray(taskQuestions.taskId, delegated), eq(taskQuestions.status, 'open'))),
    db.select({ taskId: agentProposals.taskId, agentId: agentProposals.agentUserId, waitingOn: agentProposals.waitingOn })
      .from(agentProposals)
      .where(and(inArray(agentProposals.taskId, delegated), eq(agentProposals.status, 'pending'), sql`${agentProposals.expiresAt} > now()`)),
  ]);
  const key = (taskId: string | null, agentId: string) => `${taskId}:${agentId}`;
  const run = new Map(runs.map((r) => [key(r.taskId, r.agentId), r]));
  // Two waiting at once: the question, which is answered on the task itself.
  const waiting = new Map([...proposals, ...questions].map((w) => [key(w.taskId, w.agentId), w.waitingOn]));

  for (const a of onTask) {
    const k = key(a.taskId, a.id);
    const last = run.get(k);
    const state = waiting.has(k) ? 'needs_input' : last ? RUN_STATE[last.status as AgentRunStatus] ?? null : null;
    const waitingOn = state === 'needs_input' ? waiting.get(k) ?? last?.requestedBy ?? null : null;
    out.set(a.taskId, [...(out.get(a.taskId) ?? []), { id: a.id, name: a.name, avatar: a.avatar, state, waitingOn }]);
  }
  return out;
}
