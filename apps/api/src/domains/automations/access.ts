/**
 * Who may do what with an automation (PRD §16.4). Every route and every
 * proposal asks here; nothing about it is left to the MCP package.
 *
 * An automation runs later, alone, with the whole access of whoever it runs
 * as: a personal one with its owner's, a team one with its agent's. So the
 * question is always whether the caller already has that access. Reading,
 * switching off, deleting and Run now take the page's own permissions
 * (`assistant.use` for a personal one, `agents.manage` for a team one).
 * Creating, changing and trying one take more:
 *
 * - A person: from a signed-in session, through an approved proposal, or with
 *   a token that holds all of their role. A narrower token would widen itself.
 * - A person's own agent: never by itself. What it wants saved waits for its
 *   owner, whatever its "Ask before irreversible actions" says
 *   (agents/proposals.ts), and a dry run, whose result is read with the
 *   owner's access, it does not get.
 *   A list of scopes on the automation would not do instead. A run as the
 *   owner also has the owner's ranks: an admin of their projects, an editor
 *   of their spaces, which buildPersonalAgentAccess takes from their agent.
 *   And it has the owner's connectors.
 * - A team agent: only for team automations that run as itself. It adds
 *   nothing to what it has, so its own setting decides whether it asks first.
 *
 * A run nobody is behind only reads. That is a run an automation started, and
 * a task run that one of those started in turn (agent_runs.origin_run_id): a
 * personal automation writes as its owner, so by assigning a task it does
 * start an agent. And it is a follow-up ordi sent an agent back to its pull
 * request with, after a review or a failed build, whatever led to those. Such a run is often started by text from outside. A
 * standing instruction has to come from somebody who asked for one, and this
 * way no chain of automations builds itself. It stores no proposal either.
 *
 * A turn held in a messenger has none of it, reads included
 * (MCP_AUTOMATION_TOOLS).
 */
import { getDb, schema, eq, and, asc } from '@ordi/db';
import type { Permission } from '@ordi/shared';
import type { Actor } from '../../context';
import { err } from '../../lib/errors';
import { loadRolePermissions } from '../../core/rbac';
import { seesPayroll } from '../finance/payroll';
import { agentsManagers, type Person } from '../agents/people';
import { isFollowUp, type RunRow } from '../agents/runs';

const { agentAutomations, agentProfiles, agentRuns, externalAgents, users } = schema;

type Identity = Pick<typeof agentAutomations.$inferSelect, 'runAs' | 'agentUserId'>;

export interface Caller {
  actor: Actor;
  kind: 'person' | 'personal_agent' | 'team_agent';
  /** Whose personal automations are theirs: a person's own agent works with its owner's. */
  personId: string;
  /** It holds all of its role: what it saves gains nothing by running later. */
  wholeRole: boolean;
  /** The run the token was made for. */
  run: RunRow | null;
  /** Nobody is behind the run: it only reads. */
  unattended: boolean;
}

const ORIGINS_MAX = 20;

/**
 * Whether no person asked for the run: an automation started it, itself or
 * through the runs that queued it, or it is a follow-up that took one of the
 * pull request's rounds, which one a person sends does not. A conversation's
 * run has a person in it.
 */
async function startedByNobody(run: RunRow): Promise<boolean> {
  let at: RunRow | undefined = run;
  for (let i = 0; i < ORIGINS_MAX && at; i++) {
    if (at.subject === 'automation' || (isFollowUp(at) && at.round !== null)) return true;
    if (at.subject === 'conversation' || !at.originRunId) return false;
    [at] = await getDb().db.select().from(agentRuns).where(eq(agentRuns.id, at.originRunId));
  }
  // An origin that cannot be read is not taken for a person.
  return true;
}

export async function callerOf(actor: Actor): Promise<Caller> {
  const kind = actor.agentKind === 'personal' ? 'personal_agent' : actor.actorType === 'user' ? 'person' : 'team_agent';
  const [run] = actor.runId ? await getDb().db.select().from(agentRuns).where(eq(agentRuns.id, actor.runId)) : [];
  // An approver's token is minted by ordi with what their role holds at that moment.
  const theirs = actor.tokenScopes === null || actor.tokenPurpose === 'approval';
  const wholeRole = !actor.readOnly && kind !== 'personal_agent'
    && (theirs || [...await loadRolePermissions(actor.roleId)].every((p) => actor.access.permissions.has(p)));
  return {
    actor, kind, personId: kind === 'personal_agent' ? actor.ownerUserId! : actor.userId, wholeRole, run: run ?? null,
    unattended: !!actor.runId && (!run || await startedByNobody(run)),
  };
}

/** The caller already has whatever a personal automation of theirs would run with, and may read what one found. */
export const covers = (c: Caller): boolean => c.kind === 'person' && c.wholeRole;

const runsAsCaller = (c: Caller, row: Identity): boolean => c.kind === 'team_agent' && row.runAs === 'agent' && row.agentUserId === c.actor.userId;

/**
 * Whether the automation reads payroll that this connection's person may not
 * (`finance.read_costs`, PRD §11.9): what it found could quote an amount no
 * finance tool would show them.
 */
async function payrollBeyond(c: Caller, row: Identity): Promise<boolean> {
  if (c.actor.tokenScopes === null || seesPayroll(c.actor) || !row.agentUserId) return false;
  const [agent] = await getDb().db.select({ roleId: users.roleId }).from(users).where(eq(users.id, row.agentUserId));
  return !!agent && (await loadRolePermissions(agent.roleId)).has('finance.read_costs');
}

/** A run's report and log were made with the automation's access: they are for whoever has it, and for the agent that ran. */
export const mayReadReports = async (c: Caller, row: Identity): Promise<boolean> => runsAsCaller(c, row) || (covers(c) && !(await payrollBeyond(c, row)));

/** In place of what mayReadReports keeps back. */
export const REPORT_WITHHELD = 'What this run wrote is not shown here: it was made with access this connection does not have. The person can read it in ordi, under Automations.';

export function assertNotMessenger(c: Caller): void {
  if (c.actor.restriction) throw err.forbidden('Automations are not available in a messenger; the person sees to them in ordi');
}

/** Anything but reading. */
export function assertAttended(c: Caller): void {
  assertNotMessenger(c);
  if (c.unattended) {
    throw err.forbidden('This run was started by an automation, or by ordi itself, so it may read automations and nothing else: it works without a person, and a standing instruction has to come from somebody who asks for one. Leave it out and say so in the report');
  }
}

const RIGHTS: Partial<Record<Permission, { needs: string; label: string }>> = {
  'assistant.use': { needs: 'A personal automation runs through the assistant', label: 'Use the ordi assistant' },
  'agents.manage': { needs: 'A team automation is for whoever manages agents', label: 'Manage agents' },
};

export function assertRight(c: Caller, permission: 'assistant.use' | 'agents.manage'): void {
  if (c.actor.access.permissions.has(permission)) return;
  const { needs, label } = RIGHTS[permission]!;
  const how = c.kind === 'personal_agent' ? `you do not have "${label}" (${permission}). Your owner can allow it on your card, in ordi under Profile → Connections`
    : c.actor.tokenScopes === null ? 'your role does not allow it' : `this token does not have "${label}" (${permission})`;
  throw err.forbidden(`${needs}, and ${how}`, permission);
}

/** A team agent touches only what runs as itself: never what would run as a person, or with another agent's role. */
export function assertOwnAgent(c: Caller, row: Identity): void {
  if (c.kind !== 'team_agent' || runsAsCaller(c, row)) return;
  throw err.forbidden(`You are a team agent: only a team automation that runs as you (runAs "${c.actor.userId}") is yours to create, change, switch, run, try or delete. This one runs as ${row.runAs === 'me' ? 'a person' : 'another agent'}`);
}

/** Why a person's own agent never saves one by itself; its proposal says the same. */
export const OWNER_APPROVES = 'An automation runs later with all of your owner\'s access or an agent\'s, which is more than you have, so your owner approves it first, whatever your settings.';

/** Creating one, or changing what one does. */
export function assertMaySave(c: Caller): void {
  assertAttended(c);
  if (c.kind === 'personal_agent') {
    throw err.forbidden(`${OWNER_APPROVES} Call create_automation or update_automation on ordi's MCP server: it asks them`);
  }
  if (!c.wholeRole) {
    throw err.forbidden(c.kind === 'person'
      ? 'This token has less access than you have, and the automation would run with all of it. Do it in ordi, or with a token that holds your whole role'
      : 'This token has less access than your role, and the automation would run with all of it');
  }
}

/** A dry run reads with the automation's whole access and shows what it found. Whose it may be is assertOwnAgent's. */
export function assertMayTry(c: Caller): void {
  assertNotMessenger(c);
  if (covers(c) || (c.kind === 'team_agent' && c.wholeRole)) return;
  throw err.forbidden(`Trying an automation shows what it reads, and it reads with access ${c.kind === 'personal_agent' ? 'you do' : 'this token does'} not have. The person can press "Try it" in ordi, under Automations`);
}

/** The same once it is known what is tried. */
export async function assertMayTryAs(c: Caller, row: Identity): Promise<void> {
  if (await payrollBeyond(c, row)) {
    throw err.forbidden('This agent may read what people are paid, and you may not (finance.read_costs), so what it finds is not shown here');
  }
}

/* ─────────────────────────── People ─────────────────────────── */

/**
 * The person a team agent's own automation belongs to, whose Inbox gets its
 * reports: whoever asked for the run, else whoever set the agent up, else the
 * longest-standing one who manages agents. Each only while active and holding
 * `agents.manage`, for without it they could neither see nor stop it.
 */
export async function personBehind(c: Caller): Promise<string> {
  const { db } = getDb();
  const agent = c.actor.userId;
  const [profile] = await db.select({ createdBy: agentProfiles.createdBy }).from(agentProfiles).where(eq(agentProfiles.userId, agent));
  const [external] = await db.select({ ownerUserId: externalAgents.ownerUserId }).from(externalAgents).where(eq(externalAgents.userId, agent));
  const managers = (await agentsManagers()).map((u) => u.id);
  const person = [c.run?.requestedBy, profile?.createdBy, external?.ownerUserId].find((id) => id && managers.includes(id)) ?? managers[0];
  if (!person) throw err.domain('Nobody active in this workspace manages agents, so there is no one this automation could belong to');
  return person;
}

/** The team agents an automation of this caller's may run as: on Claude Code (R13), and for an agent itself alone. */
export async function agentsToRunAs(c: Caller): Promise<Person[]> {
  if (!c.actor.access.permissions.has('agents.manage')) return [];
  return getDb().db.select({ id: users.id, name: users.name }).from(users).innerJoin(agentProfiles, eq(agentProfiles.userId, users.id))
    .where(and(eq(users.isActive, true), eq(agentProfiles.enabled, true), eq(agentProfiles.runtime, 'claude_code'), c.kind === 'team_agent' ? eq(users.id, c.actor.userId) : undefined))
    .orderBy(asc(users.name), asc(users.id));
}
