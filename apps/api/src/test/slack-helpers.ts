/** What the Slack suites share beside messengers-helpers.ts: the app connected the way an admin does it, and what people write there. */
import { getDb, schema } from '@ordi/db';
import { encrypt } from '../lib/crypto';
import { invalidateRuntimeConfig } from '../lib/runtime-config';
import { env } from '../env';
import { app, json } from './helpers';
import { as, clean, startSuite, stopSuite, work } from './messengers-helpers';
import { SIGNING_SECRET, SlackStandIn, type SlackAccount } from './slack-stand-in';

export const slack = new SlackStandIn();
export const ANN: SlackAccount = { id: 'U0ANN', im: 'D0ANN', name: 'ann' };
export const EVE: SlackAccount = { id: 'U0EVE', im: 'D0EVE', name: 'eve' };
export const OLD_SCOPES = ['channels:read', 'groups:read', 'chat:write', 'commands'];
export const SCOPES = [...OLD_SCOPES, 'im:history', 'files:read'];
export const EVENTS = '/api/v1/integrations/slack/events';
export const INTERACTIVITY = '/api/v1/integrations/slack/interactivity';
const PUBLIC = 'https://ordi.example.com';
const saved = { slack: env.slackApiUrl };

export async function startSlackSuite(key: string): Promise<void> {
  await startSuite(key);
  await slack.start();
  env.slackApiUrl = `${slack.url}/api`;
  env.apiUrl = PUBLIC;
  await storeApp();
}

/** The app's credentials as they are in the settings; `over` changes them. */
export async function storeApp(over: Record<string, unknown> = {}): Promise<void> {
  const { db } = getDb();
  // Beside what else is set there, like the mail of a test.
  const [ws] = await db.select({ integrations: schema.workspaceSettings.integrations }).from(schema.workspaceSettings);
  const integrations = { ...(ws?.integrations as object | undefined), slack: { clientId: 'cid', clientSecret: encrypt('cs'), signingSecret: encrypt(SIGNING_SECRET), ...over } };
  await db.insert(schema.workspaceSettings).values({ id: 'workspace', integrations }).onConflictDoUpdate({ target: schema.workspaceSettings.id, set: { integrations } });
  invalidateRuntimeConfig();
}

export async function stopSlackSuite(): Promise<void> {
  env.slackApiUrl = saved.slack;
  await getDb().db.update(schema.workspaceSettings).set({ integrations: {} });
  invalidateRuntimeConfig();
  await slack.stop();
  await stopSuite();
}

export async function cleanSlack(): Promise<void> {
  await clean();
  slack.reset();
  env.apiUrl = PUBLIC;
  await getDb().db.delete(schema.slackConnections);
  await storeApp();
}

/** The admin approves the app at Slack, and the browser comes back. Answers where to. */
export async function approve(scope = SCOPES, over: Partial<{ token: string; back: string }> = {}): Promise<{ asked: string[]; to: string }> {
  slack.grant = { token: over.token ?? slack.grant.token, scope };
  const { url } = await json(as('owner').get(`/integrations/slack/oauth/start${over.back ? `?back=${over.back}` : ''}`)) as { url: string };
  const at = new URL(url);
  const res = await app.request(`/integrations/slack/oauth/callback?code=ok&state=${encodeURIComponent(at.searchParams.get('state')!)}`);
  return { asked: at.searchParams.get('scope')!.split(','), to: res.headers.get('location')! };
}

export const settings = async () => json(as('owner').get('/messengers'));
export const switchOn = () => as('owner').put('/messengers/slack', {});
export async function connectSlack(): Promise<void> {
  await approve();
  const res = await switchOn();
  if (res.status !== 200) throw new Error(await res.text());
}

/** Slack calls ordi with this, signed. */
export async function deliver(path: string, payload: object, opts: Parameters<SlackStandIn['headers']>[2] = {}): Promise<Response> {
  const form = path === INTERACTIVITY;
  const raw = form ? new URLSearchParams({ payload: JSON.stringify(payload) }).toString() : JSON.stringify(payload);
  return app.request(path, { method: 'POST', headers: slack.headers(raw, form ? 'application/x-www-form-urlencoded' : 'application/json', opts), body: raw });
}

/** The account writes this to the app, and it is handled. A string, or what `slack.message` made. */
export async function say(from: SlackAccount, ...messages: Array<string | object>): Promise<void> {
  for (const m of messages) {
    const res = await deliver(EVENTS, typeof m === 'string' ? slack.message(from, m) : m);
    if (res.status !== 200) throw new Error(`${res.status}`);
  }
  await work('slack');
}

export async function press(from: SlackAccount, ...args: Parameters<SlackStandIn['press']> extends [unknown, ...infer Rest] ? Rest : never): Promise<void> {
  const res = await deliver(INTERACTIVITY, slack.press(from, ...args));
  if (res.status !== 200 || await res.text() !== '') throw new Error(`${res.status}`);
  await work('slack');
}

export const codeFor = async (key: string): Promise<string> => (await json(as(key).post('/messengers/slack/link-code'))).code;
export async function link(key: string, account: SlackAccount): Promise<void> {
  await say(account, await codeFor(key));
  slack.calls = [];
  slack.shown.clear();
}
