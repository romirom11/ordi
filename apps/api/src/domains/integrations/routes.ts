import { Hono } from 'hono';
import { getDb, schema, eq, desc } from '@ordi/db';
import { ulid } from 'ulid';
import {
  gitConnectionInputSchema, gitRepositoryInputSchema, webhookSubscriptionInputSchema,
  bitbucketConnectionInputSchema,
} from '@ordi/shared';
import type { AppEnv } from '../../context';
import { requireAuth, currentActor } from '../../core/auth';
import { guard } from '../../core/rbac';
import { err, ApiException } from '../../lib/errors';
import { writeActivity } from '../../core/activity';
import { encrypt, decrypt, generateToken } from '../../lib/crypto';
import {
  githubOAuthConfigured, signOAuthState, buildGithubAuthorizeUrl, listGithubRepos,
  slackOAuthConfigured, buildSlackAuthorizeUrl, listSlackChannels,
} from './oauth';
import {
  githubAppConfigured, buildAppManifest, manifestActionUrl, manifestLaunchUrl, listInstallationRepos, githubAppWebhookUrl,
  syncInstallationRepos,
} from './github-app';
import { forgetGithubAppAccess, githubAppAccess } from './github-app-access';
import { disconnectSlackApp } from '../messengers/slack/app';
import { appHasAssistant } from '../messengers/slack/install';
import { BitbucketApiError, bitbucketWebhookUrl, listBitbucketRepos } from './bitbucket';
import { connectBitbucketWorkspace, ensureBitbucketHooksForConnection, openBitbucketCredentials } from './bitbucket-sync';

/**
 * Integrations domain (PRD §13): git connections/repositories, manual resync,
 * and outbound webhook subscriptions. Secrets and credentials are NEVER returned
 * in any response – credentials are stored AES-GCM encrypted, webhook secrets
 * write-only.
 */
export function integrationsRoutes() {
  const app = new Hono<AppEnv>();
  app.use('*', requireAuth);

  // ── GitHub OAuth (PRD §13.1) ──
  // Is the GitHub OAuth app configured on this server? (auth only)
  app.get('/integrations/git/oauth/status', async (c) => {
    return c.json({ configured: await githubOAuthConfigured() });
  });

  // Begin the OAuth flow: returns the GitHub authorize URL with a signed state.
  app.get('/integrations/git/oauth/start', guard('integrations.manage'), async (c) => {
    if (!await githubOAuthConfigured()) throw err.domain('GitHub OAuth is not configured');
    const actor = currentActor(c);
    const url = await buildGithubAuthorizeUrl(signOAuthState(actor.userId));
    return c.json({ url });
  });

  // List a connection's repositories from the provider (powers the repo picker).
  app.get('/integrations/git/connections/:id/repos', guard('integrations.manage'), async (c) => {
    const { db } = getDb();
    const [conn] = await db.select().from(schema.gitConnections)
      .where(eq(schema.gitConnections.id, c.req.param('id')));
    if (!conn) throw err.notFound('Connection not found');
    if (conn.provider === 'bitbucket') {
      const creds = openBitbucketCredentials(conn.credentials);
      if (!creds) throw err.domain('Stored credentials are invalid');
      if (!conn.accountLogin) throw err.domain('The Bitbucket connection has no workspace');
      try {
        return c.json({ data: await listBitbucketRepos(creds, conn.accountLogin) });
      } catch (e) {
        return c.json({ error: { code: 'provider_error', message: e instanceof Error ? e.message : 'Provider request failed' } }, 502);
      }
    }
    if (conn.provider !== 'github') throw err.domain('Repo listing is supported for GitHub and Bitbucket only');
    try {
      // App installations list through an installation token; legacy
      // connections through the stored OAuth/PAT token.
      if (conn.installationId) {
        const appCfg = await githubAppConfigured();
        if (!appCfg) throw new Error('GitHub App is no longer configured');
        return c.json({ data: await listInstallationRepos(appCfg, conn.installationId) });
      }
      let token: string;
      try {
        token = (JSON.parse(decrypt(conn.credentials as string)) as { token: string }).token;
      } catch {
        throw err.domain('Stored credentials are invalid');
      }
      return c.json({ data: await listGithubRepos(token, conn.instanceUrl) });
    } catch (e) {
      if (e instanceof ApiException) throw e;
      return c.json({ error: { code: 'provider_error', message: e instanceof Error ? e.message : 'Provider request failed' } }, 502);
    }
  });

  // ── GitHub App (manifest flow) ──
  // Is an app configured, and where does installing it start? (any authed user)
  app.get('/integrations/github-app/status', async (c) => {
    const appCfg = await githubAppConfigured();
    return c.json({
      configured: Boolean(appCfg),
      slug: appCfg?.slug ?? null,
      htmlUrl: appCfg?.htmlUrl ?? null,
      installUrl: appCfg ? `${appCfg.htmlUrl}/installations/new` : null,
      // What the manifest registered on GitHub – from this instance's API_URL.
      // An app created elsewhere (a staging host, an old URL) keeps that
      // instance's URL and every delivery 404s; this is the value to compare.
      webhookUrl: githubAppWebhookUrl(),
    });
  });

  // What the app and each installation lack of what ordi uses, or nulls when
  // nothing is configured or GitHub does not answer: the page then shows no
  // notice. Beside the status, which every page of the settings waits for.
  app.get('/integrations/github-app/access', guard('integrations.manage'), async (c) => {
    if (c.req.query('refresh')) forgetGithubAppAccess();
    const appCfg = await githubAppConfigured();
    const access = appCfg ? await githubAppAccess(appCfg) : null;
    return c.json({ app: access?.app ?? null, installations: access?.installations ?? [] });
  });

  // The manifest the browser form-POSTs to GitHub; GitHub creates the app and
  // redirects back to the public setup callback with a one-time code.
  app.post('/integrations/github-app/manifest', guard('integrations.manage'), async (c) => {
    const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
    const organization = typeof body.organization === 'string' && body.organization.trim()
      ? body.organization.trim()
      : undefined;
    const { db } = getDb();
    const [ws] = await db.select({ name: schema.workspaceSettings.name })
      .from(schema.workspaceSettings).where(eq(schema.workspaceSettings.id, 'workspace'));
    const state = signOAuthState(currentActor(c).userId!);
    return c.json({
      actionUrl: manifestActionUrl(state, organization),
      manifest: JSON.stringify(buildAppManifest(ws?.name || 'ordi')),
      // The same, as a page to open – for the desktop app's system browser.
      launchUrl: manifestLaunchUrl(state, organization),
    });
  });

  // ── Bitbucket Cloud (workspace + token) ──
  // Where registered webhooks point – shown so an admin can recognise ordi's
  // hook in the repository settings. (any authed user)
  app.get('/integrations/bitbucket/status', async (c) => {
    return c.json({ webhookUrl: bitbucketWebhookUrl() });
  });

  // Connect a workspace (or rotate the token of a connected one). The token
  // is checked by listing the workspace's repositories before it is stored.
  app.post('/integrations/bitbucket/connections', guard('integrations.manage'), async (c) => {
    const body = bitbucketConnectionInputSchema.parse(await c.req.json());
    const actor = currentActor(c);
    let result: Awaited<ReturnType<typeof connectBitbucketWorkspace>>;
    try {
      result = await connectBitbucketWorkspace({
        workspace: body.workspace, token: body.token, email: body.email, userId: actor.userId,
      });
    } catch (e) {
      if (e instanceof BitbucketApiError) throw err.domain(e.message);
      throw e;
    }
    // A rotated token may come with a new scope set – refresh the webhooks of
    // repositories already bound, so a reconnect is also the repair path.
    const hooks = result.created ? [] : await ensureBitbucketHooksForConnection(result.id);
    const { db } = getDb();
    await writeActivity(db, {
      entityType: 'git_connection', entityId: result.id, action: result.created ? 'created' : 'updated',
      after: { provider: 'bitbucket', workspace: body.workspace, kind: body.email ? 'api_token' : 'access_token', repos: result.repos },
      actorId: actor.userId, actorType: actor.actorType,
    });
    return c.json({
      id: result.id, created: result.created, repos: result.repos,
      webhookFailures: hooks.flatMap((h) => (h.status === 'failed' ? [{ repository: h.fullName, error: h.error }] : [])),
    }, result.created ? 201 : 200);
  });

  // Re-list the workspace's repositories and refresh the webhooks of bound ones.
  app.post('/integrations/bitbucket/connections/:id/sync', guard('integrations.manage'), async (c) => {
    const { db } = getDb();
    const [conn] = await db.select().from(schema.gitConnections)
      .where(eq(schema.gitConnections.id, c.req.param('id')));
    if (!conn || conn.provider !== 'bitbucket') throw err.notFound('Connection not found');
    const creds = openBitbucketCredentials(conn.credentials);
    if (!creds || !conn.accountLogin) throw err.domain('Stored credentials are invalid – reconnect the workspace');
    let repos: Awaited<ReturnType<typeof listBitbucketRepos>>;
    try {
      repos = await listBitbucketRepos(creds, conn.accountLogin);
    } catch (e) {
      if (e instanceof BitbucketApiError) throw err.domain(e.message);
      throw e;
    }
    const added = await syncInstallationRepos(conn.id, repos);
    const hooks = await ensureBitbucketHooksForConnection(conn.id);
    return c.json({
      repos: repos.length, added,
      webhooks: hooks.filter((h) => h.status === 'ok').length,
      webhookFailures: hooks.flatMap((h) => (h.status === 'failed' ? [{ repository: h.fullName, error: h.error }] : [])),
    });
  });

  // ── Slack connection (OAuth v2, Linear-style) ──
  // Status: any authed user (project settings needs to know if Slack is available).
  app.get('/integrations/slack/status', async (c) => {
    const { db } = getDb();
    const [conn] = await db.select({
      teamName: schema.slackConnections.teamName,
    }).from(schema.slackConnections).orderBy(desc(schema.slackConnections.createdAt)).limit(1);
    return c.json({
      configured: await slackOAuthConfigured(),
      connected: Boolean(conn),
      teamName: conn?.teamName ?? null,
    });
  });

  // Begin the OAuth flow: returns the Slack authorize URL with a signed state.
  app.get('/integrations/slack/oauth/start', guard('integrations.manage'), async (c) => {
    if (!await slackOAuthConfigured()) throw err.domain('Slack OAuth is not configured');
    const actor = currentActor(c);
    // From the assistant's card it is the last step of bringing the app up to date (Settings → Agents → Messengers).
    const updated = c.req.query('back') === 'agents';
    const url = await buildSlackAuthorizeUrl(signOAuthState(actor.userId, updated ? 'agents' : undefined), { assistant: updated || await appHasAssistant() });
    return c.json({ url });
  });

  // Disconnect Slack (removes the stored bot token, and switches the assistant there off; webhooks remain as fallback).
  app.delete('/integrations/slack', guard('integrations.manage'), async (c) => {
    await disconnectSlackApp(currentActor(c));
    return c.json({ ok: true });
  });

  // List channels (any authed member – powers the project settings channel picker).
  app.get('/integrations/slack/channels', async (c) => {
    const { db } = getDb();
    const [conn] = await db.select().from(schema.slackConnections)
      .orderBy(desc(schema.slackConnections.createdAt)).limit(1);
    if (!conn) throw err.domain('Slack is not connected');
    let token: string;
    try {
      token = decrypt(conn.botToken as string);
    } catch {
      throw err.domain('Stored Slack credentials are invalid');
    }
    try {
      const channels = await listSlackChannels(token);
      return c.json({ data: channels });
    } catch (e) {
      return c.json({ error: { code: 'provider_error', message: e instanceof Error ? e.message : 'Provider request failed' } }, 502);
    }
  });

  // ── Git connections ──
  app.get('/integrations/git/connections', guard('integrations.manage'), async (c) => {
    const { db } = getDb();
    const rows = await db.select({
      id: schema.gitConnections.id,
      provider: schema.gitConnections.provider,
      status: schema.gitConnections.status,
      instanceUrl: schema.gitConnections.instanceUrl,
      installationId: schema.gitConnections.installationId,
      accountLogin: schema.gitConnections.accountLogin,
      createdAt: schema.gitConnections.createdAt,
    }).from(schema.gitConnections).orderBy(desc(schema.gitConnections.createdAt));
    return c.json({
      data: rows.map((r) => ({
        id: r.id, provider: r.provider, status: r.status, instanceUrl: r.instanceUrl,
        kind: r.installationId ? 'app' : 'token',
        accountLogin: r.accountLogin,
        createdAt: r.createdAt,
      })),
    });
  });

  app.post('/integrations/git/connections', guard('integrations.manage'), async (c) => {
    const body = gitConnectionInputSchema.parse(await c.req.json());
    const { db } = getDb();
    const actor = currentActor(c);
    const id = ulid();
    await db.insert(schema.gitConnections).values({
      id,
      provider: body.provider,
      instanceUrl: body.instanceUrl ?? null,
      // Credentials at rest: AES-GCM encrypted blob (PRD §13.1). Never returned.
      credentials: encrypt(JSON.stringify(body.credentials)),
      webhookSecret: generateToken(),
      status: 'connected',
      createdBy: actor.userId,
    });
    await writeActivity(db, {
      entityType: 'git_connection', entityId: id, action: 'created',
      after: { provider: body.provider, instanceUrl: body.instanceUrl ?? null },
      actorId: actor.userId, actorType: actor.actorType,
    });
    return c.json({ id }, 201);
  });

  app.delete('/integrations/git/connections/:id', guard('integrations.manage'), async (c) => {
    const { db } = getDb();
    const id = c.req.param('id');
    const [existing] = await db.select({ id: schema.gitConnections.id })
      .from(schema.gitConnections).where(eq(schema.gitConnections.id, id));
    if (!existing) throw err.notFound();
    await db.delete(schema.gitConnections).where(eq(schema.gitConnections.id, id));
    const actor = currentActor(c);
    await writeActivity(db, {
      entityType: 'git_connection', entityId: id, action: 'deleted',
      actorId: actor.userId, actorType: actor.actorType,
    });
    return c.json({ ok: true });
  });

  // ── Repositories (manual registration; a real system pulls these from the provider) ──
  app.get('/integrations/git/repositories', guard('integrations.manage'), async (c) => {
    const { db } = getDb();
    const connectionId = c.req.query('connectionId');
    const rows = await db.select().from(schema.gitRepositories)
      .where(connectionId ? eq(schema.gitRepositories.connectionId, connectionId) : undefined)
      .orderBy(desc(schema.gitRepositories.createdAt));
    return c.json({ data: rows });
  });

  app.post('/integrations/git/repositories', guard('integrations.manage'), async (c) => {
    const body = gitRepositoryInputSchema.parse(await c.req.json());
    const { db } = getDb();
    const [conn] = await db.select({ id: schema.gitConnections.id })
      .from(schema.gitConnections).where(eq(schema.gitConnections.id, body.connectionId));
    if (!conn) throw err.notFound('Connection not found');
    const id = ulid();
    await db.insert(schema.gitRepositories).values({
      id,
      connectionId: body.connectionId,
      externalId: body.externalId,
      fullName: body.fullName,
      defaultBranch: body.defaultBranch,
    });
    return c.json({ id }, 201);
  });

  // ── Manual resync (documented no-op; real link resync runs via provider API) ──
  app.post('/integrations/git/resync', guard('integrations.manage'), async (c) => {
    return c.json({ ok: true });
  });

  // ── Outbound webhooks (PRD §13.2) ── secret is write-only, never returned.
  app.get('/webhooks', guard('integrations.manage'), async (c) => {
    const { db } = getDb();
    const rows = await db.select({
      id: schema.webhookSubscriptions.id,
      url: schema.webhookSubscriptions.url,
      eventTypes: schema.webhookSubscriptions.eventTypes,
      active: schema.webhookSubscriptions.active,
      createdAt: schema.webhookSubscriptions.createdAt,
    }).from(schema.webhookSubscriptions).orderBy(desc(schema.webhookSubscriptions.createdAt));
    return c.json({ data: rows });
  });

  app.post('/webhooks', guard('integrations.manage'), async (c) => {
    const body = webhookSubscriptionInputSchema.parse(await c.req.json());
    const { db } = getDb();
    const actor = currentActor(c);
    const id = ulid();
    await db.insert(schema.webhookSubscriptions).values({
      id,
      url: body.url,
      secret: body.secret,
      eventTypes: body.eventTypes,
      active: body.active,
      createdBy: actor.userId,
    });
    return c.json({ id }, 201);
  });

  app.patch('/webhooks/:id', guard('integrations.manage'), async (c) => {
    const { db } = getDb();
    const id = c.req.param('id');
    const [existing] = await db.select({ id: schema.webhookSubscriptions.id })
      .from(schema.webhookSubscriptions).where(eq(schema.webhookSubscriptions.id, id));
    if (!existing) throw err.notFound();
    const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
    const patch: Record<string, unknown> = {};
    if (typeof body.active === 'boolean') patch.active = body.active;
    if (Array.isArray(body.eventTypes)) patch.eventTypes = body.eventTypes;
    if (typeof body.url === 'string') patch.url = body.url;
    if (Object.keys(patch).length > 0) {
      await db.update(schema.webhookSubscriptions).set(patch)
        .where(eq(schema.webhookSubscriptions.id, id));
    }
    return c.json({ ok: true });
  });

  app.delete('/webhooks/:id', guard('integrations.manage'), async (c) => {
    const { db } = getDb();
    await db.delete(schema.webhookSubscriptions).where(eq(schema.webhookSubscriptions.id, c.req.param('id')));
    return c.json({ ok: true });
  });

  app.get('/webhooks/:id/deliveries', guard('integrations.manage'), async (c) => {
    const { db } = getDb();
    const rows = await db.select().from(schema.webhookDeliveries)
      .where(eq(schema.webhookDeliveries.subscriptionId, c.req.param('id')))
      .orderBy(desc(schema.webhookDeliveries.createdAt))
      .limit(50);
    return c.json({ data: rows });
  });

  return app;
}
