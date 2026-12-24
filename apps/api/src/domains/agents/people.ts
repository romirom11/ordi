/** Who among the workspace's people answers for an agent: agents never do. */
import { getDb, schema, eq, and, asc, inArray } from '@ordi/db';

const { users, rolePermissions } = schema;

export type Person = { id: string; name: string };

/** The active people among the ids, in the order given. */
export async function activePeople(ids: (string | null | undefined)[]): Promise<Person[]> {
  const wanted = [...new Set(ids.filter((id): id is string => !!id))];
  if (!wanted.length) return [];
  const rows = await getDb().db.select({ id: users.id, name: users.name }).from(users)
    .where(and(inArray(users.id, wanted), eq(users.isActive, true), eq(users.actorType, 'user')));
  return wanted.map((id) => rows.find((r) => r.id === id)).filter((r): r is Person => !!r);
}

/** Every active person holding agents.manage, the longest-standing first. */
export async function agentsManagers(): Promise<Person[]> {
  return getDb().db.select({ id: users.id, name: users.name }).from(users)
    .innerJoin(rolePermissions, and(eq(rolePermissions.roleId, users.roleId), eq(rolePermissions.permission, 'agents.manage')))
    .where(and(eq(users.isActive, true), eq(users.actorType, 'user')))
    .orderBy(asc(users.createdAt), asc(users.id));
}
