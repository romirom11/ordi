import { expect, it } from 'vitest';
import { navProjects, repinned, returnPath, sectionOf, visited, type NavProject } from './projectNav';

const project = (id: string, pinned: number | null = null, status = 'active'): NavProject => ({ id, key: id.toUpperCase(), name: id, status, pinned });

it('shows the pins in their order and the latest other projects, leaving out what the person cannot open', () => {
  const projects = [project('a'), project('b', 1), project('c', 0), project('d'), project('e', null, 'archived'), project('f'), project('g')];
  const { pinned, recent } = navProjects(projects, ['gone', 'e', 'b', 'd', 'a', 'f', 'g'].map((id) => ({ id })));
  expect(pinned.map((p) => p.id)).toEqual(['c', 'b']);
  expect(recent.map((p) => p.id)).toEqual(['d', 'a', 'f']);
});

it('puts a project visited for the first time on top, and leaves one already on show where it is', () => {
  const list = [{ id: 'a', at: 3 }, { id: 'b', at: 2 }];
  const shown = { pinned: ['p'], recent: ['a', 'b'] };
  expect(visited(list, 'd', 'plan', shown, 9)).toEqual([{ id: 'd', section: 'plan', at: 9 }, ...list]);
  expect(visited(list, 'b', 'tasks', shown, 9)).toEqual([{ id: 'a', at: 3 }, { id: 'b', section: 'tasks', at: 9 }]);
});

it('makes room for a new one by dropping the project left alone the longest, not the last row', () => {
  const recent = (list: Array<{ id: string }>) => list.slice(0, 3).map((v) => v.id);
  let list = [{ id: 'a', at: 3 }, { id: 'b', at: 2 }, { id: 'c', at: 1 }, { id: 'old', at: 0 }] as ReturnType<typeof visited>;
  list = visited(list, 'c', null, { pinned: [], recent: recent(list) }, 9);
  expect(recent(list)).toEqual(['a', 'b', 'c']);
  list = visited(list, 'd', null, { pinned: [], recent: recent(list) }, 10);
  expect(list.map((v) => v.id)).toEqual(['d', 'a', 'c', 'b', 'old']);
});

it('goes back to the section the person left, the first time to the tasks', () => {
  expect(returnPath('a', [])).toBe('/projects/a?section=tasks');
  // A task opened inside it does not change where they were.
  const visits = visited([{ id: 'a', section: 'plan' }], 'a', sectionOf('/projects/a/tasks/t1', null), { pinned: [], recent: [] });
  expect(returnPath('a', visits)).toBe('/projects/a?section=plan');
  expect(returnPath('a', [{ id: 'a', section: 'overview' }])).toBe('/projects/a');
});

it('reads the section from the address', () => {
  expect(sectionOf('/projects/a', null)).toBe('overview');
  expect(sectionOf('/projects/a', 'cycles')).toBe('plan');
  expect(sectionOf('/projects/a', 'settings')).toBeNull();
});

it('moves a pin, adds one at the end and takes one off', () => {
  const pins = (list: NavProject[]) => navProjects(list, []).pinned.map((p) => p.id);
  const list = [project('a', 0), project('b', 1), project('c', 2), project('d')];
  expect(pins(repinned(list, 'c', 0))).toEqual(['c', 'a', 'b']);
  expect(pins(repinned(list, 'd', list.length))).toEqual(['a', 'b', 'c', 'd']);
  expect(pins(repinned(list, 'a', null))).toEqual(['b', 'c']);
});
