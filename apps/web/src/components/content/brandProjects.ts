/**
 * The projects a brand action will be allowed in, so the page offers only
 * those (plan 2026-11-30-001, U1). The API's rule (content/access.ts): a
 * brand is created by a person who is not a guest, as a member or admin of
 * its project, and moved by one who is admin on both projects.
 */
import type { MeResponse } from '@ordi/shared';
import { projectsWithRole, type ProjectOption } from '../../lib/projectRoles';

type Me = Pick<MeResponse, 'permissions' | 'projectMemberships' | 'spaceMemberships' | 'actorType'>;

export function brandProjects<P extends ProjectOption>(me: Me, projects: readonly P[], minRole: 'member' | 'admin'): P[] {
  // A guest (no projects.read) and an agent change no brand.
  if (me.actorType !== 'user' || !me.permissions.includes('projects.read')) return [];
  return projectsWithRole(me, projects, minRole);
}
