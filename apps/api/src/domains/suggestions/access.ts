/**
 * Who may have a suggestion: the same rule for giving one to somebody (many
 * people at once, off-request) and for showing it (the request's actor).
 */
import { schema, eq, and, inArray, isNull } from '@ordi/db';
import { projectAccessRank, type AccessContext } from '@ordi/shared';
import type { CheckReader } from './check';

const { users, rolePermissions, projectMembers, projects } = schema;

/** What a suggestion asks of its reader. */
export interface Needs {
  permissions: readonly string[];
  projectId: string | null;
  projectRole: string;
  /** Other projects it names, each to be at least readable. */
  alsoNames: readonly string[];
}

const RANK: Record<string, number> = { viewer: 1, member: 2, admin: 3 };

export type Visibilities = ReadonlyMap<string, 'workspace' | 'private'>;

/** Every project whose visibility decides whether somebody may have it. */
export const projectsOf = (needs: Needs): (string | null)[] => [needs.projectId, ...needs.alsoNames];

/** The live projects among the ids; a deleted one is missing, so nobody gets what belongs to it. */
export async function projectVisibilities(db: CheckReader, ids: readonly (string | null)[]): Promise<Visibilities> {
  const wanted = [...new Set(ids.filter((id): id is string => !!id))];
  if (!wanted.length) return new Map();
  const rows = await db.select({ id: projects.id, visibility: projects.visibility }).from(projects)
    .where(and(inArray(projects.id, wanted), isNull(projects.deletedAt)));
  return new Map(rows.map((r) => [r.id, r.visibility as 'workspace' | 'private']));
}

export function mayHave(access: AccessContext, needs: Needs, visibilities: Visibilities): boolean {
  if (!needs.permissions.every((p) => access.permissions.has(p))) return false;
  const opens = (projectId: string, rank: number): boolean => {
    const visibility = visibilities.get(projectId);
    return !!visibility && projectAccessRank(access, { visibility, projectId }) >= rank;
  };
  return (!needs.projectId || opens(needs.projectId, RANK[needs.projectRole] ?? 3)) && needs.alsoNames.every((id) => opens(id, RANK.viewer!));
}

/** The active people among the ids with their access now, in three queries however many they are. Agents never get suggestions (R8). */
export async function peopleAccess(db: CheckReader, ids: readonly (string | null | undefined)[]): Promise<Map<string, AccessContext>> {
  const wanted = [...new Set(ids.filter((id): id is string => !!id))];
  if (!wanted.length) return new Map();
  const found = await db.select({ id: users.id, roleId: users.roleId }).from(users)
    .where(and(inArray(users.id, wanted), eq(users.isActive, true), eq(users.actorType, 'user')));
  if (!found.length) return new Map();
  const permissions = new Map<string, Set<string>>();
  for (const r of await db.select().from(rolePermissions).where(inArray(rolePermissions.roleId, [...new Set(found.map((u) => u.roleId))]))) {
    permissions.set(r.roleId, (permissions.get(r.roleId) ?? new Set()).add(r.permission));
  }
  const memberships = new Map<string, AccessContext['projectMemberships']>();
  for (const m of await db.select({ userId: projectMembers.userId, projectId: projectMembers.projectId, role: projectMembers.role })
    .from(projectMembers).where(inArray(projectMembers.userId, found.map((u) => u.id)))) {
    memberships.set(m.userId, (memberships.get(m.userId) ?? new Map()).set(m.projectId, m.role as 'admin' | 'member' | 'viewer'));
  }
  return new Map(found.map((u) => [u.id, {
    permissions: permissions.get(u.roleId) ?? new Set<string>(),
    projectMemberships: memberships.get(u.id) ?? new Map(),
    spaceMemberships: new Map(),
  }]));
}
