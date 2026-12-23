/**
 * What the GitHub App lacks of what ordi uses (plan 2026-12-24-001, R8, AE8):
 * an app from before ordi read the results of checks, an installation that
 * has not approved, and GitHub not answering.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { getDb, schema } from '@ordi/db';
import { ulid } from 'ulid';
import { app, resetDb, seedRolesAndUsers, reqAs, json } from './helpers';
import { storeGithubAppConfig, invalidateRuntimeConfig } from '../lib/runtime-config';
import { appSettingsUrl, forgetGithubAppAccess } from '../domains/integrations/github-app-access';

const { privateKey: PEM } = generateKeyPairSync('rsa', {
  modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const APP = { appId: '4242', slug: 'ordi-test', privateKey: PEM as string, webhookSecret: 'app-hook-secret', htmlUrl: 'https://github.com/apps/ordi-test' };
const OLD = { permissions: { contents: 'write', metadata: 'read', pull_requests: 'write' }, events: ['push', 'pull_request'] };
const NEW = { permissions: { ...OLD.permissions, checks: 'read', actions: 'write' }, events: [...OLD.events, 'check_suite'] };
const LACKS = { permissions: [{ name: 'checks', access: 'read' }, { name: 'actions', access: 'read' }], events: ['check_suite'] };

let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;
const access = async (query = '') => json(reqAs(users.owner!.cookie).get(`/integrations/github-app/access${query}`));

function fakeGithub(answers: { app: unknown; installation: unknown }) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
    calls.push(String(url));
    const body = String(url).endsWith('/app') ? answers.app : answers.installation;
    return body === null ? new Response('down', { status: 503 }) : Response.json(body);
  }));
  return calls;
}
const installation = (grants: object) => ({ id: 90001, account: { login: 'kdnx' }, html_url: 'https://github.com/organizations/kdnx/settings/installations/90001', ...grants });

beforeAll(async () => {
  await resetDb();
  users = await seedRolesAndUsers();
  await storeGithubAppConfig(APP);
  await getDb().db.insert(schema.gitConnections).values([
    { id: ulid(), provider: 'github', installationId: '90001', accountLogin: 'kdnx' },
    { id: ulid(), provider: 'github', installationId: '90002', accountLogin: 'gone', status: 'revoked' },
  ]);
});
beforeEach(() => forgetGithubAppAccess());
afterEach(() => { vi.unstubAllGlobals(); invalidateRuntimeConfig(); });

describe('the GitHub App\'s access', () => {
  it('an app from before names what to add and where, and each account that has to approve; asked once in a while', async () => {
    const calls = fakeGithub({ app: { slug: 'ordi-renamed', owner: { login: 'kdnx', type: 'Organization' }, ...OLD }, installation: installation(OLD) });
    const expected = {
      app: { ...LACKS, settingsUrl: 'https://github.com/organizations/kdnx/settings/apps/ordi-renamed/permissions' },
      installations: [{ ...LACKS, id: '90001', account: 'kdnx', url: 'https://github.com/organizations/kdnx/settings/installations/90001' }],
    };
    expect(await access()).toEqual(expected);
    expect(await access()).toEqual(expected);
    expect(calls).toEqual(['https://api.github.com/app', 'https://api.github.com/app/installations/90001']);
    await access('?refresh=1');
    expect(calls).toHaveLength(4);
  });

  it('once the app asks, only the accounts that have not approved are left; then nothing', async () => {
    fakeGithub({ app: { owner: { login: 'dev', type: 'User' }, ...NEW }, installation: installation(OLD) });
    expect(await access()).toMatchObject({ app: null, installations: [{ account: 'kdnx' }] });
    // The approval arrives as a webhook, and the page follows at once.
    fakeGithub({ app: { owner: { login: 'dev', type: 'User' }, ...NEW }, installation: installation(NEW) });
    const body = JSON.stringify({ action: 'new_permissions_accepted', installation: { id: 90001, account: { login: 'kdnx' } } });
    await app.request('/api/v1/integrations/git/github/webhook', {
      method: 'POST', body,
      headers: { 'x-github-event': 'installation', 'x-github-delivery': 'approved-1', 'x-hub-signature-256': `sha256=${createHmac('sha256', APP.webhookSecret).update(body).digest('hex')}` },
    });
    expect(await access()).toEqual({ app: null, installations: [] });
  });

  it('GitHub not answering breaks nothing and says nothing', async () => {
    fakeGithub({ app: null, installation: null });
    const res = await reqAs(users.owner!.cookie).get('/integrations/github-app/access');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ app: null, installations: [] });
  });

  it('the settings page of an app is under its owner, a person or an organization', () => {
    expect(appSettingsUrl(APP, { owner: { login: 'dev', type: 'User' } })).toBe('https://github.com/settings/apps/ordi-test/permissions');
    expect(appSettingsUrl({ ...APP, htmlUrl: 'https://git.corp.test/github-apps/ordi-test' }, { owner: { login: 'team', type: 'Organization' } }))
      .toBe('https://git.corp.test/organizations/team/settings/apps/ordi-test/permissions');
    expect(appSettingsUrl(APP, {})).toBe(APP.htmlUrl);
  });

  it('is for those who manage integrations', async () => {
    expect((await reqAs(users.member!.cookie).get('/integrations/github-app/access')).status).toBe(403);
  });
});
