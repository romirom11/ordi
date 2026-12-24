/**
 * The assistant in messengers (plan 2026-12-24-006). Connecting the bot needs
 * `agents.manage`; linking an account of one's own needs `assistant.use`.
 * Every write is a signed-in session's: an API token must not open a second
 * way in for whoever holds it. Only whether suggestions go to an account that
 * is linked already may be changed with a token, like the suggestion settings. The webhook is public and proves itself with
 * the secret the messenger was given.
 */
import { timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import { getDb } from '@ordi/db';
import { messengerConnectInputSchema, messengerLinkPatchSchema, messengerModeInputSchema, messengerSettingsInputSchema, type MessengerProvider } from '@ordi/shared';
import type { AppEnv } from '../../context';
import { err } from '../../lib/errors';
import { sha256 } from '../../lib/crypto';
import { requireAuth, requireSession, currentActor } from '../../core/auth';
import { guard } from '../../core/rbac';
import { registerChannelHooks } from '../assistant/channel-hooks';
import * as connections from './connections';
import * as links from './links';
import { storeUpdates } from './inbox';
import { adapterOf, isProvider, liveConnection, wakeMessengers } from './store';
import { messengerChannelHooks } from './turns';

registerChannelHooks(messengerChannelHooks);

function providerOf(value: string): MessengerProvider {
  if (!isProvider(value)) throw err.notFound('No such messenger');
  return value;
}

export function messengersRoutes() {
  const app = new Hono<AppEnv>();
  app.use('*', requireAuth);

  app.get('/', guard('agents.manage'), async (c) => c.json(await connections.settingsView()));

  app.patch('/settings', guard('agents.manage'), requireSession, async (c) => {
    const { showAmounts } = messengerSettingsInputSchema.parse(await c.req.json());
    return c.json(await connections.setShowAmounts(currentActor(c), showAmounts));
  });

  app.get('/mine', guard('assistant.use'), async (c) => c.json({ data: await links.myMessengers(currentActor(c)) }));

  app.post('/:provider/link-code', guard('assistant.use'), requireSession, async (c) =>
    c.json(await links.createLinkCode(currentActor(c), providerOf(c.req.param('provider'))), 201));

  app.patch('/:provider/link', guard('assistant.use'), async (c) => {
    const { suggestions } = messengerLinkPatchSchema.parse(await c.req.json());
    return c.json({ data: await links.setSuggestions(currentActor(c), providerOf(c.req.param('provider')), suggestions) });
  });

  app.delete('/:provider/link', guard('assistant.use'), requireSession, async (c) => {
    await links.unlinkMine(currentActor(c), providerOf(c.req.param('provider')));
    return c.json({ ok: true });
  });

  app.put('/:provider', guard('agents.manage'), requireSession, async (c) => {
    const provider = providerOf(c.req.param('provider'));
    // An app connected in Settings → Integrations brings its token: there is nothing to paste.
    const input = adapterOf(provider).installed ? undefined : messengerConnectInputSchema.parse(await c.req.json());
    return c.json(await connections.connect(currentActor(c), provider, input));
  });

  app.patch('/:provider', guard('agents.manage'), requireSession, async (c) => {
    const provider = providerOf(c.req.param('provider'));
    return c.json(await connections.setMode(currentActor(c), provider, messengerModeInputSchema.parse(await c.req.json()).mode));
  });

  app.delete('/:provider', guard('agents.manage'), requireSession, async (c) =>
    c.json(await connections.disconnect(currentActor(c), providerOf(c.req.param('provider')))));

  return app;
}

/** An update is a few kilobytes; nothing here reads more. */
const MAX_BODY = 256 * 1024;

/** What the messenger calls with each update, when it is not asked for them. Public. */
export function messengerWebhookRoutes() {
  const app = new Hono<AppEnv>();
  app.post('/telegram/webhook', async (c) => {
    const connection = await liveConnection('telegram');
    const given = Buffer.from(sha256(c.req.header('x-telegram-bot-api-secret-token') ?? ''));
    // Compared even when there is nothing to compare with: every refusal is the same one.
    const expected = Buffer.from(connection?.webhookSecretHash ?? sha256(''));
    const known = timingSafeEqual(given, expected) && !!connection?.webhookSecretHash && connection.mode === 'webhook';
    if (!known) return c.json({ ok: false }, 401);
    if (Number(c.req.header('content-length') ?? 0) > MAX_BODY) return c.json({ ok: false }, 413);
    const raw = await c.req.text();
    if (raw.length > MAX_BODY) return c.json({ ok: false }, 413);
    let update: unknown;
    try { update = JSON.parse(raw); } catch { return c.json({ ok: true }); }
    const message = adapterOf('telegram').read(update, { id: connection.botId });
    // Not a sign that everything before it is here: that is asked of the messenger (webhookCaughtUp).
    if (message) await storeUpdates(getDb().db, connection, [message]);
    wakeMessengers();
    return c.json({ ok: true });
  });
  return app;
}
