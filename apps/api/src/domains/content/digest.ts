/**
 * The tomorrow digest (plan 2026-11-30-001, U8, R23, KD11).
 *
 * Once a day, at the workspace's `contentDigestHour` in the workspace's time
 * zone (17:00 Kyiv unless set), each person who has something tomorrow gets
 * one notification listing tomorrow's publications, grouped by brand, with
 * anything not approved yet flagged. "Tomorrow" is the next local day in that
 * zone, so a publication at 23:30 tomorrow is on it and one at 00:30 the day
 * after is not, wherever the server's clock is.
 *
 * Who gets it: people – not agents, not guests of a project – who
 * - can approve in a brand's project (a member or admin of it, the rank the
 *   review routes ask for): every publication of that brand tomorrow; or
 * - are assigned a publication tomorrow in a brand they can open: that one.
 * Someone with nothing tomorrow gets nothing.
 *
 * Once per person per day, the sales digest's way: the hourly job claims a
 * row in `content_digest_runs(user_id, local_date)` and queues a lean
 * `content.digest_due` event (who, which day) in the same transaction; the
 * notifications consumer builds the digest again from the data as it is then,
 * with the person's access as it is then, and writes the notification (and
 * its email, under the person's `content.digest` email preference). Before
 * the hour nothing is claimed; after it, a person with nothing yet is looked
 * at again each hour until the day ends, so a batch assembled at 19:00 still
 * reaches them, once.
 */
import { getDb, schema, eq, and, isNull, gte, lt, asc } from '@ordi/db';
import { ulid } from 'ulid';
import {
  CONTENT_DIGEST_HOUR_DEFAULT, CONTENT_DIGEST_READY_STATUSES, DEFAULT_SCHEDULE_TIMEZONE, projectAccessRank, zonedInstant,
  type AccessContext, type ContentDigestBrand, type ContentDigestPayload, type ContentItemStatus, type ContentItemType,
} from '@ordi/shared';
import { publishEvent } from '../../core/events';
import { buildAccessContext } from '../../core/access';
import { loadRolePermissions } from '../../core/rbac';
import { moduleEnabled } from '../../core/modules';
import { localDateKey, localHour, safeTimeZone } from '../../lib/timezone';
import { logger } from '../../lib/logger';

const { contentItems, contentBrands, contentAccounts, contentNetworks, projects, users, workspaceSettings, contentDigestRuns } = schema;

/** Ranks of projectAccessRank: viewer opens a brand, member and up approve in it. */
const VIEWER = 1;
const MEMBER = 2;
/** A topic is a headline; a long one is cut in the list. */
const TOPIC_MAX = 140;

/** "2026-12-02" plus n days, as a calendar day (no zone involved). */
export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export interface DigestWindow {
  /** The local day the digest goes out on. */
  today: string;
  /** The local day it lists. */
  date: string;
  timeZone: string;
  from: Date;
  to: Date;
}

/** The local day `date` in `timeZone`, as the instants it runs from (inclusive) and to (exclusive). */
export function dayWindow(date: string, timeZone: string): { from: Date; to: Date } {
  return { from: zonedInstant(date, '00:00', timeZone), to: zonedInstant(addDays(date, 1), '00:00', timeZone) };
}

/** Tomorrow, seen from `now` in `timeZone`. */
export function tomorrowWindow(now: Date, timeZone: string): DigestWindow {
  const today = localDateKey(now, timeZone);
  const date = addDays(today, 1);
  return { today, date, timeZone, ...dayWindow(date, timeZone) };
}

export async function digestSettings(): Promise<{ timeZone: string; hour: number }> {
  const [ws] = await getDb().db.select({ timezone: workspaceSettings.timezone, hour: workspaceSettings.contentDigestHour })
    .from(workspaceSettings).where(eq(workspaceSettings.id, 'workspace'));
  return { timeZone: safeTimeZone(ws?.timezone ?? DEFAULT_SCHEDULE_TIMEZONE), hour: ws?.hour ?? CONTENT_DIGEST_HOUR_DEFAULT };
}

interface DayItem {
  id: string;
  publishAt: Date;
  type: string;
  topic: string;
  status: string;
  returned: boolean;
  blocker: string | null;
  assigneeId: string | null;
  account: string;
  network: string;
  brandId: string;
  brandName: string;
  brandColor: string;
  brandPosition: number;
  projectId: string;
  visibility: 'workspace' | 'private';
}

/** Every live publication planned within [from, to), its brand and project live too. */
async function itemsBetween(from: Date, to: Date): Promise<DayItem[]> {
  const rows = await getDb().db.select({
    id: contentItems.id, publishAt: contentItems.publishAt, type: contentItems.type, topic: contentItems.topic,
    status: contentItems.status, returned: contentItems.returned, blocker: contentItems.blocker, assigneeId: contentItems.assigneeId,
    account: contentAccounts.handle, network: contentNetworks.kind,
    brandId: contentBrands.id, brandName: contentBrands.name, brandColor: contentBrands.color, brandPosition: contentBrands.position,
    projectId: projects.id, visibility: projects.visibility,
  })
    .from(contentItems)
    .innerJoin(contentBrands, eq(contentBrands.id, contentItems.brandId))
    .innerJoin(projects, eq(projects.id, contentBrands.projectId))
    .innerJoin(contentAccounts, eq(contentAccounts.id, contentItems.accountId))
    .innerJoin(contentNetworks, eq(contentNetworks.id, contentAccounts.networkId))
    .where(and(
      isNull(contentItems.deletedAt), isNull(contentBrands.deletedAt), isNull(projects.deletedAt),
      gte(contentItems.publishAt, from), lt(contentItems.publishAt, to),
    ))
    .orderBy(asc(contentBrands.position), asc(contentBrands.name), asc(contentItems.publishAt), asc(contentItems.id));
  return rows.map((r) => ({ ...r, publishAt: r.publishAt!, visibility: r.visibility as DayItem['visibility'] }));
}

interface Person {
  id: string;
  access: AccessContext;
}

/**
 * A person who may get a digest, with their reach now: active, a person and
 * not an agent, and not a guest (a role without projects.read reaches
 * projects only as a client or contractor would). Null otherwise.
 */
async function person(user: typeof users.$inferSelect): Promise<Person | null> {
  if (!user.isActive || user.actorType !== 'user') return null;
  const permissions = await loadRolePermissions(user.roleId);
  if (!permissions.has('projects.read')) return null;
  return { id: user.id, access: await buildAccessContext(user.id, permissions, false, user.actorType) };
}

/** The publications of the day that are this person's to see in the digest, as its payload; null when none. */
function digestOf(who: Person, items: DayItem[], window: { date: string; timeZone: string }): ContentDigestPayload | null {
  const brands = new Map<string, ContentDigestBrand>();
  const projectIds = new Set<string>();
  let total = 0;
  let notApproved = 0;
  for (const it of items) {
    const rank = projectAccessRank(who.access, { visibility: it.visibility, projectId: it.projectId });
    const approver = rank >= MEMBER;
    const assigned = it.assigneeId === who.id && rank >= VIEWER;
    if (!approver && !assigned) continue;
    const flagged = !CONTENT_DIGEST_READY_STATUSES.includes(it.status as ContentItemStatus);
    let brand = brands.get(it.brandId);
    if (!brand) {
      brand = { id: it.brandId, name: it.brandName, color: it.brandColor, items: [] };
      brands.set(it.brandId, brand);
    }
    brand.items.push({
      id: it.id, publishAt: it.publishAt.toISOString(), account: it.account, network: it.network,
      type: it.type as ContentItemType, topic: it.topic.length > TOPIC_MAX ? `${it.topic.slice(0, TOPIC_MAX - 1)}…` : it.topic,
      status: it.status as ContentItemStatus, returned: it.returned, blocked: !!it.blocker?.trim(), notApproved: flagged,
    });
    projectIds.add(it.projectId);
    total++;
    if (flagged) notApproved++;
  }
  if (!total) return null;
  return { date: window.date, timeZone: window.timeZone, total, notApproved, brands: [...brands.values()], projectIds: [...projectIds] };
}

/**
 * One person's digest of `date` (a local day in `timeZone`), from the data
 * and their access as they are now; null when they are not to get one or
 * have nothing that day. The notifications consumer calls it when it turns
 * the queued event into the notification.
 */
export async function contentDigestFor(userId: string, date: string, timeZone: string): Promise<ContentDigestPayload | null> {
  if (!(await moduleEnabled('content'))) return null;
  const [user] = await getDb().db.select().from(users).where(eq(users.id, userId));
  const who = user ? await person(user) : null;
  if (!who) return null;
  const { from, to } = dayWindow(date, timeZone);
  return digestOf(who, await itemsBetween(from, to), { date, timeZone });
}

export interface ContentDigestRunResult {
  /** Whether the workspace's hour has come today. */
  due: boolean;
  /** People with something tomorrow who had no digest today yet. */
  recipients: number;
  /** Digests queued by this run. */
  emitted: number;
}

/**
 * The hourly job: at or after the workspace's digest hour, queue one digest
 * for each person with something tomorrow who has not had one today. Safe to
 * run any number of times an hour, on any number of workers.
 */
export async function runContentDigests(now = new Date()): Promise<ContentDigestRunResult> {
  const result: ContentDigestRunResult = { due: false, recipients: 0, emitted: 0 };
  if (!(await moduleEnabled('content'))) return result;
  const { timeZone, hour } = await digestSettings();
  if (localHour(now, timeZone) < hour) return result;
  result.due = true;
  const window = tomorrowWindow(now, timeZone);
  const items = await itemsBetween(window.from, window.to);
  if (!items.length) return result;

  const { db } = getDb();
  const done = new Set((await db.select({ userId: contentDigestRuns.userId }).from(contentDigestRuns)
    .where(eq(contentDigestRuns.localDate, window.today))).map((r) => r.userId));
  const candidates = await db.select().from(users).where(and(eq(users.isActive, true), eq(users.actorType, 'user')));
  for (const user of candidates) {
    if (done.has(user.id)) continue;
    const who = await person(user);
    if (!who || !digestOf(who, items, window)) continue;
    result.recipients++;
    const emitted = await db.transaction(async (tx) => {
      const claimed = await tx.insert(contentDigestRuns).values({ id: ulid(), userId: user.id, localDate: window.today })
        .onConflictDoNothing({ target: [contentDigestRuns.userId, contentDigestRuns.localDate] })
        .returning({ id: contentDigestRuns.id });
      if (!claimed.length) return false;
      // Who and which day only: the consumer reads the list as it stands then.
      await publishEvent(tx, {
        type: 'content.digest_due', aggregateType: 'user', aggregateId: user.id,
        payload: { userId: user.id, localDate: window.today, date: window.date, timeZone },
      });
      return true;
    });
    if (emitted) result.emitted++;
  }
  if (result.emitted) logger.info({ ...result, date: window.date }, 'content digests queued');
  return result;
}
