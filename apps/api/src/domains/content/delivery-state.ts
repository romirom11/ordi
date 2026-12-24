/**
 * Whether ordi sends an approved publication by itself, and what its card
 * says about it (plan 2026-12-24-004, R15, KD7). Reads only: the sending is
 * in deliveries.ts.
 */
import { getDb, schema, eq, inArray } from '@ordi/db';
import type { ContentDeliveryStatus } from '@ordi/shared';
import { publisherFor } from './publishers';
import { problemText, type PublishFile, type PublishProblem, type SentMessage } from './publishers/types';

const { contentChannels, contentDeliveries, contentAssetVersions, attachments } = schema;
type ChannelRow = typeof contentChannels.$inferSelect;
type DeliveryRow = typeof contentDeliveries.$inferSelect;

/** How late ordi still sends on its own: it was restarting, not down for the afternoon. */
export const AUTO_LATE_MS = 60 * 60_000;

/** The types a bot can post; the rest answer somebody's post (publishers/telegram.ts). */
export const SENT_TYPES: readonly string[] = ['post', 'thread'];

/**
 * yes: at its time. Otherwise why a person has to say so: approved before
 * the channel was connected, too late, or not a type that is sent at all.
 */
export type SendsItself = 'yes' | 'before_connect' | 'late' | 'type' | 'no';

export function sendsItself(
  i: { item: { type: string; publishAt: Date | null }; approvedAt: Date; channel: Pick<ChannelRow, 'token' | 'connectedAt'> | null | undefined; archived: boolean },
  now = new Date(),
): SendsItself {
  if (!i.channel?.token || i.archived || !i.item.publishAt) return 'no';
  if (!SENT_TYPES.includes(i.item.type)) return 'type';
  if (i.approvedAt < i.channel.connectedAt) return 'before_connect';
  // Approved within that hour it goes out at once, so what was said at the approval holds until the next run too.
  const at = i.item.publishAt.getTime();
  const since = Math.max(at, i.approvedAt.getTime());
  if (since - at >= AUTO_LATE_MS || now.getTime() - since >= AUTO_LATE_MS) return 'late';
  return 'yes';
}

/** What approving it now leads to: null when ordi sends it at its time, at_once when that has just passed. */
export function onceApproved(i: Omit<Parameters<typeof sendsItself>[0], 'approvedAt'>, now = new Date()): 'at_once' | 'late' | 'type' | null {
  const then = sendsItself({ ...i, approvedAt: now }, now);
  if (then === 'yes') return i.item.publishAt! <= now ? 'at_once' : null;
  return then === 'late' || then === 'type' ? then : null;
}

export interface ContentDeliveryView {
  /**
   * planned: the account is connected, and the publication is not approved
   * yet; `reason` says what approving it now leads to, when that is not
   * going out at its time. scheduled: ordi sends it at its time. manual: approved, and sent
   * only when a person says so (`reason`). The rest as CONTENT_DELIVERY_STATUSES.
   */
  state: 'planned' | 'scheduled' | 'manual' | Exclude<ContentDeliveryStatus, never>;
  channel: { title: string; username: string | null };
  reason: 'before_connect' | 'late' | 'type' | 'at_once' | null;
  /** Why the network would refuse it as it stands; `message` in English, for agents. */
  problem: (PublishProblem & { message: string }) | null;
  error: string | null;
  /** Messages groups in the channel, of how many. */
  sent: number;
  steps: number;
  nextAttemptAt: string | null;
  /** Which attempt this is about: settling it names it, so an answer about an earlier one is refused. */
  attempt: string | null;
  /** Links to what is there already. */
  links: string[];
  canPublishNow: boolean;
}

/** The channels accounts are connected to, or were (no token): a delivery cut short is still settled after that. */
export async function channelsOf(accountIds: string[]): Promise<Map<string, ChannelRow>> {
  if (!accountIds.length) return new Map();
  const rows = await getDb().db.select().from(contentChannels).where(inArray(contentChannels.accountId, accountIds));
  return new Map(rows.map((r) => [r.accountId, r]));
}

export async function deliveriesOf(approvalIds: string[]): Promise<Map<string, DeliveryRow>> {
  if (!approvalIds.length) return new Map();
  const rows = await getDb().db.select().from(contentDeliveries).where(inArray(contentDeliveries.approvalId, approvalIds));
  return new Map(rows.map((r) => [r.approvalId, r]));
}

/** Files by pinned version id, for planning a card's publication. */
export async function filesOf(versionIds: string[]): Promise<Map<string, PublishFile>> {
  if (!versionIds.length) return new Map();
  const rows = await getDb().db.select({ id: contentAssetVersions.id, fileKey: attachments.fileKey, filename: attachments.filename, mime: attachments.mime, size: attachments.size })
    .from(contentAssetVersions).innerJoin(attachments, eq(attachments.id, contentAssetVersions.attachmentId)).where(inArray(contentAssetVersions.id, versionIds));
  return new Map(rows.map((r) => [r.id, r]));
}

/** What the state is read from: neither the text nor the files, which only say whether the network would take it. */
interface DeliveryFacts {
  item: { type: string; status: string; publishAt: Date | null };
  archived: boolean;
  approvedAt: Date | null;
  channel: Pick<ChannelRow, 'token' | 'connectedAt'> | undefined;
  delivery: Pick<DeliveryRow, 'status'> | undefined;
}

/** The card's `delivery.state` alone; null where the card says nothing about sending. */
export function deliveryState(i: DeliveryFacts, now = new Date()): ContentDeliveryView['state'] | null {
  const { channel, delivery: d } = i;
  if (!channel || (!d && (!channel.token || i.item.status === 'published'))) return null;
  if (d) return d.status as ContentDeliveryStatus;
  if (i.item.status !== 'approved' || !i.approvedAt) return 'planned';
  const auto = sendsItself({ item: i.item, approvedAt: i.approvedAt, channel, archived: i.archived }, now);
  if (auto === 'yes') return 'scheduled';
  return auto === 'no' ? null : 'manual';
}

/** ordi's own to send, or on its way: nobody's to publish by hand unless that fails. */
export const ordiSendsIt = (state: ContentDeliveryView['state'] | null): boolean =>
  state === 'scheduled' || state === 'sending' || state === 'waiting';

export function deliveryView(i: DeliveryFacts & {
  channel: ChannelRow | undefined;
  delivery: DeliveryRow | undefined;
  parts: ReadonlyArray<{ body: string }>;
  files: ReadonlyArray<PublishFile | null>;
  networkKind: string;
}, now = new Date()): ContentDeliveryView | null {
  const { channel, delivery: d } = i;
  const state = deliveryState(i, now);
  if (!channel || !state) return null;
  const plan = publisherFor(i.networkKind)?.plan({ type: i.item.type, parts: [...i.parts] }, i.files);
  const problem = plan && 'problem' in plan ? { ...plan.problem, message: problemText(plan.problem) } : null;
  const base = {
    channel: { title: channel.title, username: channel.username }, problem, error: null, sent: 0,
    steps: plan && 'steps' in plan ? plan.steps.length : 0, nextAttemptAt: null, attempt: null, links: [], reason: null, canPublishNow: false,
  };
  if (d) {
    const sent = d.sent as Array<{ messages: SentMessage[] }>;
    return {
      ...base, state, error: d.error, sent: sent.length, steps: d.steps || base.steps,
      nextAttemptAt: d.nextAttemptAt?.toISOString() ?? null, attempt: d.status === 'unknown' || d.status === 'failed' ? d.lease : null, links: sent.flatMap((s) => s.messages.map((m) => m.url)).filter((u): u is string => !!u),
      canPublishNow: i.item.status === 'approved' && (d.status === 'failed' || d.status === 'waiting') && !problem && !!channel.token && !i.archived,
    };
  }
  if (state === 'planned') return { ...base, state, reason: onceApproved({ item: i.item, channel, archived: i.archived }, now) };
  if (state === 'scheduled') return { ...base, state, canPublishNow: !problem };
  // Why a person has to say so.
  const reason = sendsItself({ item: i.item, approvedAt: i.approvedAt!, channel, archived: i.archived }, now) as 'before_connect' | 'late' | 'type';
  return { ...base, state: 'manual', reason, canPublishNow: reason !== 'type' && !problem };
}
