/**
 * GitHub App integration: the manifest flow hands us the app credentials, an
 * `installation` webhook creates the connection and syncs repos with no manual
 * step, and regular push deliveries signed with the app-level secret drive the
 * same task-linking pipeline as legacy per-connection webhooks.
 */
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { generateKeyPairSync, createVerify, createHmac } from 'node:crypto';
import { getDb, schema, eq, and } from '@ordi/db';
import { app, resetDb, seedRolesAndUsers, reqAs, json } from './helpers';
import { buildAppJwt, githubAppSetupUrl, githubAppWebhookUrl } from '../domains/integrations/github-app';
import { normalizeApiUrl } from '../env';
import { storeGithubAppConfig, invalidateRuntimeConfig } from '../lib/runtime-config';

let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;

const { privateKey: PEM, publicKey: PUB } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

const APP = {
  appId: '4242',
  slug: 'ordi-test-app',
  privateKey: PEM as string,
  webhookSecret: 'app-hook-secret',
  htmlUrl: 'https://github.com/apps/ordi-test-app',
};

function signAppDelivery(body: string): string {
  return `sha256=${createHmac('sha256', APP.webhookSecret).update(body).digest('hex')}`;
}

function delivery(event: string, payload: unknown, id: string) {
  const body = JSON.stringify(payload);
  return app.request('/api/v1/integrations/git/github/webhook', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-github-event': event,
      'x-github-delivery': id,
      'x-hub-signature-256': signAppDelivery(body),
    },
    body,
  });
}

beforeAll(async () => {
  await resetDb();
  users = await seedRolesAndUsers();
  await storeGithubAppConfig(APP);
});

afterEach(() => {
  vi.unstubAllGlobals();
  invalidateRuntimeConfig();
});

describe('app JWT', () => {
  it('is a valid RS256 token with the app id as issuer', () => {
    const jwt = buildAppJwt(APP.appId, APP.privateKey, 1_700_000_000_000);
    const [header, payload, signature] = jwt.split('.');
    expect(JSON.parse(Buffer.from(header!, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT' });
    const claims = JSON.parse(Buffer.from(payload!, 'base64url').toString());
    expect(claims.iss).toBe(APP.appId);
    expect(claims.exp - claims.iat).toBe(600);
    const ok = createVerify('RSA-SHA256')
      .update(`${header}.${payload}`)
      .verify(PUB, Buffer.from(signature!, 'base64url'));
    expect(ok).toBe(true);
  });
});

describe('callback URLs', () => {
  // Deployments naturally write API_URL as "<origin>/api" (that is the path the
  // router forwards), and the builders append "/api/v1/..." – the two together
  // used to produce ".../api/api/v1/..." and 404 every GitHub redirect.
  it('normalises an API_URL that already points at the /api path', () => {
    expect(normalizeApiUrl('https://ordi.example.com/api')).toBe('https://ordi.example.com');
    expect(normalizeApiUrl('https://ordi.example.com/api/')).toBe('https://ordi.example.com');
    expect(normalizeApiUrl('https://ordi.example.com/')).toBe('https://ordi.example.com');
    expect(normalizeApiUrl('http://localhost:3000')).toBe('http://localhost:3000');
  });

  it('never doubles the /api segment', () => {
    for (const url of [githubAppSetupUrl(), githubAppWebhookUrl()]) {
      expect(url).not.toContain('/api/api/');
      expect(url.match(/\/api\//g)).toHaveLength(1);
    }
  });
});

describe('manifest flow', () => {
  it('returns a manifest with the webhook and setup URLs baked in', async () => {
    const owner = reqAs(users.owner!.cookie);
    const res = await json(owner.post('/integrations/github-app/manifest', {}));
    expect(res.actionUrl).toContain('https://github.com/settings/apps/new?state=');
    const manifest = JSON.parse(res.manifest);
    expect(manifest.hook_attributes.url).toContain('/api/v1/integrations/git/github/webhook');
    expect(manifest.redirect_url).toContain('/api/v1/integrations/github-app/setup');
    expect(manifest.default_events).toEqual(['push', 'pull_request', 'check_suite']);
    expect(manifest.default_permissions).toEqual({ contents: 'write', metadata: 'read', pull_requests: 'write', checks: 'read', actions: 'read' });
  });

  it('targets the organization form when one is given', async () => {
    const owner = reqAs(users.owner!.cookie);
    const res = await json(owner.post('/integrations/github-app/manifest', { organization: 'kdnx' }));
    expect(res.actionUrl).toContain('https://github.com/organizations/kdnx/settings/apps/new?state=');
  });

  it('requires integrations.manage', async () => {
    const guest = reqAs(users.guest!.cookie);
    expect((await guest.post('/integrations/github-app/manifest', {})).status).toBe(403);
  });

  // Desktop: the system browser opens launchUrl, which must post the same
  // manifest to GitHub without a session of its own.
  it('launch page posts the manifest to GitHub on a valid state, without a session', async () => {
    const owner = reqAs(users.owner!.cookie);
    const { launchUrl } = await json(owner.post('/integrations/github-app/manifest', { organization: 'kdnx' }));
    const url = new URL(launchUrl);
    expect(url.pathname).toBe('/api/v1/integrations/github-app/manifest/launch');
    const res = await app.request(`${url.pathname}${url.search}`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('action="https://github.com/organizations/kdnx/settings/apps/new?state=');
    const value = html.match(/name="manifest" value="([^"]*)"/)?.[1];
    const manifest = JSON.parse(value!.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
    expect(manifest.redirect_url).toContain('/api/v1/integrations/github-app/setup');
  });

  it('launch page refuses a forged state', async () => {
    const res = await app.request('/api/v1/integrations/github-app/manifest/launch?state=forged.sig');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toContain('githubApp=error');
  });

  it('setup callback rejects a forged state', async () => {
    const res = await app.request('/api/v1/integrations/github-app/setup?code=abc&state=forged.sig');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toContain('githubApp=error');
  });

  it('setup callback converts the code and stores the app credentials', async () => {
    const owner = reqAs(users.owner!.cookie);
    const { actionUrl } = await json(owner.post('/integrations/github-app/manifest', {}));
    const state = new URL(actionUrl).searchParams.get('state')!;

    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      expect(String(url)).toContain('/app-manifests/one-time-code/conversions');
      return new Response(JSON.stringify({
        id: 777, slug: 'converted-app', pem: PEM, webhook_secret: 'converted-secret',
        html_url: 'https://github.com/apps/converted-app',
      }), { status: 201 });
    }));
    const res = await app.request(
      `/api/v1/integrations/github-app/setup?code=one-time-code&state=${encodeURIComponent(state)}`,
    );
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toContain('githubApp=created');

    vi.unstubAllGlobals();
    invalidateRuntimeConfig();
    const owner2 = reqAs(users.owner!.cookie);
    const status = await json(owner2.get('/integrations/github-app/status'));
    expect(status).toMatchObject({
      configured: true,
      slug: 'converted-app',
      installUrl: 'https://github.com/apps/converted-app/installations/new',
      webhookUrl: githubAppWebhookUrl(),
    });
    // Restore the fixture app for the webhook tests below.
    await storeGithubAppConfig(APP);
  });
});

describe('installation webhooks', () => {
  it('installation created -> connection + repos appear with no manual step', async () => {
    const res = await delivery('installation', {
      action: 'created',
      installation: { id: 90001, account: { login: 'kdnx' } },
      repositories: [
        { id: 1, full_name: 'kdnx/site' },
        { id: 2, full_name: 'kdnx/api' },
      ],
    }, 'd-install-1');
    expect(res.status).toBe(200);

    const owner = reqAs(users.owner!.cookie);
    const conns = (await json(owner.get('/integrations/git/connections'))).data as any[];
    const conn = conns.find((c) => c.accountLogin === 'kdnx');
    expect(conn).toMatchObject({ provider: 'github', kind: 'app', status: 'connected' });
    const repos = (await json(owner.get(`/integrations/git/repositories?connectionId=${conn.id}`))).data as any[];
    expect(repos.map((r) => r.fullName).sort()).toEqual(['kdnx/api', 'kdnx/site']);
  });

  it('installation_repositories added -> new repo rows, idempotently', async () => {
    for (const id of ['d-repos-1', 'd-repos-2']) {
      const res = await delivery('installation_repositories', {
        action: 'added',
        installation: { id: 90001, account: { login: 'kdnx' } },
        repositories_added: [{ id: 3, full_name: 'kdnx/mobile' }],
      }, id);
      expect(res.status).toBe(200);
    }
    const { db } = getDb();
    const [conn] = await db.select().from(schema.gitConnections)
      .where(eq(schema.gitConnections.installationId, '90001'));
    const repos = await db.select().from(schema.gitRepositories)
      .where(eq(schema.gitRepositories.connectionId, conn!.id));
    expect(repos.filter((r) => r.fullName === 'kdnx/mobile')).toHaveLength(1);
  });

  it('a push signed with the app secret links tasks end to end', async () => {
    const owner = reqAs(users.owner!.cookie);
    const type = await json(owner.post('/project-types', { name: 'GH app test', revenueSource: 'none' }));
    const project = await json(owner.post('/projects', { name: 'App Flow', key: 'GHA', projectTypeId: type.id }));
    const task = await json(owner.post('/tasks', {
      projectId: project.id, title: 'Wire the app', priority: 'none', assigneeIds: [], labelIds: [],
    }));

    const { db } = getDb();
    const [conn] = await db.select().from(schema.gitConnections)
      .where(eq(schema.gitConnections.installationId, '90001'));
    const [repo] = await db.select().from(schema.gitRepositories)
      .where(eq(schema.gitRepositories.connectionId, conn!.id));
    await owner.post(`/projects/${project.id}/repositories`, { repositoryId: repo!.id });

    const res = await delivery('push', {
      ref: `refs/heads/feature/gha-${task.number}-wire`,
      created: true,
      installation: { id: 90001 },
      repository: { full_name: repo!.fullName },
      pusher: { name: 'dev' },
    }, 'd-push-1');
    expect(res.status).toBe(200);

    const links = await db.select().from(schema.gitLinks).where(eq(schema.gitLinks.taskId, task.id));
    expect(links).toHaveLength(1);
    expect(links[0]!.type).toBe('branch');
  });

  it('a pull request follows its deliveries: one row, and one event per transition however often GitHub redelivers', async () => {
    const owner = reqAs(users.owner!.cookie);
    const type = await json(owner.post('/project-types', { name: 'GH app PR', revenueSource: 'none' }));
    const project = await json(owner.post('/projects', { name: 'App PR', key: 'GHP', projectTypeId: type.id }));
    const task = await json(owner.post('/tasks', {
      projectId: project.id, title: 'Open a PR', priority: 'none', assigneeIds: [], labelIds: [],
    }));
    const ref = `GHP-${task.number}`;
    const { db } = getDb();
    const [conn] = await db.select().from(schema.gitConnections)
      .where(eq(schema.gitConnections.installationId, '90001'));
    const [repo] = await db.select().from(schema.gitRepositories)
      .where(eq(schema.gitRepositories.connectionId, conn!.id));
    await owner.post(`/projects/${project.id}/repositories`, { repositoryId: repo!.id });

    const linksOf = () => db.select().from(schema.gitLinks).where(eq(schema.gitLinks.taskId, task.id));
    const gitEventsOf = async () => (await db.select({ type: schema.events.type }).from(schema.events)
      .where(eq(schema.events.aggregateId, task.id)).orderBy(schema.events.id)).map((e) => e.type).filter((t) => t.startsWith('git.'));
    const prUrl = `https://github.com/${repo!.fullName}/pull/7`;
    const pull = (action: string, title: string, extra: Record<string, unknown> = {}) => ({
      action,
      installation: { id: 90001 },
      repository: { full_name: repo!.fullName },
      pull_request: { number: 7, title, body: '', html_url: prUrl, state: 'open', merged: false, user: { login: 'dev' }, ...extra },
    });

    // Opened – and the same opening delivered again under a new delivery id (GitHub's Redeliver button):
    // the row is refreshed with the edited title, not duplicated, and the opening is announced once.
    expect((await delivery('pull_request', pull('opened', `${ref}: Open a PR`), 'd-pr-opened-1')).status).toBe(200);
    expect((await delivery('pull_request', pull('opened', `${ref}: Open a PR (edited)`), 'd-pr-opened-2')).status).toBe(200);
    let links = await linksOf();
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ type: 'pr', externalRef: '7', state: 'open', title: `${ref}: Open a PR (edited)`, url: prUrl, author: 'dev' });
    expect(await gitEventsOf()).toEqual(['git.pr_opened']);

    // The merge is a transition: the state moves and the event fires – once, however often it is delivered.
    for (const id of ['d-pr-merged-1', 'd-pr-merged-2']) {
      expect((await delivery('pull_request', pull('closed', `${ref}: Open a PR (edited)`, { state: 'closed', merged: true, merged_at: '2026-09-15T10:00:00Z' }), id)).status).toBe(200);
    }
    links = await linksOf();
    expect(links).toHaveLength(1);
    expect(links[0]!.state).toBe('merged');
    expect(await gitEventsOf()).toEqual(['git.pr_opened', 'git.pr_merged']);
  });

  it('a delivery with a wrong signature changes nothing', async () => {
    const body = JSON.stringify({
      action: 'created',
      installation: { id: 90002, account: { login: 'evil' } },
      repositories: [],
    });
    const res = await app.request('/api/v1/integrations/git/github/webhook', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'installation',
        'x-github-delivery': 'd-forged-1',
        'x-hub-signature-256': `sha256=${createHmac('sha256', 'wrong-secret').update(body).digest('hex')}`,
      },
      body,
    });
    expect(res.status).toBe(200); // always 200, but nothing is created
    const { db } = getDb();
    const rows = await db.select().from(schema.gitConnections)
      .where(eq(schema.gitConnections.installationId, '90002'));
    expect(rows).toHaveLength(0);
  });

  // The picker lists repositories live from GitHub, where the only handle is
  // GitHub's own id – binding one must still resolve to the registered row, or
  // nothing links and the project page has nothing but a number to render.
  it('binding a repo picked from the provider resolves it to the registered row', async () => {
    const owner = reqAs(users.owner!.cookie);
    const type = await json(owner.post('/project-types', { name: 'Repo bind', revenueSource: 'none' }));
    const project = await json(owner.post('/projects', { name: 'Repo Bind', key: 'RBD', projectTypeId: type.id }));

    const { db } = getDb();
    const [conn] = await db.select().from(schema.gitConnections)
      .where(eq(schema.gitConnections.installationId, '90001'));
    const [repo] = await db.select().from(schema.gitRepositories)
      .where(and(
        eq(schema.gitRepositories.connectionId, conn!.id),
        eq(schema.gitRepositories.externalId, '1'),
      ));

    const res = await owner.post(`/projects/${project.id}/repositories`, {
      repositoryId: repo!.externalId, // what the provider listing offers
      connectionId: conn!.id,
      externalId: repo!.externalId,
      fullName: repo!.fullName,
      defaultBranch: 'main',
    });
    expect(res.status).toBe(201);

    const bound = (await json(owner.get(`/projects/${project.id}/repositories`))).data as any[];
    expect(bound).toHaveLength(1);
    expect(bound[0].repositoryId).toBe(repo!.id);
    expect(bound[0]).toMatchObject({ fullName: 'kdnx/site', externalId: '1', provider: 'github' });
  });

  it('binding a repo the connection has not synced yet registers it first', async () => {
    const owner = reqAs(users.owner!.cookie);
    const type = await json(owner.post('/project-types', { name: 'Repo bind 2', revenueSource: 'none' }));
    const project = await json(owner.post('/projects', { name: 'Repo Bind 2', key: 'RBE', projectTypeId: type.id }));

    const { db } = getDb();
    const [conn] = await db.select().from(schema.gitConnections)
      .where(eq(schema.gitConnections.installationId, '90001'));

    const res = await owner.post(`/projects/${project.id}/repositories`, {
      connectionId: conn!.id, externalId: '99', fullName: 'kdnx/unsynced', defaultBranch: 'trunk',
    });
    expect(res.status).toBe(201);

    const [registered] = await db.select().from(schema.gitRepositories)
      .where(and(
        eq(schema.gitRepositories.connectionId, conn!.id),
        eq(schema.gitRepositories.externalId, '99'),
      ));
    expect(registered).toMatchObject({ fullName: 'kdnx/unsynced', defaultBranch: 'trunk' });
    const bound = (await json(owner.get(`/projects/${project.id}/repositories`))).data as any[];
    expect(bound[0]).toMatchObject({ repositoryId: registered!.id, fullName: 'kdnx/unsynced' });
  });

  it('installation deleted -> connection revoked, repos and links survive', async () => {
    const res = await delivery('installation', {
      action: 'deleted',
      installation: { id: 90001, account: { login: 'kdnx' } },
    }, 'd-uninstall-1');
    expect(res.status).toBe(200);
    const { db } = getDb();
    const [conn] = await db.select().from(schema.gitConnections)
      .where(eq(schema.gitConnections.installationId, '90001'));
    expect(conn!.status).toBe('revoked');
    const repos = await db.select().from(schema.gitRepositories)
      .where(eq(schema.gitRepositories.connectionId, conn!.id));
    expect(repos.length).toBeGreaterThan(0);
  });
});
