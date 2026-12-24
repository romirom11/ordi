/**
 * Projects a person pinned: their own order, on the server so it follows them
 * across devices, and quiet about a project that is closed to them now.
 */
import { beforeAll, expect, it } from 'vitest';
import { resetDb, seedRolesAndUsers, reqAs, json } from './helpers';
import { broadcaster, type SSEMessage } from '../core/events';

let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;
let owner: ReturnType<typeof reqAs>;
let member: ReturnType<typeof reqAs>;
const id: Record<string, string> = {};

const pins = async (as: ReturnType<typeof reqAs>): Promise<string[]> => (await json(as.get('/projects'))).data
  .filter((p: any) => p.pinned !== null).sort((a: any, b: any) => a.pinned - b.pinned).map((p: any) => p.key);
const pin = (as: ReturnType<typeof reqAs>, key: string, position?: number) => as.post(`/projects/${id[key]}/pin`, { position });

beforeAll(async () => {
  await resetDb();
  users = await seedRolesAndUsers();
  owner = reqAs(users.owner!.cookie);
  member = reqAs(users.member!.cookie);
  const typeId = (await json(owner.post('/project-types', { name: 'Delivery', revenueSource: 'none' }))).id;
  for (const key of ['ONE', 'TWO', 'SIX', 'TEN']) id[key] = (await json(owner.post('/projects', { name: key, key, projectTypeId: typeId }))).id;
});

it('keeps the order the person gives them, theirs alone', async () => {
  const frames: SSEMessage[] = [];
  const stop = broadcaster.subscribe((m) => { if (m.event === 'project.pins_changed') frames.push(m); });
  for (const key of ['ONE', 'TWO', 'SIX']) expect((await pin(member, key)).status).toBe(200);
  stop();
  expect(frames.map((f) => f.userScope)).toEqual(Array(3).fill([users.member!.userId]));
  expect(await pins(member)).toEqual(['ONE', 'TWO', 'SIX']);
  expect(await json(pin(member, 'SIX', 0))).toEqual({ projectId: id.SIX, pinned: 0 });
  expect(await json(pin(member, 'SIX', 1))).toEqual({ projectId: id.SIX, pinned: 1 });
  // Pinned again, it stays where it is; a place past the end is the end.
  expect(await json(pin(member, 'ONE'))).toEqual({ projectId: id.ONE, pinned: 0 });
  expect(await json(pin(member, 'ONE', 99))).toEqual({ projectId: id.ONE, pinned: 2 });
  expect(await pins(member)).toEqual(['SIX', 'TWO', 'ONE']);
  expect(await pins(owner)).toEqual([]);
});

it('leaves out a project closed to the person, and moving the others keeps its place for the day it opens again', async () => {
  await owner.patch(`/projects/${id.TWO}`, { visibility: 'private' });
  expect(await pins(member)).toEqual(['SIX', 'ONE']);
  expect((await pin(member, 'TWO')).status).toBe(404);
  await pin(member, 'TEN', 1);
  expect(await pins(member)).toEqual(['SIX', 'TEN', 'ONE']);
  await owner.patch(`/projects/${id.TWO}`, { visibility: 'workspace' });
  expect(await pins(member)).toEqual(['SIX', 'TWO', 'TEN', 'ONE']);
});

it('takes a pin off, once or twice, and a deleted project\'s pin is gone from the menu', async () => {
  for (let i = 0; i < 2; i += 1) expect(await json(member.del(`/projects/${id.SIX}/pin`))).toEqual({ projectId: id.SIX, pinned: null });
  await owner.del(`/projects/${id.TEN}`);
  expect(await pins(member)).toEqual(['TWO', 'ONE']);
});

it('does not bring back a pin taken off while another device moves the pins', async () => {
  for (let i = 0; i < 5; i += 1) {
    await pin(member, 'SIX', 0);
    const [moved, off] = await Promise.all([pin(member, 'ONE', i % 2), member.del(`/projects/${id.SIX}/pin`)]);
    expect([moved.status, off.status]).toEqual([200, 200]);
    expect((await pins(member)).sort()).toEqual(['ONE', 'TWO']);
  }
});
