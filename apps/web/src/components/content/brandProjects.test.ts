import { describe, it, expect } from 'vitest';
import { brandProjects } from './brandProjects';

const projects = [
  { id: 'ws', name: 'Workspace', visibility: 'workspace' as const },
  { id: 'mine', name: 'Mine', visibility: 'private' as const },
  { id: 'led', name: 'Led', visibility: 'private' as const },
  { id: 'other', name: 'Other', visibility: 'private' as const },
];
const me = (permissions: string[], memberships: Array<[string, string]>, actorType: 'user' | 'agent' = 'user') => ({
  permissions, actorType, spaceMemberships: [],
  projectMemberships: memberships.map(([projectId, role]) => ({ projectId, role, canWriteTasks: true })),
});
const ids = (list: { id: string }[]) => list.map((p) => p.id);

describe('the projects a brand action is offered in', () => {
  it('creates in projects where the user is an effective member or admin, never where they only view', () => {
    // projects.read alone views a workspace project; membership rows decide the rest.
    const viewer = me(['projects.read'], [['mine', 'viewer'], ['led', 'member']]);
    expect(ids(brandProjects(viewer, projects, 'member'))).toEqual(['led']);
    expect(brandProjects(me(['projects.read'], [['mine', 'viewer']]), projects, 'member')).toEqual([]);
    // projects.write makes a workspace project the user's to write in.
    expect(ids(brandProjects(me(['projects.read', 'projects.write'], [['led', 'admin']]), projects, 'member'))).toEqual(['ws', 'led']);
  });

  it('moves only to projects where the user is admin', () => {
    const m = me(['projects.read'], [['mine', 'member'], ['led', 'admin']]);
    expect(ids(brandProjects(m, projects, 'admin'))).toEqual(['led']);
  });

  it('offers a guest and an agent nothing, whatever their memberships', () => {
    expect(brandProjects(me([], [['mine', 'admin']]), projects, 'member')).toEqual([]);
    expect(brandProjects(me(['projects.read'], [['mine', 'admin']], 'agent'), projects, 'member')).toEqual([]);
  });
});
