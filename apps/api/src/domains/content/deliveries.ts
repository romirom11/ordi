/**
 * ordi publishing by itself (plan 2026-12-24-004, U5, R14-R16, KD6, KD7).
 *
 * - An account is connected to a channel by somebody who may edit the brand.
 *   Connecting it to another channel withdraws the approvals on it, as a
 *   changed handle does.
 * - An approved publication is claimed once: `content_deliveries` is unique
 *   per approval, and the claim holds the publication's row, so no edit
 *   slips between what was approved and what is sent (delivery-hold.ts).
 * - Only the approved snapshot is read: its parts and pinned media.
 * - Before a request leaves, its step is written down; its result clears it.
 *   Whatever stops in between leaves a row that says "maybe", and ordi never
 *   sends that one again. A person looks at the channel and settles it.
 * - On its own ordi sends only what was approved after the channel was
 *   connected, at its time or up to an hour late. Anything else waits for
 *   "Publish now".
 */
import { getDb, schema, eq, and, asc, desc, gt, inArray, isNull, isNotNull, lt, lte, sql } from '@ordi/db';
import { ulid } from 'ulid';
import type { z } from 'zod';
import type { contentChannelInputSchema, contentDeliverySettleSchema } from '@ordi/shared';
import type { Actor } from '../../context';
import { writeActivity } from '../../core/activity';
import { publishEvent } from '../../core/events';
import { moduleEnabled } from '../../core/modules';
import { decrypt, encrypt } from '../../lib/crypto';
import { err } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { getObject } from '../../lib/s3';
import { assertBrand, assertBrandWriter, assertItem, assertItemWriter } from './access';
import { CHANGED_SINCE_APPROVAL, cardView, eventPayload, loadAccount, type ContentItemView, type ContentSnapshot } from './items';
import { withdrawApprovalsOn } from './service';
import { publisherFor } from './publishers';
import { problemText, type PublishStep, type SentMessage } from './publishers/types';
import { AUTO_LATE_MS, filesOf, sendsItself } from './delivery-state';

const {
  contentAccounts, contentBrands, contentChannels, contentDeliveries, contentItemApprovals, contentItems,
  contentNetworks, projects,
} = schema;

type Tx = Parameters<Parameters<ReturnType<typeof getDb>['db']['transaction']>[0]>[0];
type DeliveryRow = typeof contentDeliveries.$inferSelect;
/** Per step already in the channel: its messages. */
type Sent = Array<{ messages: SentMessage[] }>;

const MINUTE = 60_000;
/** A run that wrote nothing for this long is dead: longer than one request may take (publishers/telegram.ts). */
const LEASE_MS = 10 * MINUTE;
const MOST_ATTEMPTS = 8;
const DISCONNECTED = 'The channel was disconnected';
/** How many accounts are published to at once; one account's publications go one after another. */
const AT_ONCE = 4;

// ── The channel ──

export async function connectChannel(actor: Actor, accountId: string, input: z.infer<typeof contentChannelInputSchema>): Promise<void> {
  const account = await loadAccount(accountId);
  await assertBrand(actor, account.brandId, 'member');
  assertBrandWriter(actor);
  const { db } = getDb();
  const [[network], [before]] = await Promise.all([
    db.select({ kind: contentNetworks.kind, name: contentNetworks.name }).from(contentNetworks).where(eq(contentNetworks.id, account.networkId)),
    db.select().from(contentChannels).where(eq(contentChannels.accountId, accountId)),
  ]);
  const publisher = publisherFor(network?.kind);
  if (!publisher) throw err.domain(`ordi does not publish to ${network?.name ?? 'this network'} by itself: publish by hand from Content → To publish`);
  if (account.archivedAt) throw err.domain(`The account ${account.handle} is archived`);
  const token = input.token ?? (before?.token ? decrypt(before.token) : null);
  if (!token) throw err.validation('Paste the bot token from @BotFather', { field: 'token' });
  const info = await publisher.verify(token, input.channel);
  // The bot may post in channels this person has nothing to do with: a token nobody pasted now stays with its channel.
  if (!input.token && info.chatId !== before!.chatId) throw err.validation('Paste the bot token to connect another channel', { field: 'token' });
  await db.transaction(async (tx) => {
    // The account's row first, as every writer of its destination takes it (service.ts, updateAccount).
    const [held] = await tx.select().from(contentAccounts).where(eq(contentAccounts.id, accountId)).for('update');
    if (!held || held.networkId !== account.networkId || held.archivedAt) throw err.conflict('The account changed meanwhile: open the brand again');
    const [was] = await tx.select().from(contentChannels).where(eq(contentChannels.accountId, accountId)).for('update');
    // A saved token was read before Telegram was asked: disconnected or replaced meanwhile, it is not written back.
    if (!input.token && (was?.token !== before!.token || was.chatId !== before!.chatId)) throw err.conflict('The channel was changed meanwhile: open the brand again');
    const same = was?.chatId === info.chatId;
    if (was && !same) await withdrawApprovalsOn(tx, actor, accountId, ['channel']);
    const now = new Date();
    const set = {
      kind: network!.kind, token: encrypt(token), chatId: info.chatId, title: info.title, username: info.username, botUsername: info.botUsername,
      connectedBy: actor.userId,
      // A new token for the channel it was already sending to changes nothing about what was approved for it.
      connectedAt: was?.token && same ? was.connectedAt : now, updatedAt: now,
    };
    await tx.insert(contentChannels).values({ accountId, ...set }).onConflictDoUpdate({ target: contentChannels.accountId, set });
    await writeActivity(tx, {
      entityType: 'content_brand', entityId: account.brandId, action: 'channel_connected',
      before: was?.token ? { channel: was.title } : null, after: { account: account.handle, channel: info.title, bot: info.botUsername },
      actorId: actor.userId, actorType: actor.actorType,
    });
  });
}

export async function disconnectChannel(actor: Actor, accountId: string): Promise<void> {
  const account = await loadAccount(accountId);
  await assertBrand(actor, account.brandId, 'member');
  assertBrandWriter(actor);
  await getDb().db.transaction(async (tx) => {
    await tx.select({ id: contentAccounts.id }).from(contentAccounts).where(eq(contentAccounts.id, accountId)).for('update');
    const [was] = await tx.select().from(contentChannels).where(eq(contentChannels.accountId, accountId)).for('update');
    if (!was?.token) return;
    const [busy] = await tx.select({ id: contentDeliveries.id }).from(contentDeliveries)
      .where(and(eq(contentDeliveries.accountId, accountId), eq(contentDeliveries.status, 'sending'))).limit(1);
    if (busy) throw err.domain('ordi is publishing to this channel right now: try again in a minute');
    await tx.update(contentChannels).set({ token: null, updatedAt: new Date() }).where(eq(contentChannels.accountId, accountId));
    // Connected again, it does not pick these up by itself: they may have been published by hand since.
    await tx.update(contentDeliveries).set({ status: 'failed', nextAttemptAt: null, error: DISCONNECTED, updatedAt: new Date() })
      .where(and(eq(contentDeliveries.accountId, accountId), eq(contentDeliveries.status, 'waiting')));
    await writeActivity(tx, {
      entityType: 'content_brand', entityId: account.brandId, action: 'channel_disconnected',
      before: { account: account.handle, channel: was.title }, after: null, actorId: actor.userId, actorType: actor.actorType,
    });
  });
}

// ── Claiming ──

const approvalOf = async (tx: Pick<Tx, 'select'>, itemId: string) => (await tx.select().from(contentItemApprovals)
  .where(eq(contentItemApprovals.itemId, itemId)).orderBy(desc(contentItemApprovals.createdAt)).limit(1))[0];

/**
 * Takes an approved publication to send: its account and channel under a
 * share lock, its own row under a write lock, in the order every other
 * writer takes them. Null when there is nothing to send on ordi's own; a
 * person who asked is told why instead.
 */
async function claim(itemId: string, by: { actor: Actor; snapshotHash: string } | null, now = new Date()): Promise<{ id: string; lease: string } | null> {
  const { db } = getDb();
  const lease = ulid();
  const no = (why: () => Error): null => { if (by) throw why(); return null; };
  return db.transaction(async (tx) => {
    const [seen] = await tx.select({ accountId: contentItems.accountId }).from(contentItems).where(eq(contentItems.id, itemId));
    if (!seen) return no(() => err.notFound('Publication not found'));
    const [account] = await tx.select().from(contentAccounts).where(eq(contentAccounts.id, seen.accountId)).for('share');
    const [channel] = await tx.select().from(contentChannels).where(eq(contentChannels.accountId, seen.accountId)).for('share');
    const [item] = await tx.select().from(contentItems).where(eq(contentItems.id, itemId)).for('update');
    const [home] = await tx.select({ brandDeleted: contentBrands.deletedAt, projectDeleted: projects.deletedAt }).from(contentBrands)
      .innerJoin(projects, eq(projects.id, contentBrands.projectId)).where(eq(contentBrands.id, item!.brandId));
    if (!item || item.deletedAt || !home || home.brandDeleted || home.projectDeleted || item.accountId !== seen.accountId) return no(() => err.notFound('Publication not found'));
    const approval = await approvalOf(tx, itemId);
    if (item.status !== 'approved' || !approval) return no(() => err.conflict(`${CHANGED_SINCE_APPROVAL} (It is ${item.status} now.)`, { status: item.status }));
    if (by && approval.snapshotHash !== by.snapshotHash) return no(() => err.conflict(CHANGED_SINCE_APPROVAL, { status: item.status }));
    if (!channel?.token || !account || account.archivedAt) return no(() => err.domain('The account is not connected to a channel: connect it on the brand card, or publish by hand'));
    const auto = sendsItself({ item, approvedAt: approval.createdAt, channel, archived: false }, now);
    // Read again under the lock: it may have been moved to another day since the job picked it.
    if (!by && (auto !== 'yes' || item.publishAt! > now)) return null;
    if (auto === 'type') return no(() => err.domain(problemText({ code: 'type', type: item.type })));

    const [existing] = await tx.select().from(contentDeliveries).where(eq(contentDeliveries.approvalId, approval.id)).for('update');
    if (!existing) {
      const id = ulid();
      await tx.insert(contentDeliveries).values({
        id, approvalId: approval.id, itemId, accountId: account.id, chatId: channel.chatId, lease, leasedAt: now, startedBy: by?.actor.userId ?? null,
      });
      return { id, lease };
    }
    if (!by) return null;
    if (existing.status === 'sending') return no(() => err.domain('ordi is publishing this right now'));
    if (existing.status === 'unknown') return no(() => err.domain('It may already be in the channel: look there and settle it first'));
    if (existing.status === 'published') return no(() => err.conflict('This publication is already published', { status: item.status }));
    // What is left of a publication goes where its first part went.
    if ((existing.sent as Sent).length && existing.chatId !== channel.chatId) return no(() => err.domain('Its first part went to another channel: settle it on its card first'));
    await tx.update(contentDeliveries).set({
      status: 'sending', chatId: channel.chatId, attempts: 0, nextAttemptAt: null, error: null, lease, leasedAt: now, startedBy: by.actor.userId, updatedAt: now,
    }).where(eq(contentDeliveries.id, existing.id));
    return { id: existing.id, lease };
  });
}

/** A waiting one whose time came: taken only while the approval it was made for still stands. */
async function claimWaiting(row: DeliveryRow, now: Date): Promise<{ id: string; lease: string } | null> {
  const lease = ulid();
  const claimed = { id: row.id, lease };
  const late = await getDb().db.transaction(async (tx) => {
    // The same locks in the same order as a first claim, so disconnecting either waits for it or cancels it first.
    await tx.select({ id: contentAccounts.id }).from(contentAccounts).where(eq(contentAccounts.id, row.accountId)).for('share');
    await tx.select({ id: contentChannels.accountId }).from(contentChannels).where(eq(contentChannels.accountId, row.accountId)).for('share');
    const [item] = await tx.select().from(contentItems).where(eq(contentItems.id, row.itemId)).for('update');
    const [held] = await tx.select().from(contentDeliveries).where(eq(contentDeliveries.id, row.id)).for('update');
    // Another worker may have tried it since, and been told to wait longer.
    if (!held || held.status !== 'waiting' || held.nextAttemptAt! > now) return null;
    const approval = await approvalOf(tx, row.itemId);
    if (!item || item.deletedAt || item.status !== 'approved' || approval?.id !== held.approvalId) {
      await tx.update(contentDeliveries).set({ status: 'failed', nextAttemptAt: null, error: 'It was changed before it could be sent', updatedAt: now }).where(eq(contentDeliveries.id, row.id));
      return null;
    }
    await tx.update(contentDeliveries).set({ status: 'sending', lease, leasedAt: now, updatedAt: now }).where(eq(contentDeliveries.id, row.id));
    return held.nextAttemptAt! <= new Date(now.getTime() - AUTO_LATE_MS);
  });
  if (late === null) return null;
  // ordi was down when it should have tried again: as with a first send, a person decides whether it still goes out (KD7).
  if (late) { await stop(claimed, 'failed', 'ordi was not running when it should have tried again'); return null; }
  return claimed;
}

// ── Sending ──

async function bodiesOf(step: PublishStep): Promise<Uint8Array[]> {
  const out: Uint8Array[] = [];
  for (const f of step.files) {
    const object = await getObject(f.fileKey);
    if (!object) throw new Error('File storage is not set up');
    out.push(new Uint8Array(await new Response(object.body).arrayBuffer()));
  }
  return out;
}

/** Writes to a delivery only while this run holds it. False: another run took it over. */
async function update(claimed: { id: string; lease: string }, set: Partial<DeliveryRow>): Promise<boolean> {
  const rows = await getDb().db.update(contentDeliveries).set({ ...set, updatedAt: new Date() })
    .where(and(eq(contentDeliveries.id, claimed.id), eq(contentDeliveries.lease, claimed.lease), eq(contentDeliveries.status, 'sending')))
    .returning({ id: contentDeliveries.id });
  return rows.length > 0;
}

/** Ends a run that did not publish: what happened, in the trail and to whoever publishes it. */
async function stop(claimed: { id: string; lease: string }, status: 'failed' | 'unknown', error: string): Promise<void> {
  await getDb().db.transaction(async (tx) => {
    const [row] = await tx.update(contentDeliveries)
      // An unknown step stays marked: it is the one to look for in the channel.
      .set({ status, error, nextAttemptAt: null, ...(status === 'failed' ? { sendingStep: null } : {}), updatedAt: new Date() })
      .where(and(eq(contentDeliveries.id, claimed.id), eq(contentDeliveries.lease, claimed.lease), eq(contentDeliveries.status, 'sending')))
      .returning();
    if (!row) return;
    const [home] = await tx.select({ item: contentItems, brand: contentBrands }).from(contentItems)
      .innerJoin(contentBrands, eq(contentBrands.id, contentItems.brandId)).where(eq(contentItems.id, row.itemId));
    await publishEvent(tx, {
      type: 'content.publish_failed', aggregateType: 'content_item', aggregateId: row.itemId,
      payload: eventPayload(home!.item, home!.brand, { outcome: status, startedBy: row.startedBy }), actorId: null, actorType: 'system',
    });
    await writeActivity(tx, {
      entityType: 'content_item', entityId: row.itemId, action: 'publish_failed', after: { outcome: status, error, sent: (row.sent as Sent).length, steps: row.steps },
      actorId: row.startedBy, actorType: 'system',
    });
  });
}

/** Everything is in the channel: the publication is published, with the link of its first message. */
async function finish(tx: Tx, row: DeliveryRow, hash: string, url: string): Promise<void> {
  const now = new Date();
  await tx.update(contentDeliveries).set({ status: 'published', sendingStep: null, nextAttemptAt: null, error: null, updatedAt: now }).where(eq(contentDeliveries.id, row.id));
  // Held since the claim (delivery-hold.ts), so it is still what was approved.
  const [item] = await tx.update(contentItems).set({ status: 'published', publishedUrl: url, publishedAt: now, updatedAt: now })
    .where(and(eq(contentItems.id, row.itemId), eq(contentItems.status, 'approved'))).returning();
  if (!item) return;
  const [brand] = await tx.select().from(contentBrands).where(eq(contentBrands.id, item.brandId));
  // A post or a thread carries no lead's touch (crm-links.ts), so there is none to complete.
  await publishEvent(tx, {
    type: 'content.published', aggregateType: 'content_item', aggregateId: item.id,
    payload: eventPayload(item, brand!, { snapshotHash: hash, publishedUrl: url }), actorId: row.startedBy, actorType: row.startedBy ? 'user' : 'system',
  });
  await writeActivity(tx, {
    entityType: 'content_item', entityId: item.id, action: 'published',
    before: { status: 'approved' }, after: { status: 'published', publishedUrl: url, snapshotHash: hash, by: 'ordi' },
    actorId: row.startedBy, actorType: 'system',
  });
}

const urlOf = (sent: Sent): string | null => sent.flatMap((s) => s.messages).find((m) => m.url)?.url ?? null;

/** A run's delivery with everything it depends on, as it is now; null once another run took it over. */
async function load(claimed: { id: string; lease: string }) {
  const [row] = await getDb().db.select({
    d: contentDeliveries, approval: contentItemApprovals, channel: contentChannels, networkKind: contentNetworks.kind,
    archivedAt: contentAccounts.archivedAt, itemDeleted: contentItems.deletedAt, brandDeleted: contentBrands.deletedAt, projectDeleted: projects.deletedAt,
  }).from(contentDeliveries)
    .innerJoin(contentItemApprovals, eq(contentItemApprovals.id, contentDeliveries.approvalId))
    .innerJoin(contentChannels, eq(contentChannels.accountId, contentDeliveries.accountId))
    .innerJoin(contentAccounts, eq(contentAccounts.id, contentDeliveries.accountId))
    .innerJoin(contentNetworks, eq(contentNetworks.id, contentAccounts.networkId))
    .innerJoin(contentItems, eq(contentItems.id, contentDeliveries.itemId))
    .innerJoin(contentBrands, eq(contentBrands.id, contentItems.brandId))
    .innerJoin(projects, eq(projects.id, contentBrands.projectId))
    .where(and(eq(contentDeliveries.id, claimed.id), eq(contentDeliveries.lease, claimed.lease)));
  return row ?? null;
}

/** Why nothing more of it may be sent; null while it may. */
function halted(row: NonNullable<Awaited<ReturnType<typeof load>>>): string | null {
  if (row.archivedAt || row.itemDeleted || row.brandDeleted || row.projectDeleted) return 'Its account, brand or project is no longer in use';
  if (!row.channel.token || row.channel.chatId !== row.d.chatId || row.networkKind !== row.channel.kind) return DISCONNECTED;
  return null;
}

async function run(claimed: { id: string; lease: string }): Promise<void> {
  const { db } = getDb();
  const row = await load(claimed);
  if (!row) return;
  const publisher = publisherFor(row.channel.kind);
  const why = halted(row);
  if (why || !publisher) return stop(claimed, 'failed', why ?? DISCONNECTED);
  const snapshot = row.approval.snapshot as ContentSnapshot;
  const files = await filesOf(snapshot.assets ?? []);
  const planned = publisher.plan(snapshot, (snapshot.assets ?? []).map((id) => files.get(id) ?? null));
  if ('problem' in planned) return stop(claimed, 'failed', problemText(planned.problem));
  const { steps } = planned;
  let sent = row.d.sent as Sent;
  if (!(await update(claimed, { steps: steps.length }))) return;

  while (sent.length < steps.length) {
    const n = sent.length;
    const step = steps[n]!;
    let bodies: Uint8Array[];
    try {
      bodies = await bodiesOf(step);
    } catch (e) {
      logger.warn({ err: e, deliveryId: claimed.id }, 'publication media could not be read');
      return later(claimed, row.d, 'The attached files could not be read from storage', null);
    }
    // Before every message: a retry, a taken-over run or a long thread gets here long after the claim checked this.
    const still = await load(claimed);
    if (!still) return;
    const stopped = halted(still);
    if (stopped) return stop(claimed, 'failed', stopped);
    // From here until the result is written, nobody can say whether this one is in the channel.
    if (!(await update(claimed, { sendingStep: n, leasedAt: new Date() }))) return;
    const result = await publisher.send(decrypt(still.channel.token!), row.d.chatId, step, bodies);
    if (!result.ok) {
      if (result.kind === 'retry') return later(claimed, row.d, result.error, result.afterSeconds);
      return stop(claimed, result.kind === 'refused' ? 'failed' : 'unknown', result.error);
    }
    sent = [...sent, { messages: result.messages }];
    // Taken over as unknown while the answer was on its way: a person settles it, this run says nothing more.
    if (!(await update(claimed, { sent, sendingStep: null, leasedAt: new Date() }))) return;
  }

  await db.transaction(async (tx) => {
    const [item] = await tx.select({ id: contentItems.id }).from(contentItems).where(eq(contentItems.id, row.d.itemId)).for('update');
    const [mine] = await tx.select().from(contentDeliveries)
      .where(and(eq(contentDeliveries.id, claimed.id), eq(contentDeliveries.lease, claimed.lease), eq(contentDeliveries.status, 'sending'))).for('update');
    if (item && mine) await finish(tx, mine, row.approval.snapshotHash, urlOf(sent) ?? `https://t.me/${row.channel.username ?? ''}`);
  });
}

/** Certainly not sent: tried again later, a few times. */
async function later(claimed: { id: string; lease: string }, d: DeliveryRow, error: string, afterSeconds: number | null): Promise<void> {
  const attempts = d.attempts + 1;
  if (attempts >= MOST_ATTEMPTS) return stop(claimed, 'failed', `${error}. ordi tried ${attempts} times.`);
  const wait = afterSeconds !== null ? (afterSeconds + 1) * 1000 : Math.min(2 ** (attempts - 1), 15) * MINUTE;
  await update(claimed, { status: 'waiting', sendingStep: null, attempts, error, nextAttemptAt: new Date(Date.now() + wait) });
}

/** Runs one claimed delivery. Whatever it throws leaves a row the next tick takes over. */
async function runSafely(claimed: { id: string; lease: string }): Promise<void> {
  try {
    await run(claimed);
  } catch (e) {
    logger.error({ err: e, deliveryId: claimed.id }, 'publishing stopped');
  }
}

/** The job of every minute: takes over dead runs, tries the waiting ones again, and sends what is due. */
export async function runDeliveries(startedAt = new Date()): Promise<{ sent: number }> {
  // A long queue takes minutes: each claim asks what time it is when its turn comes.
  const ahead = startedAt.getTime() - Date.now();
  const clock = () => new Date(Date.now() + ahead);
  const now = clock();
  if (!(await moduleEnabled('content'))) return { sent: 0 };
  const { db } = getDb();
  const queue: Array<{ accountId: string; start: () => Promise<{ id: string; lease: string } | null> }> = [];

  const dead = await db.select().from(contentDeliveries)
    .where(and(eq(contentDeliveries.status, 'sending'), lt(contentDeliveries.leasedAt, new Date(now.getTime() - LEASE_MS)))).limit(100);
  for (const d of dead) {
    queue.push({ accountId: d.accountId, start: async () => {
      const lease = ulid();
      // Only while it is still silent: a slow run may have come back and be sending right now.
      const taken = await db.update(contentDeliveries).set({ lease, leasedAt: clock(), updatedAt: clock() })
        .where(and(eq(contentDeliveries.id, d.id), eq(contentDeliveries.lease, d.lease!), eq(contentDeliveries.status, 'sending'), lt(contentDeliveries.leasedAt, new Date(clock().getTime() - LEASE_MS))))
        .returning({ step: contentDeliveries.sendingStep });
      if (!taken.length) return null;
      if (taken[0]!.step === null) return { id: d.id, lease };
      await stop({ id: d.id, lease }, 'unknown', 'ordi stopped while it was sending this');
      return null;
    } });
  }
  const waiting = await db.select().from(contentDeliveries)
    .where(and(eq(contentDeliveries.status, 'waiting'), lte(contentDeliveries.nextAttemptAt, now))).orderBy(asc(contentDeliveries.nextAttemptAt)).limit(100);
  for (const d of waiting) queue.push({ accountId: d.accountId, start: () => claimWaiting(d, clock()) });

  const due = await db.select({ id: contentItems.id, accountId: contentItems.accountId }).from(contentItems)
    .innerJoin(contentChannels, and(eq(contentChannels.accountId, contentItems.accountId), isNotNull(contentChannels.token)))
    .where(and(
      eq(contentItems.status, 'approved'), isNull(contentItems.deletedAt), inArray(contentItems.type, ['post', 'thread']),
      // An hour late at the approval, and an hour after that: which of them still go, the claim decides (sendsItself).
      lte(contentItems.publishAt, now), gt(contentItems.publishAt, new Date(now.getTime() - 2 * AUTO_LATE_MS)),
      // One already claimed for its newest approval is not a candidate: it has its own row above, or its end.
      sql`not exists (select 1 from ${contentDeliveries} d where d.approval_id = (
        select a.id from ${contentItemApprovals} a where a.item_id = ${contentItems.id} order by a.created_at desc limit 1))`,
    )).orderBy(asc(contentItems.publishAt)).limit(200);
  for (const i of due) queue.push({ accountId: i.accountId, start: () => claim(i.id, null, clock()) });

  // One channel at a time gets one message after another; different ones do not wait for each other.
  const byAccount = new Map<string, typeof queue>();
  for (const q of queue) byAccount.set(q.accountId, [...(byAccount.get(q.accountId) ?? []), q]);
  const lanes = [...byAccount.values()];
  let sent = 0;
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, lanes.length) }, async () => {
    for (let lane = lanes.shift(); lane; lane = lanes.shift()) {
      for (const q of lane) {
        const claimed = await q.start().catch((e) => { logger.error({ err: e }, 'a publication could not be claimed'); return null; });
        if (claimed) { await runSafely(claimed); sent++; }
      }
    }
  }));
  return { sent };
}

// ── A person's side ──

/** Sends started by a request go on after it is answered; tests wait for them. */
const started = new Set<Promise<void>>();
export const deliveriesSettled = async (): Promise<void> => { await Promise.all(started); };

/** "Publish now", or go on with one that failed. Answers at once with the card that says it is being sent. */
export async function publishNow(actor: Actor, id: string, snapshotHash: string): Promise<ContentItemView> {
  const { item } = await assertItem(actor, id, 'member');
  assertItemWriter(actor);
  const claimed = await claim(id, { actor, snapshotHash });
  await writeActivity(getDb().db, { entityType: 'content_item', entityId: id, action: 'publish_started', actorId: actor.userId, actorType: actor.actorType });
  const p = runSafely(claimed!).finally(() => started.delete(p));
  started.add(p);
  return cardView(actor, item);
}

/**
 * A person looked at the channel and says what became of a send ordi cannot
 * vouch for. `posted`: the message in question is there. `missing`: it is
 * not, and the rest may go on from it. `removed`: nothing of the publication
 * is there, so it starts over.
 */
export async function settleDelivery(actor: Actor, id: string, input: z.infer<typeof contentDeliverySettleSchema>): Promise<ContentItemView> {
  await assertItem(actor, id, 'member');
  assertItemWriter(actor);
  const item = await getDb().db.transaction(async (tx) => {
    const [locked] = await tx.select().from(contentItems).where(eq(contentItems.id, id)).for('update');
    const approval = await approvalOf(tx, id);
    const [d] = approval ? await tx.select().from(contentDeliveries).where(eq(contentDeliveries.approvalId, approval.id)).for('update') : [];
    const sent = (d?.sent ?? []) as Sent;
    const partial = d?.status === 'failed' && sent.length > 0;
    if (!d || !(d.status === 'unknown' || (partial && input.outcome === 'removed'))) throw err.conflict('There is nothing to settle on this publication: read it again');
    // An answer about an earlier attempt says nothing of this one.
    if (d.lease !== input.attempt) throw err.conflict('ordi tried again since you looked: read the publication and look in the channel once more');
    if (input.outcome === 'posted') {
      const all: Sent = [...sent, { messages: input.url ? [{ id: '', url: input.url }] : [] }];
      const url = urlOf(all);
      if (all.length >= d.steps) {
        if (!url) throw err.validation('Paste the link to the post in the channel', { field: 'url' });
        await tx.update(contentDeliveries).set({ sent: all }).where(eq(contentDeliveries.id, d.id));
        await finish(tx, { ...d, startedBy: actor.userId }, approval!.snapshotHash, url);
      } else {
        await tx.update(contentDeliveries).set({ sent: all, status: 'failed', sendingStep: null, error: null, updatedAt: new Date() }).where(eq(contentDeliveries.id, d.id));
      }
    } else {
      await tx.update(contentDeliveries).set({
        status: 'failed', sendingStep: null, error: null, ...(input.outcome === 'removed' ? { sent: [] } : {}), updatedAt: new Date(),
      }).where(eq(contentDeliveries.id, d.id));
    }
    await writeActivity(tx, { entityType: 'content_item', entityId: id, action: 'publish_settled', after: { outcome: input.outcome }, actorId: actor.userId, actorType: actor.actorType });
    const [now] = await tx.select().from(contentItems).where(eq(contentItems.id, id));
    return now ?? locked!;
  });
  return cardView(actor, item);
}

