/**
 * The newest release is offered to the people who can update the server, and
 * to nobody on ordi cloud, where the tenant's admins cannot.
 */
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { resetDb, seedRolesAndUsers, reqAs, json } from './helpers';
import { SERVER_VERSION } from '../version';

let owner: ReturnType<typeof reqAs>;
let member: ReturnType<typeof reqAs>;

beforeAll(async () => {
  await resetDb();
  const users = await seedRolesAndUsers();
  owner = reqAs(users.owner!.cookie);
  member = reqAs(users.member!.cookie);
});

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('GET /settings/server-update', () => {
  it('says nothing on ordi cloud and does not ask GitHub', async () => {
    vi.stubEnv('ORDI_HOSTING', 'cloud');
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    expect(await json(owner.get('/settings/server-update'))).toEqual({ current: SERVER_VERSION, latest: null, releaseUrl: null });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('names the newest release to settings managers only', async () => {
    const releaseUrl = 'https://github.com/romirom11/ordi/releases/tag/v99.0.0';
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ tag_name: 'v99.0.0', html_url: releaseUrl, assets: [] })));
    expect(await json(owner.get('/settings/server-update'))).toEqual({ current: SERVER_VERSION, latest: '99.0.0', releaseUrl });
    expect((await member.get('/settings/server-update')).status).toBe(403);
  });
});
