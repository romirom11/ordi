/**
 * Skills (plan 2026-12-24-003, R23): an instruction saved under a name.
 *
 * A skill is its owner's. Shared, everyone who may use the assistant reads
 * and runs it, each with their own access; only its owner edits it, and its
 * owner or a holder of agents.manage deletes it. It stays when its owner
 * leaves. A private one does not exist for anybody else, whatever their role,
 * and takes `assistant.use` from its owner too: agents.manage alone looks
 * after the shared ones.
 *
 * A skill works with all the rights of whoever runs it, whoever wrote it. So
 * nobody runs a version they have not read: somebody else's, the first time
 * and again once it changed, and one's own that a token wrote, which may hold
 * far less than its person does. They read it and agree (confirmSkill); saving
 * it in ordi, or approving the proposal that shows its text, is reading it.
 * Until then nothing runs it, and a token is not told what a colleague's says.
 * One's own it may read, to go on editing it; an agent run's token may not,
 * for reading is how a run carries a skill out.
 *
 * A person's own agent works with its owner's skills, when the owner gave it
 * `assistant.use`.
 */
import { getDb, schema, eq, and, or, asc, inArray, sql } from '@ordi/db';
import { ulid } from 'ulid';
import {
  MCP_TOOLS, buildSkillDraftRules, buildSkillDraftTask, parseSkillDraft,
  type McpToolMeta, type SkillDraftEntry, type SkillDraftView, type SkillInput, type SkillPatch, type SkillRefusal, type SkillView,
} from '@ordi/shared';
import type { Actor } from '../../context';
import { err } from '../../lib/errors';
import { writeActivity } from '../../core/activity';
import { conversationForSkill, startTextTurn, stopTextTurn, textTurn, type TextTurnView } from './service';

const { assistantSkills: skills, assistantSkillConsents: consents, agentRunEvents, users } = schema;

type SkillRow = typeof skills.$inferSelect;

/** Whose skills the caller works with: their own, or for a person's own agent its owner's. */
function personOf(actor: Actor): string {
  return actor.agentKind === 'personal' && actor.ownerUserId ? actor.ownerUserId : actor.userId;
}

interface Found { skill: SkillRow; name: string; isActive: boolean; agreedTo: number | null }

function view(actor: Actor, { skill: row, name, isActive, agreedTo }: Found): SkillView {
  const mine = row.ownerId === personOf(actor);
  const needsConfirm = agreedTo !== row.version;
  // What an approved call answers goes back to the run that proposed it, so its token is told no more than the run's.
  const forRun = !!actor.runId || actor.tokenPurpose === 'approval' || actor.tokenPurpose === 'suggestion';
  const withheld = needsConfirm && actor.tokenScopes !== null && (!mine || forRun);
  return {
    id: row.id, name: row.name, description: row.description, shared: row.shared,
    instruction: withheld ? '' : row.instruction,
    owner: { id: row.ownerId, name, active: isActive },
    mine, needsConfirm, canEdit: mine, canDelete: mine || (row.shared && actor.access.permissions.has('agents.manage')),
    createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(), version: row.version,
  };
}

/** The skills the caller reaches, their own first, then the shared ones, by name. */
async function reachable(actor: Actor, id?: string): Promise<Found[]> {
  const me = personOf(actor);
  const own = actor.access.permissions.has('assistant.use') ? eq(skills.ownerId, me) : undefined;
  return getDb().db.select({ skill: skills, name: users.name, isActive: users.isActive, agreedTo: consents.skillVersion }).from(skills)
    .innerJoin(users, eq(users.id, skills.ownerId))
    .leftJoin(consents, and(eq(consents.skillId, skills.id), eq(consents.userId, me)))
    .where(and(or(own, eq(skills.shared, true)), id ? eq(skills.id, id) : undefined))
    .orderBy(sql`(${skills.ownerId} = ${me}) desc`, sql`lower(${skills.name})`, asc(skills.id));
}

export const listSkills = async (actor: Actor): Promise<SkillView[]> => (await reachable(actor)).map((f) => view(actor, f));

async function load(actor: Actor, id: string): Promise<{ row: SkillRow; view: SkillView }> {
  const [found] = await reachable(actor, id);
  if (!found) throw err.notFound('Skill not found');
  return { row: found.skill, view: view(actor, found) };
}

export const getSkill = async (actor: Actor, id: string): Promise<SkillView> => (await load(actor, id)).view;

const refused = (reason: SkillRefusal, message: string) => err.conflict(message, { reason });

type Tx = Parameters<Parameters<ReturnType<typeof getDb>['db']['transaction']>[0]>[0];

const agree = (tx: Tx | ReturnType<typeof getDb>['db'], userId: string, skillId: string, skillVersion: number) =>
  tx.insert(consents).values({ userId, skillId, skillVersion }).onConflictDoUpdate({ target: [consents.userId, consents.skillId], set: { skillVersion } });

/**
 * Whether what this request writes was in front of the person: a signed-in
 * session's, or the call of a proposal they approved, whose token ordi mints
 * itself (run-as-person.ts). Any other token writes on its own.
 */
const readByPerson = (actor: Actor): boolean => actor.tokenScopes === null || actor.tokenPurpose === 'approval';

/** The person has read the skill, in this version, and agrees to run it with their own rights. */
export async function confirmSkill(actor: Actor, id: string, version: number): Promise<SkillView> {
  const { row, view: current } = await load(actor, id);
  if (row.version !== version) throw refused('skill_changed', `"${row.name}" was changed meanwhile. Read it again before you run it`);
  if (current.needsConfirm) await agree(getDb().db, actor.userId, id, version);
  return getSkill(actor, id);
}

/** The skill a message runs: exactly the version that was picked, and only once it was read. */
export async function skillToRun(actor: Actor, id: string, version: number): Promise<SkillView> {
  const skill = await getSkill(actor, id);
  if (skill.version !== version) throw refused('skill_changed', `"${skill.name}" was changed since you picked it. Pick it again to run it as it is now`);
  if (skill.needsConfirm) {
    throw refused('skill_unconfirmed', skill.mine ? `"${skill.name}" was changed through a connected app. Read what it says before you run it` : `Read what "${skill.name}" by ${skill.owner.name} says before you run it`);
  }
  return skill;
}

/**
 * The version a proposed change or deletion of a skill is about: the one there
 * is as the proposal is made. Approved after an edit, it is refused instead of
 * undoing it. `personId`: whose skills the proposing agent works with.
 */
export async function skillVersionNow(personId: string, id: string): Promise<number> {
  const [row] = await getDb().db.select({ version: skills.version }).from(skills)
    .where(and(eq(skills.id, id), or(eq(skills.ownerId, personId), eq(skills.shared, true))));
  if (!row) throw err.notFound('Skill not found');
  return row.version;
}

/**
 * The activity log is read workspace-wide: a private skill leaves only that
 * it is one, a shared one what everybody's assistant is told to do.
 */
function snapshot(row: Pick<SkillRow, 'name' | 'description' | 'instruction' | 'shared'>) {
  return row.shared ? { name: row.name, description: row.description, instruction: row.instruction, shared: true } : { shared: false };
}

/** Its owner already has a skill by that name. */
async function nameTaken<T>(write: () => Promise<T>, name: string): Promise<T> {
  try {
    return await write();
  } catch (e) {
    if ((e as { code?: string }).code === '23505') throw err.validation(`You already have a skill called "${name}"`, { name: 'taken' });
    throw e;
  }
}

export async function createSkill(actor: Actor, input: SkillInput): Promise<SkillView> {
  if (actor.actorType !== 'user' && actor.agentKind !== 'personal') throw err.forbidden('Only a person, or an agent of theirs, saves a skill');
  const values = { id: ulid(), ownerId: personOf(actor), ...input };
  await nameTaken(() => getDb().db.transaction(async (tx) => {
    const [made] = await tx.insert(skills).values(values).returning({ version: skills.version });
    if (readByPerson(actor)) await agree(tx, values.ownerId, values.id, made!.version);
    await writeActivity(tx, { entityType: 'assistant_skill', entityId: values.id, action: 'created', actorId: actor.userId, actorType: actor.actorType, after: snapshot(values) });
  }), input.name);
  return getSkill(actor, values.id);
}

export async function updateSkill(actor: Actor, id: string, patch: SkillPatch): Promise<SkillView> {
  const { row, view: current } = await load(actor, id);
  if (!current.canEdit) throw err.forbidden(`Only ${current.owner.name} can edit this skill`);
  const { version, ...set } = patch;
  if (version !== row.version) throw err.conflict('The skill changed meanwhile', current);
  const after = { ...row, ...Object.fromEntries(Object.entries(set).filter(([, v]) => v !== undefined)) } as SkillRow;
  await nameTaken(() => getDb().db.transaction(async (tx) => {
    const updated = await tx.update(skills).set({ name: after.name, description: after.description, instruction: after.instruction, shared: after.shared })
      .where(and(eq(skills.id, id), eq(skills.version, version))).returning({ version: skills.version });
    if (!updated.length) throw err.conflict('The skill changed meanwhile', null);
    // A new name, or sharing it, shows nobody the text: read before, it stays read; not read, it still has to be.
    if (readByPerson(actor) && (set.instruction !== undefined || !current.needsConfirm)) await agree(tx, row.ownerId, id, updated[0]!.version);
    const action = after.shared === row.shared ? 'updated' : after.shared ? 'shared' : 'unshared';
    await writeActivity(tx, { entityType: 'assistant_skill', entityId: id, action, actorId: actor.userId, actorType: actor.actorType, before: snapshot(row), after: snapshot(after) });
  }), after.name);
  return getSkill(actor, id);
}

export async function deleteSkill(actor: Actor, id: string, version?: number): Promise<void> {
  const { row, view: current } = await load(actor, id);
  if (!current.canDelete) throw err.forbidden(`Only ${current.owner.name}, or someone who manages agents, can delete this skill`);
  await getDb().db.transaction(async (tx) => {
    const gone = await tx.delete(skills).where(and(eq(skills.id, id), version === undefined ? undefined : eq(skills.version, version))).returning({ id: skills.id });
    if (!gone.length) throw err.conflict('The skill changed meanwhile', current);
    await writeActivity(tx, { entityType: 'assistant_skill', entityId: id, action: 'deleted', actorId: actor.userId, actorType: actor.actorType, before: snapshot(row) });
  });
}

/* ─────────────────────────── A draft from a conversation ─────────────────────────── */

function draftView(t: TextTurnView): SkillDraftView {
  const draft = t.status === 'ready' ? parseSkillDraft(t.text) : null;
  if (t.status === 'ready' && !draft) return { id: t.id, status: 'failed', draft: null, error: 'The answer was empty' };
  return { id: t.id, status: t.status, draft, error: t.error };
}

/** The titles of the tools each run called, each once, in the order they were first used. */
async function toolsUsed(runIds: string[]): Promise<Map<string, string[]>> {
  const used = new Map<string, string[]>();
  if (!runIds.length) return used;
  const calls = await getDb().db.select({ runId: agentRunEvents.runId, name: sql<string>`${agentRunEvents.payload}->>'name'` }).from(agentRunEvents)
    .where(and(inArray(agentRunEvents.runId, runIds), eq(agentRunEvents.type, 'tool_use'))).orderBy(asc(agentRunEvents.runId), asc(agentRunEvents.seq));
  for (const c of calls) {
    const title = (MCP_TOOLS as Record<string, McpToolMeta>)[String(c.name).replace(/^mcp__ordi__/, '')]?.title;
    const list = used.get(c.runId) ?? [];
    if (title && !list.includes(title)) used.set(c.runId, [...list, title]);
  }
  return used;
}

/**
 * A skill drafted from the person's own conversation: a text turn of the
 * assistant, with no tools, counted like any other. It saves nothing: the
 * person reads the draft, changes it and saves it.
 */
export async function draftSkill(actor: Actor, conversationId: string): Promise<SkillDraftView> {
  const { title, messages } = await conversationForSkill(actor, conversationId);
  const did = await toolsUsed(messages.flatMap((m) => (m.role === 'assistant' && m.runId ? [m.runId] : [])));
  const entries: SkillDraftEntry[] = messages.map((m) => ({ role: m.role, text: m.text, ...(m.role === 'assistant' && m.runId ? { did: did.get(m.runId) } : {}) }));
  if (!entries.some((e) => e.role === 'assistant')) throw err.validation('There is no answer in this conversation yet to make a skill from');
  return draftView(await startTextTurn(actor, {
    prompt: buildSkillDraftTask({ entries }), systemAppend: buildSkillDraftRules({ locale: actor.locale }), title: `Skill: ${title}`,
  }));
}

export const skillDraft = async (actor: Actor, id: string): Promise<SkillDraftView> => draftView(await textTurn(actor, id));
export const stopSkillDraft = async (actor: Actor, id: string): Promise<SkillDraftView> => draftView(await stopTextTurn(actor, id));
