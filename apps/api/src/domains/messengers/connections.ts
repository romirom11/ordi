/**
 * The workspace's bot (plan 2026-12-24-006, R9): connecting it, how its
 * messages are fetched, and letting it go. The token is encrypted, and is in
 * no answer, log or error.
 */
import { getDb, schema, eq, and, inArray, isNull, ne, sql } from '@ordi/db';
import { ulid } from 'ulid';
import type { MessengerConnectInput, MessengerConnectionView, MessengerHealth, MessengerMode, MessengerProvider, MessengersSettingsView } from '@ordi/shared';
import type { Actor } from '../../context';
import { env } from '../../env';
import { err } from '../../lib/errors';
import { encrypt, generateToken, sha256 } from '../../lib/crypto';
import { writeActivity } from '../../core/activity';
import type { DbOrTx } from '../agents/runs';
import { detachChannel } from '../assistant/channel';
import { loadSettings } from '../assistant/settings';
import { notify } from '../assistant/service';
import { adapterOf, liveConnection, tokenOf, wakeMessengers, type ConnectionRow } from './store';

const { messengerConnections, messengerLinks, messengerLinkCodes, messengerUpdates, messengerMessages, assistantSettings, assistantConversations } = schema;

/** Where the messenger may send updates: only over https, and not to an address of this machine alone. */
export function webhookUrl(provider: MessengerProvider): string | null {
  try {
    const url = new URL(env.apiUrl);
    if (url.protocol !== 'https:' || /^(localhost|127\.|\[::1\])/.test(url.host)) return null;
    return `${env.apiUrl}/api/v1/messengers/${provider}/webhook`;
  } catch {
    return null;
  }
}

async function view(row: ConnectionRow): Promise<MessengerConnectionView> {
  const [people] = await getDb().db.select({ n: sql<number>`count(*)::int` }).from(messengerLinks)
    .where(and(eq(messengerLinks.provider, row.provider), eq(messengerLinks.botId, row.botId)));
  return {
    provider: row.provider as MessengerProvider,
    bot: { name: row.botName, username: row.botUsername, url: adapterOf(row.provider).openUrl({ username: row.botUsername }) },
    mode: row.mode as MessengerMode, health: row.health as MessengerHealth, lastError: row.health === 'ok' ? null : row.lastError,
    lastErrorAt: row.health === 'ok' ? null : row.lastErrorAt?.toISOString() ?? null, lastSeenAt: row.lastSeenAt?.toISOString() ?? null,
    linkedPeople: Number(people?.n ?? 0), connectedAt: row.connectedAt.toISOString(),
  };
}

export async function settingsView(): Promise<MessengersSettingsView> {
  const [row, settings] = await Promise.all([liveConnection('telegram'), loadSettings()]);
  return { telegram: row ? await view(row) : null, showAmounts: settings.messengerAmounts, webhookUrl: webhookUrl('telegram') };
}

/** Tells the messenger how its messages are fetched, and what to keep of that. Refused, nothing changes here. */
async function setUp(provider: MessengerProvider, token: string, mode: MessengerMode, opts: { drop: boolean }): Promise<{ webhookSecretHash: string | null }> {
  const adapter = adapterOf(provider);
  if (mode === 'polling') {
    const done = await adapter.usePolling(token, opts);
    if (!done.ok) throw err.domain(done.error);
    return { webhookSecretHash: null };
  }
  const url = webhookUrl(provider);
  if (!url) throw err.domain('A webhook needs a public https address: set API_URL to it, or let ordi ask Telegram for messages itself.');
  const secret = generateToken(32);
  const done = await adapter.useWebhook(token, url, secret, opts);
  if (!done.ok) throw err.domain(done.error);
  return { webhookSecretHash: sha256(secret) };
}

/** What waited for or from a bot that is not there any more: neither read nor sent. */
async function forgetWaiting(tx: DbOrTx, provider: string, keepBotId?: string): Promise<void> {
  await tx.update(messengerUpdates).set({ handledAt: sql`now()`, outcome: 'dropped', body: null })
    .where(and(eq(messengerUpdates.provider, provider), isNull(messengerUpdates.handledAt), ...(keepBotId ? [ne(messengerUpdates.botId, keepBotId)] : [])));
  await tx.update(messengerMessages).set({ status: 'dropped', body: null })
    .where(and(eq(messengerMessages.provider, provider), inArray(messengerMessages.status, ['pending', 'sending']), ...(keepBotId ? [ne(messengerMessages.botId, keepBotId)] : [])));
}

/** Connects the bot, or a new token of the one connected. Another bot starts without the links of the last. */
export async function connect(actor: Actor, provider: MessengerProvider, input: MessengerConnectInput): Promise<MessengersSettingsView> {
  const adapter = adapterOf(provider);
  const found = await adapter.identify(input.token);
  if (!found.ok) throw err.domain(found.error, { field: 'token' });
  const { bot } = found;
  if (!bot.username) throw err.domain('This bot has no username. Create it with @BotFather.', { field: 'token' });
  const { db } = getDb();
  const [before] = await db.select().from(messengerConnections).where(eq(messengerConnections.provider, provider));
  const same = before?.botId === bot.id;
  // What piled up while nobody read it is old news; a new token of the running bot loses nothing.
  const set = await setUp(provider, input.token, input.mode, { drop: !(same && before?.token) });
  if (before?.token && !same && before.mode === 'webhook') await adapter.usePolling(tokenOf(before), { drop: false });

  const values = {
    token: encrypt(input.token), botId: bot.id, botUsername: bot.username, botName: bot.name, mode: input.mode, ...set,
    health: 'ok', lastError: null, lastErrorAt: null, lastSeenAt: null, updateOffset: 0, leaseOwner: null, leaseUntil: null,
    connectedBy: actor.userId, connectedAt: new Date(),
  };
  const detached = await db.transaction(async (tx) => {
    await tx.insert(messengerConnections).values({ id: ulid(), provider, ...values })
      .onConflictDoUpdate({ target: messengerConnections.provider, set: values });
    let unlinked = 0;
    let conversations: string[] = [];
    if (before && !same) {
      unlinked = (await tx.delete(messengerLinks).where(and(eq(messengerLinks.provider, provider), ne(messengerLinks.botId, bot.id))).returning({ id: messengerLinks.id })).length;
      await tx.delete(messengerLinkCodes).where(eq(messengerLinkCodes.provider, provider));
      conversations = await detachChannel(tx, { channel: provider });
      await forgetWaiting(tx, provider, bot.id);
    }
    await writeActivity(tx, {
      entityType: 'messenger_connection', entityId: provider, action: 'connected', actorId: actor.userId, actorType: actor.actorType,
      after: { bot: `@${bot.username}`, mode: input.mode, ...(unlinked ? { unlinkedPeople: unlinked } : {}) },
    });
    return conversations;
  });
  await tellOwners(detached);
  wakeMessengers();
  return settingsView();
}

/** Switches how messages are fetched, or sets the same way up again after an error. */
export async function setMode(actor: Actor, provider: MessengerProvider, mode: MessengerMode): Promise<MessengersSettingsView> {
  const row = await liveConnection(provider);
  if (!row) throw err.notFound('No bot is connected');
  const set = await setUp(provider, tokenOf(row), mode, { drop: false });
  const { db } = getDb();
  await db.update(messengerConnections).set({ mode, ...set, health: 'ok', lastError: null, lastErrorAt: null, leaseOwner: null, leaseUntil: null }).where(eq(messengerConnections.id, row.id));
  if (mode !== row.mode) {
    await writeActivity(db, {
      entityType: 'messenger_connection', entityId: provider, action: 'updated', actorId: actor.userId, actorType: actor.actorType, before: { mode: row.mode }, after: { mode },
    });
  }
  wakeMessengers();
  return settingsView();
}

/**
 * Lets the bot go: nothing more is fetched or sent, and its token is
 * forgotten. The links wait for the same bot to come back.
 */
export async function disconnect(actor: Actor, provider: MessengerProvider): Promise<MessengersSettingsView> {
  const row = await liveConnection(provider);
  if (!row) throw err.notFound('No bot is connected');
  await getDb().db.transaction(async (tx) => {
    await tx.update(messengerConnections).set({ token: null, webhookSecretHash: null, leaseOwner: null, leaseUntil: null, health: 'ok', lastError: null, lastErrorAt: null, updateOffset: 0 })
      .where(eq(messengerConnections.id, row.id));
    await tx.delete(messengerLinkCodes).where(eq(messengerLinkCodes.provider, provider));
    await forgetWaiting(tx, provider);
    await writeActivity(tx, {
      entityType: 'messenger_connection', entityId: provider, action: 'disconnected', actorId: actor.userId, actorType: actor.actorType, before: { bot: `@${row.botUsername}`, mode: row.mode },
    });
  });
  // Best done, and not needed: a call that still comes is turned away without the secret.
  if (row.mode === 'webhook') await adapterOf(provider).usePolling(tokenOf(row), { drop: false });
  wakeMessengers();
  return settingsView();
}

/**
 * "Show amounts in messengers" (KD7). Switched off, the messengers leave every
 * conversation behind: a session that has read a figure may repeat it.
 */
export async function setShowAmounts(actor: Actor, showAmounts: boolean): Promise<MessengersSettingsView> {
  const before = await loadSettings();
  const { db } = getDb();
  const detached = await db.transaction(async (tx) => {
    await tx.insert(assistantSettings).values({ id: 'workspace', messengerAmounts: showAmounts, updatedBy: actor.userId })
      .onConflictDoUpdate({ target: assistantSettings.id, set: { messengerAmounts: showAmounts, updatedBy: actor.userId } });
    const conversations = showAmounts ? [] : await detachChannel(tx, {});
    if (conversations.length) await tx.update(messengerLinks).set({ conversationId: null }).where(inArray(messengerLinks.conversationId, conversations));
    if (before.messengerAmounts !== showAmounts) {
      await writeActivity(tx, {
        entityType: 'assistant_settings', entityId: 'workspace', action: 'updated', actorId: actor.userId, actorType: actor.actorType,
        before: { messengerAmounts: before.messengerAmounts }, after: { messengerAmounts: showAmounts },
      });
    }
    return conversations;
  });
  await tellOwners(detached);
  return settingsView();
}

/** The panels of the people whose conversations left a messenger. */
async function tellOwners(conversationIds: string[]): Promise<void> {
  if (!conversationIds.length) return;
  const rows = await getDb().db.select({ id: assistantConversations.id, ownerId: assistantConversations.ownerId }).from(assistantConversations).where(inArray(assistantConversations.id, conversationIds));
  for (const r of rows) notify(r.ownerId, r.id);
}
