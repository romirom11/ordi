/**
 * The current user's effective role in a project – the membership row, or
 * what a workspace project grants their permissions – by the same function
 * the API authorizes with (projectAccessRank). Pure, for useProjectRole and
 * for pickers that list only the projects an action will be allowed in.
 */
import { projectAccessRank, type AccessContext, type MeResponse } from '@ordi/shared';

export type ProjectRole = 'admin' | 'member' | 'viewer' | null;
const ROLE_OF_RANK: ProjectRole[] = [null, 'viewer', 'member', 'admin'];
const RANK: Record<'viewer' | 'member' | 'admin', number> = { viewer: 1, member: 2, admin: 3 };

type Me = Pick<MeResponse, 'permissions' | 'projectMemberships' | 'spaceMemberships'>;

export function accessContextOf(me: Me): AccessContext {
  return {
    permissions: new Set(me.permissions),
    projectMemberships: new Map(me.projectMemberships.map((m) => [m.projectId, m.role as 'admin' | 'member' | 'viewer'])),
    spaceMemberships: new Map(me.spaceMemberships.map((m) => [m.spaceId, m.role as 'editor' | 'viewer'])),
  };
}

export function projectRoleOf(ctx: AccessContext, projectId: string, visibility: 'workspace' | 'private' | undefined): ProjectRole {
  return ROLE_OF_RANK[projectAccessRank(ctx, { visibility: visibility ?? 'private', projectId })] ?? null;
}

export interface ProjectOption { id: string; name: string; key?: string | null; visibility?: 'workspace' | 'private' }

/** The projects where the user holds at least `minRole`, in the order given. */
export function projectsWithRole<P extends ProjectOption>(me: Me, projects: readonly P[], minRole: 'viewer' | 'member' | 'admin'): P[] {
  const ctx = accessContextOf(me);
  return projects.filter((p) => {
    const role = projectRoleOf(ctx, p.id, p.visibility);
    return role !== null && RANK[role] >= RANK[minRole];
  });
}
