/**
 * The Slack app behind the assistant (plan 2026-12-24-006, U5; R21): making
 * it, connecting it again, an app connected before the assistant came to
 * Slack, and the settings that say what is missing. A stand-in Slack only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, schema, eq } from '@ordi/db';

import { app, json } from './helpers';
import { as, idOf, inbox, outbox, work } from './messengers-helpers';
import { ANN, EVENTS, INTERACTIVITY, OLD_SCOPES, SCOPES, approve, cleanSlack, codeFor, connectSlack, deliver, link, say, settings, slack, startSlackSuite, stopSlackSuite, storeApp, switchOn } from './slack-helpers';
import { APP, BOT_TOKEN, SIGNING_SECRET, TEAM, type SlackAccount } from './slack-stand-in';
import { decrypt, encrypt } from '../lib/crypto';
import { runtimeConfig } from '../lib/runtime-config';
import { postSlackMessage } from '../domains/integrations/oauth';
import { checkWebhook } from '../domains/messengers/worker';
import { liveConnection } from '../domains/messengers/store';
import { env } from '../env';

const db = () => getDb().db;
const NEW_TOKEN = `${BOT_TOKEN}-new`;
const slackRows = () => db().select().from(schema.slackConnections);
const assistantRow = async () => (await db().select().from(schema.messengerConnections).where(eq(schema.messengerConnections.provider, 'slack')))[0];
/** An app connected by an ordi that knew nothing of its id, with the scopes of that time. */
const connectedEarlier = async () => {
  slack.scopes = OLD_SCOPES;
  await db().insert(schema.slackConnections).values({ id: 'old', teamId: TEAM, teamName: 'Studio', botToken: encrypt(BOT_TOKEN), scope: 'channels:read,groups:read,chat:write', createdBy: idOf('owner') });
};
const command = async (fields: Record<string, string>) => {
  const raw = new URLSearchParams(fields).toString();
  const res = await app.request('/api/v1/integrations/slack/commands', { method: 'POST', headers: slack.headers(raw, 'application/x-www-form-urlencoded'), body: raw });
  return { status: res.status, body: await res.json() as { text?: string } };
};

beforeAll(async () => { await startSlackSuite('SLA'); });
afterAll(async () => { await db().delete(schema.slackConnections); await stopSlackSuite(); });
beforeEach(cleanSlack);

describe('switching it on', () => {
  it('needs the app, a public address and its scopes; it is off until an admin does it', async () => {
    let refused = await switchOn();
    expect([refused.status, (await json(refused)).error.message]).toEqual([422, expect.stringContaining('No Slack app is connected')]);

    await approve();
    expect(await settings()).toMatchObject({ slack: null, slackApp: { teamName: 'Studio', missingScopes: [], signed: true, messagesSeenAt: null, pressesSeenAt: null, settingsUrl: `https://api.slack.com/apps/${APP}/app-manifest` } });
    expect((await json(as('member').get('/messengers/mine'))).data).toEqual([]);

    env.apiUrl = 'http://localhost:3000';
    refused = await switchOn();
    expect((await json(refused)).error.message).toContain('Slack sends messages only to a public https address');
    env.apiUrl = 'https://ordi.example.com';

    for (const who of ['member', 'manager']) expect((await as(who).put('/messengers/slack', {})).status).toBe(403);
    const on = await json(switchOn());
    expect(on.slack).toMatchObject({ provider: 'slack', mode: 'webhook', health: 'ok', linkedPeople: 0, bot: { name: 'Studio', username: 'ordi' } });
    expect(JSON.stringify(on)).not.toContain(BOT_TOKEN);
    expect((await as('owner').patch('/messengers/slack', { mode: 'polling' })).status).toBe(400);
  });

  it('what works in the app\'s settings is known by what comes from it, on or off', async () => {
    await approve();
    await deliver(EVENTS, slack.message(ANN, 'Hi'));
    expect((await settings()).slackApp).toMatchObject({ messagesSeenAt: expect.any(String), pressesSeenAt: null });
    // Off, it is neither kept nor answered.
    expect(await inbox()).toEqual([]);
    await deliver(INTERACTIVITY, slack.press(ANN, { value: 'x' }, { ts: '1.1', channel: ANN.im, thread: null, text: '', blocks: [], buttons: [] }));
    expect((await settings()).slackApp).toMatchObject({ pressesSeenAt: expect.any(String) });
  });

  it('another app\'s or workspace\'s message proves nothing', async () => {
    await approve();
    await deliver(EVENTS, slack.message(ANN, 'Hi', {}, { api_app_id: 'A0OTHER' }));
    await deliver(EVENTS, slack.message(ANN, 'Hi', {}, { team_id: 'T0OTHER' }));
    expect((await settings()).slackApp.messagesSeenAt).toBeNull();
  });

  it('switched off, it stops at once and forgets its copy of the token; notifications go on, and the links wait', async () => {
    await connectSlack();
    await link('member', ANN);
    expect((await as('owner').del('/messengers/slack')).status).toBe(200);
    expect((await assistantRow())!.token).toBeNull();
    await say(ANN, 'Hello?');
    expect(slack.sent()).toEqual([]);
    expect(await slackRows()).toHaveLength(1);
    await postSlackMessage(decrypt((await slackRows())[0]!.botToken as string), 'C1', 'A notification');
    await switchOn();
    expect((await json(as('member').get('/messengers/mine'))).data[0].link).toMatchObject({ name: ANN.id });
  });

  it('a token Slack no longer takes, or a scope taken back, shows in the settings', async () => {
    await connectSlack();
    slack.scopes = OLD_SCOPES;
    await checkWebhook((await liveConnection('slack'))!, true);
    expect(await settings()).toMatchObject({ slack: { health: 'refused', lastError: expect.stringContaining('im:history') }, slackApp: { missingScopes: ['im:history', 'files:read'] } });
    slack.tokens.clear();
    await checkWebhook((await liveConnection('slack'))!, true);
    expect((await settings()).slack).toMatchObject({ health: 'refused', lastError: expect.stringContaining('no longer accepts') });
  });
});

describe('connecting again', () => {
  it('the same app keeps the assistant, everybody\'s links, what was seen to work and what waits, and takes the new token', async () => {
    await connectSlack();
    await link('member', ANN);
    await deliver(EVENTS, slack.message(ANN, 'Wait for me'));
    const before = { row: (await slackRows())[0]!, links: await db().select().from(schema.messengerLinks) };
    const { asked, to } = await approve(SCOPES, { token: NEW_TOKEN, back: 'agents' });
    slack.tokens.delete(BOT_TOKEN);
    expect(asked.sort()).toEqual([...SCOPES].sort());
    expect(to).toBe(`${env.appUrl}/settings/agents?slack=connected`);
    const [row] = await slackRows();
    expect(row).toMatchObject({ id: before.row.id, appId: APP, messagesSeenAt: before.row.messagesSeenAt });
    expect(row!.messagesSeenAt).not.toBeNull();
    expect(await db().select().from(schema.messengerLinks)).toEqual(before.links);
    expect(decrypt((await assistantRow())!.token!)).toBe(NEW_TOKEN);
    slack.calls = [];
    await say(ANN, 'help');
    expect(slack.calls.every((c) => c.token === NEW_TOKEN)).toBe(true);
    expect(slack.sent()).toHaveLength(1);
    expect((await inbox()).map((u) => u.outcome).sort()).toEqual(['command', 'linked', 'turn']);
  });

  it.each(['app', 'team'] as const)('another %s is another bot: the assistant is off, nothing of the old one is sent through it', async (what) => {
    await connectSlack();
    await link('member', ANN);
    await deliver(EVENTS, slack.message(ANN, 'For the old one'));
    slack[what] = what === 'app' ? 'A0OTHER' : 'T0OTHER';
    await approve(SCOPES, { token: NEW_TOKEN });
    expect((await assistantRow())!.token).toBeNull();
    await work('slack');
    expect(slack.sent()).toEqual([]);
    expect(await slackRows()).toMatchObject([{ messagesSeenAt: null }]);
    expect(await settings()).toMatchObject({ slack: null, slackApp: { teamName: 'Studio' } });
    // Switched on there, it starts with nobody's account.
    await switchOn();
    expect(await db().select().from(schema.messengerLinks)).toEqual([]);
  });

  it('refused or broken off at Slack changes nothing', async () => {
    await connectSlack();
    slack.next('oauth.v2.access', { body: { ok: false, error: 'invalid_code' } });
    expect((await approve()).to).toBe(`${env.appUrl}/settings/integrations?slack=error`);
    expect((await app.request('/integrations/slack/oauth/callback?code=ok&state=forged.state')).headers.get('location')).toBe(`${env.appUrl}/settings/integrations?slack=error`);
    expect(await slackRows()).toHaveLength(1);
    expect(decrypt((await assistantRow())!.token!)).toBe(BOT_TOKEN);
  });

  it('disconnected in Integrations, the assistant goes with it, its token and its codes too', async () => {
    await connectSlack();
    const code = await codeFor('member');
    await deliver(EVENTS, slack.message(ANN, code));
    expect((await as('owner').del('/integrations/slack')).status).toBe(200);
    expect(await slackRows()).toEqual([]);
    expect((await assistantRow())!.token).toBeNull();
    expect(await db().select().from(schema.messengerLinkCodes)).toEqual([]);
    await work('slack');
    expect((await inbox()).map((u) => u.outcome)).toEqual(['dropped']);
    expect(await outbox()).toEqual([]);
  });
});

describe('an app connected before', () => {
  beforeEach(connectedEarlier);

  it('goes on with notifications and /ordi exactly as it did', async () => {
    const [project] = await db().select().from(schema.projects).limit(1);
    await db().update(schema.projects).set({ settings: { slackChannelId: 'C123' } }).where(eq(schema.projects.id, project!.id));
    expect((await json(as('member').get('/integrations/slack/status')))).toEqual({ configured: true, connected: true, teamName: 'Studio' });
    const filed = await command({ channel_id: 'C123', user_name: 'vasyl', text: 'Need a banner', team_id: TEAM, api_app_id: APP });
    expect(filed).toMatchObject({ status: 200, body: { response_type: 'ephemeral', text: expect.stringContaining('Request filed') } });
    expect(await db().select().from(schema.intakeItems).where(eq(schema.intakeItems.projectId, project!.id))).toMatchObject([{ title: 'Need a banner', source: 'slack' }]);
    await postSlackMessage(BOT_TOKEN, 'C123', 'Task done');
    expect(slack.of('chat.postMessage')).toEqual([{ channel: 'C123', text: 'Task done' }]);
    expect(await inbox()).toEqual([]);
  });

  it('is told what it lacks, and is not switched on without it', async () => {
    expect((await settings()).slackApp).toMatchObject({ missingScopes: ['im:history', 'files:read'], messagesSeenAt: null, settingsUrl: 'https://api.slack.com/apps' });
    const manifest = JSON.parse((await settings()).slackManifest);
    expect(manifest.settings.event_subscriptions).toEqual({ request_url: 'https://ordi.example.com/api/v1/integrations/slack/events', bot_events: ['message.im'] });
    const refused = await switchOn();
    expect([refused.status, (await json(refused)).error.message]).toEqual([422, expect.stringContaining('im:history')]);
    expect(await assistantRow()).toBeUndefined();
  });

  it('updated and connected again it works, and keeps the row it had', async () => {
    await approve();
    expect(await slackRows()).toMatchObject([{ id: 'old', appId: APP, scope: SCOPES.join(',') }]);
    expect((await switchOn()).status).toBe(200);
    const BOB: SlackAccount = { id: 'U0BOB', im: 'D0BOB', name: 'bob' };
    await link('manager', BOB);
    expect((await settings()).slack.linkedPeople).toBe(1);
  });

  it('without the signing secret it is refused until the secret is entered, with the rest of the credentials kept', async () => {
    await approve();
    await storeApp({ signingSecret: undefined });
    expect((await settings()).slackApp.signed).toBe(false);
    const refused = await switchOn();
    expect([refused.status, (await json(refused)).error.message]).toEqual([422, expect.stringContaining('signing secret')]);
    expect(await assistantRow()).toBeUndefined();
    expect((await as('owner').patch('/settings/integrations-config', { slack: { clientId: 'cid', signingSecret: SIGNING_SECRET } })).status).toBe(200);
    expect((await json(as('owner').get('/settings/integrations-config'))).slack).toEqual({ clientId: 'cid', hasSecret: true, hasSigningSecret: true });
    expect((await switchOn()).status).toBe(200);
  });

  it('whose credentials are in the environment needs only the signing secret entered', async () => {
    const before = { id: env.slackClientId, secret: env.slackClientSecret };
    Object.assign(env, { slackClientId: 'env-cid', slackClientSecret: 'env-cs' });
    try {
      await db().update(schema.workspaceSettings).set({ integrations: {} });
      await as('owner').patch('/settings/integrations-config', { slack: { clientId: 'env-cid', signingSecret: SIGNING_SECRET } });
      expect((await runtimeConfig()).slack).toEqual({ clientId: 'env-cid', clientSecret: 'env-cs', signingSecret: SIGNING_SECRET, assistant: false });
      // Another app has nothing of the environment's.
      await as('owner').patch('/settings/integrations-config', { slack: { clientId: 'other' } });
      expect((await runtimeConfig()).slack).toMatchObject({ clientId: 'other', clientSecret: '' });
    } finally { Object.assign(env, { slackClientId: before.id, slackClientSecret: before.secret }); }
  });

  it('is asked for the assistant\'s scopes only in the steps that bring it up to date, and after them always', async () => {
    expect((await approve(OLD_SCOPES)).asked).toEqual(OLD_SCOPES);
    expect((await approve(SCOPES, { back: 'agents' })).asked.sort()).toEqual([...SCOPES].sort());
    expect((await approve()).asked.sort()).toEqual([...SCOPES].sort());
  });

  it('without files:read all but voice works', async () => {
    await approve(SCOPES.filter((s) => s !== 'files:read'));
    expect((await switchOn()).status).toBe(200);
    expect((await settings()).slackApp.missingScopes).toEqual(['files:read']);
  });
});

describe('making the app', () => {
  const make = () => as('owner').post('/settings/integrations-config/slack-app', { configToken: 'xoxe.xoxp-1' });
  const manifests = () => slack.of('apps.manifest.create').map((b) => JSON.parse(b.manifest));

  it('in one step, with what the assistant needs, and Slack\'s question answered before anybody has the secret', async () => {
    const res = await app.request(EVENTS, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'url_verification', challenge: 'c-42', token: 'x' }) });
    expect([res.status, await res.json()]).toEqual([200, { challenge: 'c-42' }]);
    expect(await json(make())).toEqual({ ok: true, appId: APP, assistant: true });
    const [manifest] = manifests();
    expect(manifest.oauth_config.scopes.bot.sort()).toEqual([...SCOPES].sort());
    expect(manifest.features.app_home).toEqual({ home_tab_enabled: false, messages_tab_enabled: true, messages_tab_read_only_enabled: false });
    expect(manifest.settings.interactivity).toEqual({ is_enabled: true, request_url: 'https://ordi.example.com/api/v1/integrations/slack/interactivity' });
    // Made for the assistant, it is asked for all of it from the first time.
    expect((await approve()).asked.sort()).toEqual([...SCOPES].sort());
    expect((await settings()).slackManifest).toBe((await json(as('owner').get('/settings/integrations-config'))).slackManifest);
  });

  it('not over plain http, which Slack refuses whatever is in the app: said before it is asked', async () => {
    env.apiUrl = 'http://ordi.example.com';
    const res = await make();
    expect([res.status, (await json(res)).error.message]).toEqual([400, expect.stringContaining('only https addresses')]);
    expect(slack.calls).toEqual([]);
    expect((await json(as('owner').get('/settings/integrations-config'))).slackNeedsHttps).toBe(true);
    env.apiUrl = 'https://ordi.example.com';
    expect((await json(as('owner').get('/settings/integrations-config'))).slackNeedsHttps).toBe(false);
  });

  it('as it always was where nobody answers Slack at the address, and it is not taken for one with the assistant', async () => {
    slack.next('apps.manifest.create', { body: { ok: false, error: 'invalid_manifest', errors: [{ message: 'not verified', pointer: '/settings/event_subscriptions/request_url' }] } });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      expect(await json(make())).toMatchObject({ assistant: false });
      expect(manifests().map((m) => !!m.settings.event_subscriptions)).toEqual([true, false]);
      expect(manifests()[1].settings).toEqual({ org_deploy_enabled: false, socket_mode_enabled: false, token_rotation_enabled: false });
      expect(manifests()[1].oauth_config.scopes.bot).toEqual(OLD_SCOPES);
      // Asked for more than it was made with, it would look ready and get no messages.
      expect((await approve(OLD_SCOPES)).asked).toEqual(OLD_SCOPES);
      expect((await settings()).slackApp.missingScopes).toEqual(['im:history', 'files:read']);
      // Slack takes one a minute: a second try does not spend it on the same refusal.
      slack.next('apps.manifest.create', { status: 429, body: { ok: false, error: 'ratelimited' } });
      expect((await json(make())).error.message).toContain('Wait a minute');
      expect(await json(make())).toMatchObject({ assistant: false });
      expect(manifests().map((m) => !!m.settings.event_subscriptions)).toEqual([true, false, false, false]);
      vi.setSystemTime(Date.now() + 11 * 60_000);
      expect(await json(make())).toMatchObject({ assistant: true });
    } finally { vi.useRealTimers(); }
  });

  it('refused for anything else, it is not made at all', async () => {
    slack.next('apps.manifest.create', { body: { ok: false, error: 'invalid_manifest', errors: [{ message: 'bad name', pointer: '/display_information/name' }] } });
    const res = await make();
    expect([res.status, (await json(res)).error.message]).toEqual([400, expect.stringContaining('bad name')]);
    expect(manifests()).toHaveLength(1);
  });
});
