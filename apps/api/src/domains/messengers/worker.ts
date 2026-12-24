/**
 * The messenger worker (plan 2026-12-24-006, KTD6): it fetches the bot's
 * messages, handles them and sends what waits.
 *
 * Every API process with workers runs one. Handling and sending share the
 * work through row locks. Fetching is one process's at a time: a lease in the
 * database picks it, and the updates are stored together with the new offset
 * in a transaction that checks the lease, so a process that lost it stores
 * nothing. A 409 from the messenger then means a reader outside this
 * installation: a second ordi, or a restored copy, with the same token.
 */
import { getDb, schema, eq, and, isNotNull, lt, notInArray, sql } from '@ordi/db';
import { ulid } from 'ulid';
import { MESSENGER_PROVIDERS, type MessengerHealth, type MessengerProvider } from '@ordi/shared';
import { logger } from '../../lib/logger';
import { strandedChannelConversations } from '../assistant/channel';
import { queueNextTurn, stopTurnsOfDeactivated } from '../assistant/service';
import { approvalsSettled, followProposals, handlePresses } from './approvals';
import { webhookUrl } from './connections';
import { caughtUpAt, handleChat, handlingFailed, LATE_MS, storeUpdates, waitingChats, webhookCaughtUp } from './inbox';
import { deliverMessages } from './outbox';
import { adapterOf, errorKind, liveConnection, onMessengerWake, tokenOf, type ConnectionRow } from './store';
import { followSuggestions, offerSuggestions } from './suggestions';
import { showProgress } from './turns';
import { releaseHearings, voicesHeard } from './voices';

const { messengerConnections, messengerUpdates, messengerMessages, messengerThreads, messengerLinkCodes, suggestionDeliveries } = schema;

/** Longer than a long poll lasts, so the lease never runs out under one. */
const LEASE_SECONDS = 75;
const TYPING_MS = 4_500;
/** How long stopping waits for approved actions and voice messages under way. */
const STOP_WAIT_MS = 10_000;
const SWEEP_MS = 30_000;
/** How often it is asked whether a place was given out. */
const OFFER_MS = 15_000;
const PRUNE_MS = 3_600_000;
/** What is kept of handled updates and settled messages: enough to know a repeat and to go on from a reply. */
const KEEP_UPDATES_DAYS = 7;
const KEEP_MESSAGES_DAYS = 90;
/** Pauses after a failure to fetch, by how many came in a row. */
const UNREACHABLE_MS = [2_000, 5_000, 15_000, 30_000, 60_000];
const CONFLICT_MS = [3_000, 30_000, 60_000, 180_000, 600_000];
const TOKEN_MS = 300_000;

/** Takes or keeps the lease; null when another process holds it, or nothing is polled. */
export async function takeLease(provider: MessengerProvider, owner: string): Promise<ConnectionRow | null> {
  const [row] = await getDb().db.update(messengerConnections)
    .set({ leaseOwner: owner, leaseUntil: sql`now() + make_interval(secs => ${LEASE_SECONDS})` })
    .where(and(
      eq(messengerConnections.provider, provider), eq(messengerConnections.mode, 'polling'), isNotNull(messengerConnections.token),
      sql`(${messengerConnections.leaseOwner} = ${owner} or ${messengerConnections.leaseUntil} is null or ${messengerConnections.leaseUntil} < now())`,
    )).returning();
  return row ?? null;
}

async function releaseLease(owner: string): Promise<void> {
  await getDb().db.update(messengerConnections).set({ leaseOwner: null, leaseUntil: null }).where(eq(messengerConnections.leaseOwner, owner));
}

/** The row as it was fetched for, still ours. */
const stillMine = (row: ConnectionRow, owner: string) => and(
  eq(messengerConnections.id, row.id), eq(messengerConnections.leaseOwner, owner), sql`${messengerConnections.leaseUntil} > now()`,
  eq(messengerConnections.botId, row.botId), eq(messengerConnections.updateOffset, row.updateOffset), eq(messengerConnections.mode, 'polling'), isNotNull(messengerConnections.token),
);

export type FetchResult = { stored: number } | { failed: MessengerHealth; afterSeconds: number | null } | 'lost';

/** One request for messages, and what it brought stored with the new offset, or not at all. */
export async function fetchOnce(row: ConnectionRow, owner: string, signal: AbortSignal): Promise<FetchResult> {
  const got = await adapterOf(row.provider).poll(tokenOf(row), row.updateOffset, signal);
  if (signal.aborted) return 'lost';
  const { db } = getDb();
  if (!got.ok) {
    // Kept at once, shown once it matters (showFailure).
    await db.update(messengerConnections).set({ lastError: got.error, lastErrorAt: sql`now()` }).where(eq(messengerConnections.id, row.id));
    return { failed: got.kind === 'conflict' ? 'conflict' : got.kind === 'token' ? 'refused' : 'unreachable', afterSeconds: got.afterSeconds };
  }
  // After a gap, all that piled up at the messenger is late: the next pages of it too, so the gap ends with the last one.
  const late = Date.now() - caughtUpAt(row).getTime() > LATE_MS;
  const kept = await db.transaction(async (tx) => {
    const [mine] = await tx.update(messengerConnections).set({
      updateOffset: got.nextOffset, ...(late && got.more ? {} : { lastSeenAt: sql`now()` }), leaseUntil: sql`now() + make_interval(secs => ${LEASE_SECONDS})`,
      // Two installations each get through now and then: one good answer does not end a conflict.
      health: sql`case when ${messengerConnections.health} = 'conflict' and ${messengerConnections.lastErrorAt} > now() - interval '3 minutes' then 'conflict' else 'ok' end`,
    }).where(stillMine(row, owner)).returning({ id: messengerConnections.id });
    if (!mine) return false;
    await storeUpdates(tx, row, got.messages, late);
    return true;
  });
  return kept ? { stored: got.messages.length } : 'lost';
}

async function showFailure(row: ConnectionRow, health: MessengerHealth, error?: string): Promise<void> {
  await getDb().db.update(messengerConnections).set({ health, ...(error ? { lastError: error, lastErrorAt: sql`now()` } : {}) })
    .where(and(eq(messengerConnections.id, row.id), eq(messengerConnections.botId, row.botId), isNotNull(messengerConnections.token)));
}

/** Old rows whose text is gone already. */
async function prune(): Promise<void> {
  const { db } = getDb();
  await db.delete(messengerUpdates).where(and(isNotNull(messengerUpdates.handledAt), lt(messengerUpdates.receivedAt, sql`now() - make_interval(days => ${KEEP_UPDATES_DAYS})`)));
  await db.delete(messengerMessages).where(and(notInArray(messengerMessages.status, ['pending', 'sending']), lt(messengerMessages.createdAt, sql`now() - make_interval(days => ${KEEP_MESSAGES_DAYS})`)));
  await db.delete(messengerThreads).where(lt(messengerThreads.createdAt, sql`now() - make_interval(days => ${KEEP_MESSAGES_DAYS})`));
  // Asked of the day they are of, whatever the time zone.
  await db.delete(suggestionDeliveries).where(lt(suggestionDeliveries.createdAt, sql`now() - interval '7 days'`));
  await db.delete(messengerLinkCodes).where(lt(messengerLinkCodes.expiresAt, sql`now() - interval '1 day'`));
}

/** Handles and sends until nothing is due. Answers when to look again, in milliseconds. */
export async function workOnce(provider: MessengerProvider): Promise<number> {
  const connection = await liveConnection(provider);
  if (!connection) return 5_000;
  let again = 1_000;
  // First, and what they start is not waited for: a button shows a wait, an approved action may take minutes.
  await handlePresses(connection);
  const seen: string[] = [];
  for (;;) {
    const chats = await waitingChats(connection, seen);
    if (!chats.length) break;
    seen.push(...chats);
    await Promise.all(chats.map(async (chatId) => {
      try {
        const more = await handleChat(provider, chatId);
        if (more !== null) again = Math.min(again, more);
      } catch (e) {
        await handlingFailed(provider, chatId, e);
      }
    }));
  }
  await followProposals(connection);
  await followSuggestions(connection);
  await deliverMessages(provider);
  return again;
}

/** Turns nobody queued: stored by a process that died before it did. And those of people deactivated since. */
export async function sweepStranded(provider: MessengerProvider, olderThan = new Date(Date.now() - 20_000)): Promise<void> {
  await stopTurnsOfDeactivated();
  let after = '';
  for (;;) {
    const page = await strandedChannelConversations(provider, olderThan, after);
    if (!page.length) return;
    after = page.at(-1)!;
    // One that fails does not keep the others waiting.
    for (const id of page) await queueNextTurn(id, { automatic: true }).catch((e: unknown) => logger.error({ provider, conversationId: id, ...errorKind(e) }, 'messenger turn not queued'));
  }
}

/** A pause that ends early when woken or stopped. */
class Pause {
  private end: (() => void) | null = null;
  private woken = false;
  wake = (): void => { if (this.end) this.end(); else this.woken = true; };
  async wait(ms: number): Promise<void> {
    if (this.woken || ms <= 0) { this.woken = false; await new Promise((r) => { setImmediate(r); }); return; }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.end = () => { clearTimeout(timer); resolve(); };
    });
    this.end = null;
    this.woken = false;
  }
}

/** Starts the worker. Stopping aborts the open request, gives the lease back and waits for what is under way. */
export function startMessengerWorker(): () => Promise<void> {
  const owner = ulid();
  const abort = new AbortController();
  const stopped = () => abort.signal.aborted;
  const loops = MESSENGER_PROVIDERS.flatMap((provider) => {
    const fetching = new Pause();
    const working = new Pause();
    const unsubscribe = onMessengerWake(() => { working.wake(); fetching.wake(); });
    abort.signal.addEventListener('abort', () => { unsubscribe(); fetching.wake(); working.wake(); });

    const fetchLoop = async () => {
      let failures: { health: MessengerHealth; count: number } | null = null;
      while (!stopped()) {
        try {
          const row = await takeLease(provider, owner);
          if (!row) { failures = null; await fetching.wait(5_000); continue; }
          const got = await fetchOnce(row, owner, abort.signal);
          if (got === 'lost') { failures = null; await fetching.wait(1_000); continue; }
          if ('stored' in got) {
            failures = null;
            if (got.stored) working.wake();
            // An answer at once with nothing in it is not a long poll: a stand-in, or a server that cut it short.
            else await fetching.wait(200);
            continue;
          }
          const count: number = failures?.health === got.failed ? failures.count + 1 : 1;
          failures = { health: got.failed, count };
          // One 409 is our own last request still open somewhere, one timeout is the network.
          if (got.failed === 'refused' || count > 1) await showFailure(row, got.failed);
          const pauses = got.failed === 'conflict' ? CONFLICT_MS : UNREACHABLE_MS;
          const pause = got.failed === 'refused' ? TOKEN_MS : pauses[Math.min(count - 1, pauses.length - 1)]!;
          await fetching.wait(got.afterSeconds ? got.afterSeconds * 1000 : pause);
        } catch (e) {
          logger.error({ provider, ...errorKind(e) }, 'messenger fetch failed');
          await fetching.wait(5_000);
        }
      }
    };

    const workLoop = async () => {
      while (!stopped()) {
        let again = 5_000;
        try { again = await workOnce(provider); } catch (e) { logger.error({ provider, ...errorKind(e) }, 'messenger work failed'); }
        if (!stopped()) await working.wait(again);
      }
    };

    /** The slow rounds, each on its own time. */
    const roundsLoop = async () => {
      let swept = 0;
      let offered = 0;
      let pruned = 0;
      const pause = new Pause();
      abort.signal.addEventListener('abort', pause.wake);
      while (!stopped()) {
        try {
          const connection = await liveConnection(provider);
          if (connection) {
            await showProgress(connection);
            if (Date.now() - swept > SWEEP_MS) { swept = Date.now(); await sweepStranded(provider); }
            if (Date.now() - offered > OFFER_MS) { offered = Date.now(); if (await offerSuggestions(connection)) working.wake(); }
            if (connection.mode === 'webhook') await checkWebhook(connection);
          }
          if (Date.now() - pruned > PRUNE_MS) { pruned = Date.now(); await prune(); }
        } catch (e) { logger.error({ provider, ...errorKind(e) }, 'messenger round failed'); }
        if (!stopped()) await pause.wait(TYPING_MS);
      }
    };
    return [...(adapterOf(provider).modes.includes('polling') ? [fetchLoop()] : []), workLoop(), roundsLoop()];
  });
  logger.info('messenger worker started');
  return async () => {
    abort.abort();
    await Promise.allSettled(loops);
    // One that takes longer than this is left: its proposal says what is known of it.
    await Promise.race([Promise.all([approvalsSettled(), voicesHeard()]), new Promise((r) => { setTimeout(r, STOP_WAIT_MS).unref(); })]);
    await releaseHearings().catch(() => {});
    await releaseLease(owner).catch(() => {});
  };
}

const webhookCheckedAt = new Map<string, number>();
/** Every two minutes, well within LATE_MS: does the messenger still send here, does it get through, and have we got it all? */
export async function checkWebhook(connection: ConnectionRow, now = false): Promise<void> {
  if (!now && Date.now() - (webhookCheckedAt.get(connection.provider) ?? 0) < 120_000) return;
  webhookCheckedAt.set(connection.provider, Date.now());
  const url = webhookUrl(connection.provider as MessengerProvider);
  if (!url) return showFailure(connection, 'refused', 'API_URL is no longer a public https address');
  const asked = new Date();
  const state = await adapterOf(connection.provider).checkWebhook(tokenOf(connection), url);
  if (state.backlog?.waiting === 0) await webhookCaughtUp(connection, asked);
  if (state.ok) await showFailure(connection, 'ok');
  else await showFailure(connection, state.kind === 'token' ? 'refused' : state.kind, state.error);
}
