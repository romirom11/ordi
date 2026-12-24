/**
 * Slack app creation via the Manifest API – the "one button" setup.
 *
 * GitHub gives us a browser manifest flow; Slack's equivalent is
 * `apps.manifest.create`: the admin pastes an app configuration token
 * (api.slack.com/apps → "Your App Configuration Tokens" → Generate) and we
 * create the app server-side with this instance's URLs baked in. Slack answers
 * with ALL credentials (client id, client secret, signing secret) in one
 * response – nobody copies a secret by hand, and the slash-command/redirect
 * URLs can never be mistyped.
 *
 * The part that brings direct messages to the assistant (plan 2026-12-24-006,
 * U5) needs a public https address: Slack asks it a question before it makes
 * the app, and refuses the whole manifest when nobody answers. Such an app is
 * made without that part, for notifications and /ordi, as it always was. Over
 * plain http Slack makes no app at all: /ordi and the way back from its
 * sign-in need https.
 */
import { getDb, schema, eq } from '@ordi/db';
import { env } from '../../env';
import { hasHttps, publicApiUrl } from '../../lib/public-url';
import { slackCallbackUrl, slackScopes } from './oauth';

/** The inbound slash-command endpoint the manifest registers. */
export function slackCommandsUrl(): string {
  return `${env.apiUrl}/api/v1/integrations/slack/commands`;
}

/**
 * The app manifest Slack turns into a real app: bot, /ordi, OAuth redirect,
 * and with `assistant` direct messages with buttons.
 */
export function buildSlackManifest(workspaceName: string, { assistant }: { assistant: boolean }): Record<string, unknown> {
  const name = `ordi (${workspaceName})`.slice(0, 35);
  return {
    display_information: { name, description: assistant ? 'Notifications, requests and the assistant from ordi' : 'Notifications and intake from ordi' },
    features: {
      ...(assistant ? { app_home: { home_tab_enabled: false, messages_tab_enabled: true, messages_tab_read_only_enabled: false } } : {}),
      bot_user: { display_name: 'ordi', always_online: true },
      slash_commands: [{
        command: '/ordi',
        url: slackCommandsUrl(),
        description: "File a request to this channel's project",
        usage_hint: '[request text]',
        should_escape: false,
      }],
    },
    oauth_config: {
      redirect_urls: [slackCallbackUrl()],
      scopes: { bot: slackScopes(assistant) },
    },
    settings: {
      ...(assistant ? {
        event_subscriptions: { request_url: `${env.apiUrl}/api/v1/integrations/slack/events`, bot_events: ['message.im'] },
        interactivity: { is_enabled: true, request_url: `${env.apiUrl}/api/v1/integrations/slack/interactivity` },
      } : {}),
      org_deploy_enabled: false, socket_mode_enabled: false, token_rotation_enabled: false,
    },
  };
}

/** The manifest this ordi would make its app from now, to be pasted at Slack: an app made earlier is brought up to it by hand. */
export async function currentSlackManifest(): Promise<string> {
  const [ws] = await getDb().db.select({ name: schema.workspaceSettings.name }).from(schema.workspaceSettings).where(eq(schema.workspaceSettings.id, 'workspace'));
  return JSON.stringify(buildSlackManifest(ws?.name || 'ordi', { assistant: publicApiUrl() !== null }), null, 2);
}

export interface SlackAppCreation {
  appId: string;
  clientId: string;
  clientSecret: string;
  signingSecret: string;
  /** Whether it was made with what the assistant needs. */
  assistant: boolean;
}

export class SlackManifestError extends Error {
  /** `address`: Slack got no answer at the address it is to send messages to. */
  constructor(public code: string, detail?: string, public address = false) {
    super(detail ? `${code}: ${detail}` : code);
  }
}

/** Slack makes about one app a minute, so what it said of our address is kept for a second try. */
const ADDRESS_REFUSED_MS = 10 * 60_000;
let addressRefusedAt = 0;

/** Create the app from the manifest; returns its full credentials. Without the assistant's part where Slack cannot reach this ordi. */
export async function createSlackApp(configToken: string, workspaceName: string): Promise<SlackAppCreation> {
  if (!hasHttps()) throw new SlackManifestError('https_needed', `Slack takes only https addresses, and API_URL of this ordi is ${env.apiUrl}. Set API_URL to its https address first.`);
  if (publicApiUrl() && Date.now() - addressRefusedAt > ADDRESS_REFUSED_MS) {
    try {
      return await create(configToken, workspaceName, true);
    } catch (e) {
      if (!(e instanceof SlackManifestError) || !e.address) throw e;
      addressRefusedAt = Date.now();
    }
  }
  return create(configToken, workspaceName, false);
}

async function create(configToken: string, workspaceName: string, assistant: boolean): Promise<SlackAppCreation> {
  const res = await fetch(`${env.slackApiUrl}/apps.manifest.create`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${configToken}`,
      'Content-Type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify({ manifest: JSON.stringify(buildSlackManifest(workspaceName, { assistant })) }),
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 429) throw new SlackManifestError('ratelimited', 'Slack makes one app a minute. Wait a minute and try again');
  if (!res.ok) throw new SlackManifestError('http_error', String(res.status));
  const data = (await res.json()) as {
    ok?: boolean;
    error?: string;
    errors?: Array<{ message?: string; pointer?: string }>;
    app_id?: string;
    credentials?: { client_id?: string; client_secret?: string; signing_secret?: string };
  };
  if (!data.ok) {
    const detail = data.errors?.map((e) => e.message).filter(Boolean).join('; ');
    const address = assistant && !!data.errors?.length && data.errors.every((e) => /^\/settings\/(event_subscriptions|interactivity)\b/.test(e.pointer ?? ''));
    throw new SlackManifestError(data.error ?? 'unknown_error', detail || undefined, address);
  }
  const creds = data.credentials;
  if (!data.app_id || !creds?.client_id || !creds.client_secret || !creds.signing_secret) {
    throw new SlackManifestError('missing_credentials');
  }
  return {
    appId: data.app_id,
    clientId: creds.client_id,
    clientSecret: creds.client_secret,
    signingSecret: creds.signing_secret,
    assistant,
  };
}
