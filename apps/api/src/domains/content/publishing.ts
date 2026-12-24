/**
 * Publishing by hand (plan 2026-12-24-004, U3, R9, R10, KD4).
 *
 * The queue: approved publications that are overdue or go out today, in the
 * workspace's time zone, each as its card, so the approved snapshot, its
 * media and the hash to mark it published with come in one read; and what
 * the next days hold, as rows. A guest of a project reviews but does not
 * publish, so there is none for them.
 *
 * The reminder: when an approved publication's time comes, the person who
 * publishes it hears once – its assignee, or its author, or whoever approved
 * it, as long as they may mark it published. Nobody is told about one an
 * agent is assigned to: publishing it is the agent's job. The row in
 * `content_publish_reminders` is claimed in the transaction that queues the
 * event, so any number of workers tell a person once, and one planned for
 * another time is reminded of again. One ordi sends itself (deliveries.ts)
 * needs nobody: it tells a person only when that failed. Who publishes it, and whether it still
 * waits, is read again when the notification is written; a claim that told
 * nobody is given back. After a day the moment has passed and only the queue
 * shows it.
 *
 * Approved after its time, a client's answer from a link for one, it is not
 * reminded of at its time but once it can be published. Such approvals come
 * several in one sitting, so a person is told of all of theirs together, when
 * no more has come for a while. The approval's event says that it was late;
 * one approved before ordi wrote that keeps to the day after its time.
 *
 * A reminder speaks for the approval it was claimed for: approved again
 * before it was written, the publication has a reminder of its own coming.
 */
import { getDb, schema, eq, and, isNull, isNotNull, gt, gte, lt, lte, or, asc, desc, inArray, sql, type SQL } from '@ordi/db';
import { ulid } from 'ulid';
import type { Actor } from '../../context';
import { publishEvent } from '../../core/events';
import { moduleEnabled } from '../../core/modules';
import { localDateKey } from '../../lib/timezone';
import { logger } from '../../lib/logger';
import { assertNotGuest, contentWriters, isGuest, userWritesContent, visibleBrands, writerKey, type BrandRole } from './access';
import { addDays, dayWindow, digestSettings } from './digest';
import { deliveriesOf, deliveryState, ordiSendsIt, sendsItself, type ContentDeliveryView } from './delivery-state';
import { itemCards, itemLabel, itemRows, type ContentItemView } from './items';

const { contentAccounts, contentChannels, contentDeliveries, contentItems, contentBrands, contentItemApprovals, contentPublishReminders, contentReviewLinks, events, projects, users } = schema;

const DAY_MS = 86_400_000;
/** How far ahead the queue looks after today. */
const AHEAD_DAYS = 7;
const MOST_DUE = 100;
const MOST_LATER = 50;
const MINUTE_MS = 60_000;
/** Late approvals are told of once no more has come for this long, or the first has waited for that long. */
const LATE_QUIET_MS = 10 * MINUTE_MS;
const LATE_LONGEST_MS = 60 * MINUTE_MS;

export interface PublishQueue {
  /** Today in the workspace, and its zone. */
  date: string;
  timeZone: string;
  /** Overdue and today's, the longest waiting first, as cards. */
  due: ContentItemView[];
  /** More are due than `due` holds. */
  moreDue: boolean;
  /** Of `due`, the ones whose time has come and that this reader publishes: what their Inbox shows. */
  yours: string[];
  /** The next seven days, as rows. */
  later: ContentItemView[];
}

/** Approved publications of these brands that are overdue or go out today; the longest waiting come first (DUE_FIRST). */
const isDue = (brandIds: string[], endOfToday: Date) =>
  and(inArray(contentItems.brandId, brandIds), isNull(contentItems.deletedAt), eq(contentItems.status, 'approved'), lt(contentItems.publishAt, endOfToday));
const DUE_FIRST = [asc(contentItems.publishAt), asc(contentItems.id)];

/** What says whether a due publication is the reader's to publish. */
interface DueItem {
  id: string;
  publishAt: Date;
  assigneeId: string | null;
  createdBy: string | null;
  projectId: string;
  /** As its card says it (delivery-state.ts). */
  delivery: ContentDeliveryView['state'] | null;
}

/** Whether its time has come and it may be this reader's: settled without a lookup, so the rest is read only for these. */
const maybeYours = (actor: Actor, i: Pick<DueItem, 'publishAt' | 'assigneeId'>, now: Date): boolean =>
  i.publishAt <= now && (!i.assigneeId || i.assigneeId === actor.userId);

/**
 * Of the due publications, the ones whose time has come and that this reader
 * publishes: the queue's `yours`. Who may write is asked once for all of
 * them (contentWriters), and only about the people who come before the
 * reader in a publication's line, and the reader. `approvers` are the latest
 * approvals' when the caller has read them already.
 */
async function yoursOf(actor: Actor, due: DueItem[], now: Date, approvers?: Map<string, string | null>): Promise<string[]> {
  // ordi's own to send: it is somebody's only once that failed (delivery-state.ts).
  const open = due.filter((i) => maybeYours(actor, i, now) && !ordiSendsIt(i.delivery));
  const approverOf = approvers ?? await approversOf(open.filter((i) => !i.assigneeId).map((i) => i.id));
  const lines = open.map((i) => {
    const line = publisherLine({ assigneeId: i.assigneeId, createdBy: i.createdBy, approverId: approverOf.get(i.id) ?? null });
    return { id: i.id, projectId: i.projectId, line: line.slice(0, line.indexOf(actor.userId) + 1) };
  }).filter((l) => l.line.length);
  const writers = await contentWriters(lines.flatMap((l) => l.line.map((userId) => ({ userId, projectId: l.projectId }))));
  return lines.filter((l) => l.line.find((id) => writers.has(writerKey(id, l.projectId))) === actor.userId).map((l) => l.id);
}

export async function publishQueue(actor: Actor, opts: { brandId?: string } = {}, now = new Date()): Promise<PublishQueue> {
  assertNotGuest(actor, 'the publishing queue');
  const { timeZone } = await digestSettings();
  const date = localDateKey(now, timeZone);
  const endOfToday = dayWindow(date, timeZone).to;
  let brandIds = (await visibleBrands(actor)).map((b) => b.id);
  if (opts.brandId) brandIds = brandIds.filter((id) => id === opts.brandId);
  const empty = { date, timeZone, due: [], moreDue: false, yours: [], later: [] };
  if (!brandIds.length) return empty;
  const { db } = getDb();
  const approved = and(inArray(contentItems.brandId, brandIds), isNull(contentItems.deletedAt), eq(contentItems.status, 'approved'));
  const [due, later] = await Promise.all([
    db.select().from(contentItems).where(isDue(brandIds, endOfToday)).orderBy(...DUE_FIRST).limit(MOST_DUE + 1),
    db.select().from(contentItems).where(and(approved, gte(contentItems.publishAt, endOfToday), lt(contentItems.publishAt, dayWindow(addDays(date, AHEAD_DAYS), timeZone).to)))
      .orderBy(asc(contentItems.publishAt), asc(contentItems.id)).limit(MOST_LATER),
  ]);
  const [dueViews, laterViews] = await Promise.all([itemCards(actor, due.slice(0, MOST_DUE)), itemRows(actor, later)]);
  const yours = await yoursOf(actor, dueViews.map((v) => ({
    id: v.id, publishAt: new Date(v.publishAt!), assigneeId: v.assignee?.id ?? null, createdBy: v.createdBy,
    projectId: v.brand.projectId, delivery: v.delivery?.state ?? null,
  })), now);
  return { date, timeZone, due: dueViews, moreDue: due.length > MOST_DUE, yours, later: laterViews };
}

/**
 * How many publications the queue calls `yours`: the Inbox's "To publish",
 * counted for its badge, which asks every minute. The same publications the
 * queue shows as due and the same rule for whose they are (yoursOf), without
 * their cards: of each only what the rule reads, of its approvals only the
 * latest and never the snapshot, and each kind of thing in one query however
 * many are due. `brands` are the visible ones (visibleBrandRoles).
 */
export async function countToPublish(actor: Actor, brands: BrandRole[], now = new Date()): Promise<number> {
  // The queue is not a guest's (publishQueue).
  if (isGuest(actor) || !brands.length) return 0;
  const { db } = getDb();
  const { timeZone } = await digestSettings();
  const endOfToday = dayWindow(localDateKey(now, timeZone), timeZone).to;
  const due = (await db.select({
    id: contentItems.id, brandId: contentItems.brandId, accountId: contentItems.accountId, type: contentItems.type, status: contentItems.status,
    publishAt: contentItems.publishAt, assigneeId: contentItems.assigneeId, createdBy: contentItems.createdBy,
  }).from(contentItems).where(isDue(brands.map((b) => b.id), endOfToday)).orderBy(...DUE_FIRST).limit(MOST_DUE))
    .filter((i) => maybeYours(actor, { publishAt: i.publishAt!, assigneeId: i.assigneeId }, now));
  if (!due.length) return 0;
  // What a card reads its delivery from (items.ts, itemViews): the account's channel, and for a connected one its approval and what was sent for it.
  const [approvals, channels] = await Promise.all([
    approvalsOf(due.map((i) => i.id)),
    db.select({ accountId: contentChannels.accountId, token: contentChannels.token, connectedAt: contentChannels.connectedAt, archivedAt: contentAccounts.archivedAt })
      .from(contentChannels).innerJoin(contentAccounts, eq(contentAccounts.id, contentChannels.accountId))
      .where(inArray(contentChannels.accountId, [...new Set(due.map((i) => i.accountId))])),
  ]);
  const channelOf = new Map(channels.map((c) => [c.accountId, c]));
  const sent = due.flatMap((i) => (channelOf.has(i.accountId) ? approvals.get(i.id)?.id ?? [] : []));
  const deliveries = sent.length
    ? new Map((await db.select({ approvalId: contentDeliveries.approvalId, status: contentDeliveries.status }).from(contentDeliveries)
      .where(inArray(contentDeliveries.approvalId, sent))).map((d) => [d.approvalId, d]))
    : new Map<string, { status: string }>();
  const projectOf = new Map(brands.map((b) => [b.id, b.projectId]));
  const yours = await yoursOf(actor, due.map((i) => {
    const approval = approvals.get(i.id);
    const channel = channelOf.get(i.accountId);
    return {
      id: i.id, publishAt: i.publishAt!, assigneeId: i.assigneeId, createdBy: i.createdBy, projectId: projectOf.get(i.brandId)!,
      delivery: deliveryState({
        item: i, archived: !!channel?.archivedAt, approvedAt: approval?.at ?? null,
        channel, delivery: approval && deliveries.get(approval.id),
      }, now),
    };
  }), now, new Map([...approvals].map(([id, a]) => [id, a.by])));
  return yours.length;
}

export interface PublishReminderResult {
  /** Approved publications whose time came, or that were approved after it, within the last day and nobody was reminded of. */
  due: number;
  /** Publications reminded of by this run. */
  reminded: number;
}

/**
 * Who publishes it: the assignee; with none, its author, then whoever
 * approved it. Null when that is nobody to tell: an agent, or a person who
 * may not mark it published. One lookup asks about each person once a project.
 */
function publisherLookup() {
  const known = new Map<string, Promise<boolean>>();
  const may = (userId: string, projectId: string) => {
    const key = `${userId}:${projectId}`;
    if (!known.has(key)) known.set(key, userWritesContent(userId, projectId));
    return known.get(key)!;
  };
  return async (i: { projectId: string; assigneeId: string | null; createdBy: string | null; approverId: string | null }): Promise<string | null> => {
    for (const id of publisherLine(i)) {
      if (await may(id, i.projectId)) return id;
    }
    return null;
  };
}

/** Who could publish it, in the order they are asked: the assignee; with none, its author, then whoever approved it. */
const publisherLine = (i: { assigneeId: string | null; createdBy: string | null; approverId: string | null }): string[] =>
  (i.assigneeId ? [i.assigneeId] : [i.createdBy, i.approverId]).filter((id): id is string => !!id);

async function publisherOf(item: { id: string; assigneeId: string | null; createdBy: string | null }, projectId: string, lookup = publisherLookup()): Promise<string | null> {
  const approverId = item.assigneeId ? null : (await approversOf([item.id])).get(item.id) ?? null;
  return lookup({ projectId, assigneeId: item.assigneeId, createdBy: item.createdBy, approverId });
}

/** The approval of each that stands, the latest, without its snapshot: which it is, when, and by whom in the workspace – for a client's approval through a link, whoever sent them the link (review-links.ts). */
async function approvalsOf(itemIds: string[]): Promise<Map<string, { id: string; at: Date; by: string | null }>> {
  if (!itemIds.length) return new Map();
  const rows = await getDb().db.selectDistinctOn([contentItemApprovals.itemId], {
    id: contentItemApprovals.id, itemId: contentItemApprovals.itemId, at: contentItemApprovals.createdAt,
    approverId: contentItemApprovals.approverId, linkBy: contentReviewLinks.createdBy,
  }).from(contentItemApprovals).leftJoin(contentReviewLinks, eq(contentReviewLinks.id, contentItemApprovals.reviewLinkId))
    .where(inArray(contentItemApprovals.itemId, itemIds))
    .orderBy(contentItemApprovals.itemId, desc(contentItemApprovals.createdAt), desc(contentItemApprovals.id));
  return new Map(rows.map((r) => [r.itemId, { id: r.id, at: r.at, by: r.approverId ?? r.linkBy }]));
}

/** Who approved each, in the workspace. */
async function approversOf(itemIds: string[]): Promise<Map<string, string | null>> {
  return new Map([...(await approvalsOf(itemIds))].map(([id, a]) => [id, a.by]));
}

/** ordi sends it, or began to: a failure is told by the delivery itself. */
async function ordiSends(item: { id: string; type: string; publishAt: Date | null }, channel: typeof contentChannels.$inferSelect, archived: boolean, now: Date): Promise<boolean> {
  const [approval] = await getDb().db.select({ id: contentItemApprovals.id, createdAt: contentItemApprovals.createdAt }).from(contentItemApprovals)
    .where(eq(contentItemApprovals.itemId, item.id)).orderBy(desc(contentItemApprovals.createdAt)).limit(1);
  if (!approval) return false;
  return (await deliveriesOf([approval.id])).size > 0 || sendsItself({ item, approvedAt: approval.createdAt, channel, archived }, now) === 'yes';
}

/** When it was last approved, and whether that was after its time. */
const approvedAt = sql`(select max(a.created_at) from ${contentItemApprovals} a where a.item_id = ${contentItems.id})`.mapWith(contentItemApprovals.createdAt);
const approvedLate = sql`exists (select 1 from ${events} e where e.aggregate_type = 'content_item' and e.aggregate_id = ${contentItems.id}
  and e.type = 'content.approved' and e.payload->>'late' = 'true' and e.occurred_at >= ${approvedAt})`;

/** Approved publications a person may have to publish, and that match. */
const waiting = (match: SQL | undefined, first: SQL) =>
  getDb().db.select({ item: contentItems, projectId: contentBrands.projectId, channel: contentChannels, archivedAt: contentAccounts.archivedAt, approvedAt }).from(contentItems)
    .innerJoin(contentBrands, eq(contentBrands.id, contentItems.brandId))
    .innerJoin(projects, eq(projects.id, contentBrands.projectId))
    .innerJoin(contentAccounts, eq(contentAccounts.id, contentItems.accountId))
    .leftJoin(contentChannels, and(eq(contentChannels.accountId, contentItems.accountId), isNotNull(contentChannels.token)))
    .leftJoin(users, eq(users.id, contentItems.assigneeId))
    .where(and(
      // An agent's are its own job, and never fill the batch.
      or(isNull(users.id), eq(users.actorType, 'user')),
      eq(contentItems.status, 'approved'), isNull(contentItems.deletedAt), isNull(contentBrands.deletedAt), isNull(projects.deletedAt), match,
    ))
    .orderBy(first).limit(200);

/** The job of every minute: a reminder for each approved publication whose time has come. */
export async function runPublishReminders(now = new Date()): Promise<PublishReminderResult> {
  const result: PublishReminderResult = { due: 0, reminded: 0 };
  if (!(await moduleEnabled('content'))) return result;
  const { db } = getDb();
  const dayAgo = new Date(now.getTime() - DAY_MS);
  const lookup = publisherLookup();
  /** Who is to publish it; null when ordi sends it, or nobody is to be told. */
  const toTell = async ({ item, projectId, channel, archivedAt }: Awaited<ReturnType<typeof waiting>>[number]) =>
    (channel && await ordiSends(item, channel, !!archivedAt, now) ? null : publisherOf(item, projectId, lookup));

  const rows = await waiting(and(
    lte(contentItems.publishAt, now), gt(contentItems.publishAt, dayAgo), sql`not ${approvedLate}`,
    sql`not exists (select 1 from ${contentPublishReminders} r where r.item_id = ${contentItems.id} and r.publish_at = ${contentItems.publishAt})`,
  ), asc(contentItems.publishAt));
  for (const row of rows) {
    const { item, projectId } = row;
    const userId = await toTell(row);
    if (!userId) continue;
    const queued = await db.transaction(async (tx) => {
      const claim = ulid();
      const claimed = await tx.insert(contentPublishReminders).values({ id: claim, itemId: item.id, publishAt: item.publishAt!, userId })
        .onConflictDoNothing({ target: [contentPublishReminders.itemId, contentPublishReminders.publishAt] })
        .returning({ id: contentPublishReminders.id });
      if (!claimed.length) return false;
      // Which one and who: the consumer reads the publication as it stands then.
      await publishEvent(tx, {
        type: 'content.publish_due', aggregateType: 'content_item', aggregateId: item.id,
        payload: { itemId: item.id, userId, projectId, publishAt: item.publishAt!.toISOString(), claim },
      });
      return true;
    });
    if (queued) result.reminded++;
  }

  // Reminded of at its time, then changed and approved again: that is news too, so the older reminder does not count.
  const late = await waiting(and(
    approvedLate,
    sql`not exists (select 1 from ${contentPublishReminders} r where r.item_id = ${contentItems.id} and r.publish_at = ${contentItems.publishAt} and r.created_at >= ${approvedAt})`,
  ), desc(approvedAt));
  const byPerson = new Map<string, typeof late>();
  for (const row of late) {
    const userId = await toTell(row);
    if (userId) byPerson.set(userId, [...(byPerson.get(userId) ?? []), row]);
  }
  for (const [userId, theirs] of byPerson) {
    const waited = theirs.map((r) => now.getTime() - r.approvedAt.getTime());
    if (Math.min(...waited) < LATE_QUIET_MS && Math.max(...waited) < LATE_LONGEST_MS) continue;
    result.reminded += await db.transaction(async (tx) => {
      const claimed: Array<{ row: (typeof late)[number]; claim: string }> = [];
      for (const row of theirs) {
        const claim = ulid();
        const [mine] = await tx.insert(contentPublishReminders).values({ id: claim, itemId: row.item.id, publishAt: row.item.publishAt!, userId })
          .onConflictDoUpdate({
            target: [contentPublishReminders.itemId, contentPublishReminders.publishAt], set: { id: claim, userId, createdAt: sql`now()`, updatedAt: sql`now()` },
            setWhere: lt(contentPublishReminders.createdAt, row.approvedAt),
          }).returning({ id: contentPublishReminders.id });
        if (mine) claimed.push({ row, claim });
      }
      const [one] = claimed;
      if (!one) return 0;
      await publishEvent(tx, {
        type: 'content.publish_due', aggregateType: 'content_item', aggregateId: one.row.item.id,
        payload: {
          itemId: one.row.item.id, userId, projectId: one.row.projectId,
          late: claimed.map(({ row: { item }, claim }) => ({ itemId: item.id, publishAt: item.publishAt!.toISOString(), claim })),
        },
      });
      return claimed.length;
    });
  }
  result.due = rows.length + late.length;
  if (result.reminded) logger.info(result, 'publish reminders queued');
  return result;
}

/** Who hears that ordi could not send one, or does not know whether it did: whoever pressed the button, else whoever publishes it. */
export async function publishFailureFor(itemId: string, startedBy: string | null): Promise<{ userId: string; payload: { ref: string } & Record<string, unknown> } | null> {
  const [row] = await getDb().db.select({ item: contentItems, brand: contentBrands }).from(contentItems)
    .innerJoin(contentBrands, eq(contentBrands.id, contentItems.brandId)).where(eq(contentItems.id, itemId));
  if (!row || row.item.deletedAt || row.item.status !== 'approved') return null;
  // Unlike the reminder, it is nobody's routine: an agent's publication, too, ends with a person who can look in the channel.
  const approver = (await approversOf([itemId])).get(itemId);
  let userId: string | null = null;
  for (const id of [startedBy, row.item.assigneeId, row.item.createdBy, approver]) {
    if (id && await userWritesContent(id, row.brand.projectId)) { userId = id; break; }
  }
  if (!userId) return null;
  const label = await itemLabel(itemId);
  return { userId, payload: { itemId, projectId: row.brand.projectId, ref: label?.ref ?? row.brand.name, title: label?.title ?? '' } };
}

/**
 * Who hears the reminder and what it says, as things stand now; null when
 * the publication no longer waits at that time, or nobody is left to publish
 * it. The claim is then given back: approved again for the same time, or
 * given to somebody else, it is reminded of. With `only`, it is also given
 * back when it is somebody else's now. `claim` is the claim it was queued
 * with: taken over by a newer one, or older than the approval that stands,
 * it says nothing, as that approval is reminded of itself.
 */
export async function publishReminderFor(itemId: string, publishAt: string, { claim, only }: { claim?: string; only?: string } = {}): Promise<{ userId: string; payload: { ref: string } & Record<string, unknown> } | null> {
  const { db } = getDb();
  const [row] = (await moduleEnabled('content'))
    ? await db.select({ item: contentItems, brand: contentBrands }).from(contentItems)
      .innerJoin(contentBrands, eq(contentBrands.id, contentItems.brandId)).where(eq(contentItems.id, itemId))
    : [];
  const waits = row && !row.item.deletedAt && !row.brand.deletedAt && row.item.status === 'approved' && row.item.publishAt?.toISOString() === publishAt;
  const userId = waits ? await publisherOf(row.item, row.brand.projectId) : null;
  if (!waits || !userId || (only && userId !== only)) {
    await db.delete(contentPublishReminders)
      .where(claim ? eq(contentPublishReminders.id, claim) : and(eq(contentPublishReminders.itemId, itemId), eq(contentPublishReminders.publishAt, new Date(publishAt))));
    return null;
  }
  if (claim) {
    const [held] = await db.select({ id: contentPublishReminders.id }).from(contentPublishReminders).where(and(
      eq(contentPublishReminders.id, claim),
      sql`not exists (select 1 from ${contentItemApprovals} a where a.item_id = ${itemId} and a.created_at > ${contentPublishReminders.createdAt})`,
    ));
    if (!held) return null;
  }
  const label = await itemLabel(itemId);
  return { userId, payload: { itemId, projectId: row.brand.projectId, publishAt, ref: label?.ref ?? row.brand.name, title: label?.title ?? '' } };
}

/** The same for publications approved after their time, told of together: one is named, several are counted. `first` is one of them. */
export async function lateReminderFor(userId: string, items: ReadonlyArray<{ itemId: string; publishAt: string; claim: string }>): Promise<{ first: { itemId: string; projectId: string }; ref: string | null; payload: Record<string, unknown> } | null> {
  const still: Array<{ ref: string } & Record<string, unknown>> = [];
  for (const i of items) {
    const due = await publishReminderFor(i.itemId, i.publishAt, { claim: i.claim, only: userId });
    if (due) still.push(due.payload);
  }
  const [one] = still;
  if (!one) return null;
  return {
    first: { itemId: one.itemId as string, projectId: one.projectId as string },
    ...(still.length === 1 ? { ref: one.ref, payload: { ...one, late: true } } : { ref: null, payload: { late: true, count: still.length, projectIds: [...new Set(still.map((s) => s.projectId))] } }),
  };
}
