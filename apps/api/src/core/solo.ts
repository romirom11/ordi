/**
 * Solo mode: the workspace presented for one person (PRD 14.7a). Presentation
 * only: it switches off the modules that need other people and tells the
 * clients to leave out team fields. Who may do what never depends on it.
 *
 * It ends by itself the moment a second person is let in, and only a person
 * switches it on: a team that shrinks to one stays a team until asked.
 */
import { getDb, schema, and, eq, gt, isNull } from '@ordi/db';
import { TEAM_MODULES } from '@ordi/shared';
import type { Actor } from '../context';
import { err } from '../lib/errors';
import { writeActivity } from './activity';
import { invalidateModuleCache } from './modules';

type Tx = any;
type Modules = Record<string, boolean>;

/** The row, locked: an invitation and a switch to solo cannot pass each other. */
async function lockSettings(tx: Tx): Promise<{ modules: Modules; soloMode: { modulesOff: string[] } | null } | undefined> {
  const [ws] = await tx.select({ modules: schema.workspaceSettings.modules, soloMode: schema.workspaceSettings.soloMode })
    .from(schema.workspaceSettings).where(eq(schema.workspaceSettings.id, 'workspace')).for('update');
  return ws;
}

const save = (tx: Tx, values: { modules: Modules; soloMode: { modulesOff: string[] } | null }) =>
  tx.update(schema.workspaceSettings).set(values).where(eq(schema.workspaceSettings.id, 'workspace'));

/** People (not agents) who can sign in. */
async function activePeople(db: Tx): Promise<string[]> {
  const rows = await db.select({ id: schema.users.id }).from(schema.users)
    .where(and(eq(schema.users.actorType, 'user'), eq(schema.users.isActive, true)));
  return rows.map((r: { id: string }) => r.id);
}

/**
 * Switch the presentation for one person on. `alsoOff` is what a new workspace
 * starts without; unlike the team modules it does not come back by itself.
 */
export async function enterSoloMode(tx: Tx, actor: Pick<Actor, 'userId' | 'actorType'>, alsoOff: readonly string[] = []): Promise<void> {
  const ws = await lockSettings(tx);
  if (!ws || ws.soloMode) return;
  // Invitations first: accepting one adds the person before it marks the
  // invitation, so whoever is mid-way is seen by one check or the other.
  const invites = await tx.select({ id: schema.invites.id }).from(schema.invites)
    .where(and(isNull(schema.invites.acceptedAt), gt(schema.invites.expiresAt, new Date())));
  if (invites.length) throw err.domain('Someone is invited to this workspace. Revoke the invitation first.');
  if ((await activePeople(tx)).length > 1) throw err.domain('More than one person works here. Solo mode is for a workspace with one person.');

  const modulesOff = TEAM_MODULES.filter((k) => ws.modules[k] !== false);
  const off = Object.fromEntries([...modulesOff, ...alsoOff].map((k) => [k, false]));
  await save(tx, { modules: { ...ws.modules, ...off }, soloMode: { modulesOff } });
  await writeActivity(tx, {
    entityType: 'workspace', entityId: 'workspace', action: 'solo_mode_on',
    actorId: actor.userId, actorType: actor.actorType, diff: { modulesOff },
  });
}

/** Back to a team: the modules solo mode switched off come back. Nothing to do for a team already. */
export async function leaveSoloMode(tx: Tx, actor: Pick<Actor, 'userId' | 'actorType'>): Promise<void> {
  const ws = await lockSettings(tx);
  if (!ws?.soloMode) return;
  const { modulesOff } = ws.soloMode;
  await save(tx, { modules: { ...ws.modules, ...Object.fromEntries(modulesOff.map((k) => [k, true])) }, soloMode: null });
  await writeActivity(tx, {
    entityType: 'workspace', entityId: 'workspace', action: 'solo_mode_off',
    actorId: actor.userId, actorType: actor.actorType, diff: { modulesOn: modulesOff },
  });
}

/** Run a change that may end solo mode, and drop the cached module switches once it is committed. */
export async function withSoloMode<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  const { db } = getDb();
  const result = await db.transaction(fn);
  invalidateModuleCache();
  return result;
}

/**
 * In solo mode, the one person everything belongs to; null for a team. A task
 * nobody was named for is theirs, since the clients do not ask.
 */
export async function soloPerson(): Promise<string | null> {
  const { db } = getDb();
  const [ws] = await db.select({ soloMode: schema.workspaceSettings.soloMode })
    .from(schema.workspaceSettings).where(eq(schema.workspaceSettings.id, 'workspace'));
  if (!ws?.soloMode) return null;
  const people = await activePeople(db);
  return people.length === 1 ? people[0]! : null;
}

/** Give new tasks nobody was named for to the one person of a solo workspace, unannounced. Nothing for a team. */
export async function giveToSoloPerson(tx: Tx, taskIds: string[]): Promise<void> {
  const userId = taskIds.length ? await soloPerson() : null;
  if (userId) await tx.insert(schema.taskAssignees).values(taskIds.map((taskId) => ({ taskId, userId }))).onConflictDoNothing();
}
