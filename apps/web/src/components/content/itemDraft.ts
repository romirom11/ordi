/**
 * The publication being edited in its card, apart from the publication as the
 * server last sent it, the way the brand card does it (cardDraft.ts). The
 * draft keeps the version it started from: what it is compared with, and the
 * version a save and every status action send.
 *
 * A clean draft follows every refetch; a dirty one is never overwritten, and
 * a newer version on the server shows as a notice offering to reload.
 */
import { CONTENT_ITEM_TYPES_WITH_TARGET, type ContentItemType } from '@ordi/shared';
import type { ContentItem } from '../../lib/queries';

export interface ItemDraft {
  accountId: string;
  type: ContentItemType;
  publishAt: string | null;
  timezone: string;
  topic: string;
  mediaNote: string;
  blocker: string;
  sources: string[];
  targetUrl: string;
  assigneeId: string;
  rubricId: string;
  parts: { body: string }[];
}

export interface ItemDraftState {
  base: ContentItem;
  draft: ItemDraft;
}

export function itemDraftOf(i: ContentItem): ItemDraft {
  return {
    accountId: i.account.id,
    type: i.type,
    publishAt: i.publishAt,
    timezone: i.timezone,
    topic: i.topic,
    mediaNote: i.mediaNote ?? '',
    blocker: i.blocker ?? '',
    sources: [...i.sources],
    targetUrl: i.targetUrl ?? '',
    assigneeId: i.assignee?.id ?? '',
    rubricId: i.rubric?.id ?? '',
    // A publication always shows at least one part to write in.
    parts: i.parts.length ? i.parts.map((p) => ({ body: p.body })) : [{ body: '' }],
  };
}

const orNull = (s: string): string | null => (s.trim() ? s : null);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The fields that differ from the publication the draft started from, as the
 * PATCH takes them: empty text fields as null. Parts are sent whole, without
 * trailing empty ones; a lone empty part is no text at all.
 */
export function itemChanges(base: ContentItem, d: ItemDraft): Record<string, unknown> {
  const from = itemDraftOf(base);
  const out: Record<string, unknown> = {};
  if (d.accountId !== from.accountId) out.accountId = d.accountId;
  if (d.type !== from.type) out.type = d.type;
  if ((d.publishAt ?? null) !== (from.publishAt ?? null)) {
    // The same instant written differently is not a change.
    const a = d.publishAt ? new Date(d.publishAt).getTime() : null;
    const b = from.publishAt ? new Date(from.publishAt).getTime() : null;
    if (a !== b) out.publishAt = d.publishAt;
  }
  if (d.timezone !== from.timezone) out.timezone = d.timezone;
  if (d.topic !== from.topic) out.topic = d.topic;
  if (d.mediaNote !== from.mediaNote) out.mediaNote = orNull(d.mediaNote);
  if (d.blocker.trim() !== from.blocker.trim()) out.blocker = orNull(d.blocker.trim());
  if (!same(d.sources, from.sources)) out.sources = d.sources;
  if (d.targetUrl.trim() !== from.targetUrl.trim()) out.targetUrl = orNull(d.targetUrl.trim());
  if (d.assigneeId !== from.assigneeId) out.assigneeId = d.assigneeId || null;
  if (d.rubricId !== from.rubricId) out.rubricId = d.rubricId || null;
  const parts = trimParts(d.parts);
  if (!same(parts, trimParts(from.parts))) out.parts = parts;
  return out;
}

function trimParts(parts: { body: string }[]): { body: string }[] {
  const out = parts.map((p) => ({ body: p.body }));
  while (out.length && !out[out.length - 1]!.body.trim()) out.pop();
  return out;
}

export function startItemDraft(i: ContentItem): ItemDraftState {
  return { base: i, draft: itemDraftOf(i) };
}

export function itemDirty(s: ItemDraftState): boolean {
  return Object.keys(itemChanges(s.base, s.draft)).length > 0;
}

/** As cardDraft's followServer: the same version refreshes the rest, a newer one replaces only a clean draft. */
export function followItem(s: ItemDraftState, latest: ContentItem): ItemDraftState {
  if (latest.version === s.base.version) return s.base === latest ? s : { ...s, base: latest };
  if (!itemDirty(s)) return startItemDraft(latest);
  return s;
}

/** Whether the changes would take an approval away: they touch what the snapshot holds (KD5). */
export function withdrawsApproval(item: ContentItem, changes: Record<string, unknown>): boolean {
  const standing = item.status === 'approved' || (item.status === 'paused' && item.pausedFrom === 'approved');
  return standing && ['parts', 'accountId', 'type', 'publishAt', 'targetUrl'].some((k) => k in changes);
}

/** Types written as several parts: a thread, or a batch of replies. */
export const MULTI_PART_TYPES: readonly ContentItemType[] = ['thread', 'reply_batch'];

/** A card answers an action; a receipt does when the move took the publication out of the reader's sight. */
export type ItemActionResult = ContentItem | { ok: true; id: string; status: ContentItem['status'] };

export function isItemReceipt(r: ItemActionResult): r is Exclude<ItemActionResult, ContentItem> {
  return !('access' in r);
}

/**
 * A read of the card that answers 404 or 403: the reader may no longer see
 * the publication. That answer wins over whatever the cache still holds.
 */
export function isItemLost(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  return status === 404 || status === 403;
}

/** What still stands between a draft and review, as the API's submit checks it (R7). */
export type ReviewGap = 'text' | 'publishAt' | 'rubric' | 'rubricArchived' | 'target' | 'blocker';

/** `rubrics`: the brand's, archived ones included; left out where the reader cannot see them. */
export function reviewGaps(d: ItemDraft, rubrics: ReadonlyArray<{ id: string; archived: boolean }> | undefined): ReviewGap[] {
  const out: ReviewGap[] = [];
  if (!d.parts.some((p) => p.body.trim())) out.push('text');
  if (!d.publishAt) out.push('publishAt');
  if (!d.rubricId && rubrics?.some((r) => !r.archived)) out.push('rubric');
  if (d.rubricId && rubrics?.some((r) => r.id === d.rubricId && r.archived)) out.push('rubricArchived');
  if (CONTENT_ITEM_TYPES_WITH_TARGET.includes(d.type) && !d.targetUrl.trim()) out.push('target');
  if (d.blocker.trim()) out.push('blocker');
  return out;
}

/** The gaps that sit in the folded details: one of them opens the fold. */
export const FOLDED_GAPS: readonly ReviewGap[] = ['rubric', 'rubricArchived', 'target', 'blocker'];

/**
 * The type once its parts changed: a post that got a second part is a
 * thread. Nothing else moves on its own.
 */
export function typeForParts(type: ContentItemType, parts: number): ContentItemType {
  return type === 'post' && parts > 1 ? 'thread' : type;
}
