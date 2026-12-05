/**
 * A person chooses how times of day are written – their language's habit,
 * a 24-hour clock or a 12-hour one – and the choice comes back with /me,
 * like the date format next to it.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { resetDb, seedRolesAndUsers, reqAs, json } from './helpers';

let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;

beforeAll(async () => {
  await resetDb();
  users = await seedRolesAndUsers();
});

describe('the time format in the profile', () => {
  it('follows the language until someone picks a clock', async () => {
    const member = reqAs(users.member!.cookie);
    expect((await json(member.get('/me'))).user.timeFormat).toBe('auto');
  });

  it('keeps the clock a person picks', async () => {
    const member = reqAs(users.member!.cookie);
    expect((await member.patch('/me', { timeFormat: '24h' })).status).toBe(200);
    expect((await json(member.get('/me'))).user.timeFormat).toBe('24h');
    // Saving something else leaves it as it was.
    expect((await member.patch('/me', { dateFormat: 'dd.MM.yyyy' })).status).toBe(200);
    expect((await json(member.get('/me'))).user).toMatchObject({ timeFormat: '24h', dateFormat: 'dd.MM.yyyy' });
  });

  it('refuses a clock it does not know', async () => {
    const member = reqAs(users.member!.cookie);
    expect((await member.patch('/me', { timeFormat: 'am-pm' })).status).toBe(400);
  });
});
