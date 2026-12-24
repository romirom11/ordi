/**
 * Publications, unit U2 (plan 2026-11-30-001): items with their parts, text
 * versions, the move from idea to published, approval snapshots, comments,
 * and the item's own trail.
 *
 * The rules that carry the weight:
 * - Access is the brand's project, read through assertItem (access.ts) on
 *   every path; a guest sees a publication from review on (KD3).
 * - Approving and returning take the project access any review step takes,
 *   from a person or an agent (KD6, revised 2026-12-01). Approving freezes
 *   a snapshot – parts, account with its handle and network, type, time,
 *   target – and its hash (KD7). An edit to the account's handle or network
 *   withdraws the approvals on it (service.ts, updateAccount).
 * - An approved publication whose text, account, type, time or target
 *   changes falls back to draft in the same transaction that bumps its
 *   version, so an approval never covers text nobody approved.
 * - Marking published takes the hash of the snapshot the publisher posted,
 *   and refuses one that is no longer the approved one (R9).
 * - Media from the library (U6) are pinned asset versions, in order, and
 *   part of the snapshot and its hash: attaching, detaching, reordering or
 *   swapping one on an approved publication sends it back to draft, as a
 *   text edit does. A newer version of an asset changes no publication.
 * - The text checks (KD9) come back as warnings and never block a save.
 */
import { getDb, schema, eq, and, asc, desc, inArray, isNull, isNotNull, gte, lt, or, sql, type SQL } from '@ordi/db';
import { ulid } from 'ulid';
import type { z } from 'zod';
import {
  canMoveContentItem, canonicalJson, checkContentText, docToText, contentItemVisibleToGuest,
  CONTENT_ITEM_TYPES_WITH_TARGET, CONTENT_GUEST_STATUSES, CONTENT_UPSERT_FIELDS, contentItemListQuerySchema,
  type contentItemInputSchema, type contentItemPatchSchema, type contentItemUpsertSchema,
  type contentItemReturnSchema, type contentItemPublishedSchema, type contentCommentInputSchema,
  type contentItemAssetAttachSchema, type contentItemAssetOrderSchema,
  type ContentItemStatus, type ContentItemType, type ContentTextWarning, type ContentMediaWarning,
} from '@ordi/shared';
import type { Actor } from '../../context';
import { effectiveProjectRole, userCanOpenProject } from '../../core/access';
import { writeActivity } from '../../core/activity';
import { publishEvent } from '../../core/events';
import { assertVersion, assertUpdated } from '../../core/locking';
import { sha256 } from '../../lib/crypto';
import { err } from '../../lib/errors';
import { assertNotOnItsWay, assertNotSending } from './delivery-hold';
import { channelsOf, deliveriesOf, deliveryView, filesOf, type ContentDeliveryView } from './delivery-state';
import { extractMentions } from '../kb/service';
import { assertBrand, assertItem, assertItemWriter, isGuest, isProjectMember, visibleBrands, type BrandRole, type BrandRow, type ItemRow } from './access';
import { assertTypeKeepsLink, cancelTouchOnDelete, completeTouchOnPublish, syncTouchOnEdit } from './crm-links';
import { itemMediaViews, type ContentItemAssetView } from './media';

const {
  contentItems, contentItemParts, contentItemVersions, contentItemApprovals, contentItemComments,
  contentAccounts, contentNetworks, contentBrands, contentRubrics, contentIdeas, users, projects,
  contentItemAssets, contentAssets, contentAssetVersions, contentDeliveries,
} = schema;

type AccountRow = typeof contentAccounts.$inferSelect;
type ApprovalRow = typeof contentItemApprovals.$inferSelect;
export type Tx = Parameters<Parameters<ReturnType<typeof getDb>['db']['transaction']>[0]>[0];
type Part = { body: string };

/** What a person approved, and what the publisher agent posts (KD7). */
export interface ContentSnapshot {
  accountId: string;
  /** Where it goes out, as the account read at approval: a renamed or re-networked account is another destination. */
  accountHandle: string;
  networkId: string;
  type: string;
  publishAt: string | null;
  targetUrl: string | null;
  parts: Part[];
  /** The media: pinned asset version ids, in order (U6). */
  assets: string[];
}

/** Another account's version of the same publication: enough to show its state and to write to it. */
export interface ContentSiblingView extends Pick<ContentItemView, 'id' | 'brand' | 'account' | 'type' | 'status' | 'returned' | 'publishAt' | 'publishedUrl' | 'version'> {
  /** Its text is this publication's, word for word. */
  sameText: boolean;
  access: { edit: boolean };
}

export interface ContentItemView {
  id: string;
  brand: { id: string; name: string; color: string; projectId: string };
  account: { id: string; handle: string; archived: boolean; network: { id: string; kind: string; name: string; charLimit: number | null } };
  type: string;
  status: ContentItemStatus;
  pausedFrom: ContentItemStatus | null;
  /** Returned with a correction and not submitted since. */
  returned: boolean;
  publishAt: string | null;
  timezone: string;
  topic: string;
  mediaNote: string | null;
  blocker: string | null;
  sources: string[];
  targetUrl: string | null;
  publishedUrl: string | null;
  publishedAt: string | null;
  assignee: { id: string; name: string; actorType: string } | null;
  /** Left out for a guest, as the brand's rubrics are. */
  rubric?: { id: string; name: string; color: string; archived: boolean } | null;
  /** Left out for a guest: the idea bank is the team's, not the guest's. */
  ideaId?: string | null;
  siblingOf: string | null;
  externalKey: string | null;
  customFields: Record<string, unknown>;
  parts: Part[];
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
  /** The card only: the approved snapshot, once there is one that still stands. */
  snapshot?: ContentSnapshot | null;
  snapshotHash?: string | null;
  /** `via: client_link`: a client approved it on a link's page (U6); `id` is then null and `name` what they typed, if anything. */
  approvedBy?: { id: string | null; name: string; via: 'client_link' | null } | null;
  approvedAt?: string | null;
  /** The card only: the media pinned on it, in order, with their files (U6). */
  assets?: ContentItemAssetView[];
  /** The card and writes, for people who read the brand card: what the text checks found (KD9). */
  warnings?: ContentTextWarning[];
  /**
   * The card, for a reader who is not a guest: who wrote the text as it
   * stands (the newest version's author), and whether that is this reader.
   * `you` also needs the same hand: a version written in an agent run is the
   * reader's only when the reader is an agent run too, and one written
   * outside a run only when the reader is not. A personal assistant runs
   * under its owner's user id, so the author alone would make the owner's
   * own text the assistant's. The MCP tools ask a person before an agent
   * rewrites text it did not write (U4).
   */
  textBy?: { id: string; name: string; actorType: string; you: boolean } | null;
  /** The card, for a reader who is not a guest: whether ordi publishes it itself, and how that went (U5). Null when its account is not connected. */
  delivery?: ContentDeliveryView | null;
  /** The card: its versions for other accounts (R12), as this reader sees them. */
  siblings?: ContentSiblingView[];
  /** What this reader may do with it. */
  access: { edit: boolean; review: boolean; delete: boolean; admin: boolean; comment: boolean };
}

/** The statuses a publication keeps its rubric in: from review on (R7). */
const RUBRIC_REQUIRED: readonly ContentItemStatus[] = ['in_review', 'approved', 'published'];

/** The fields whose change on an approved publication sends it back to draft: what the snapshot holds. */
const SNAPSHOT_FIELDS = ['parts', 'accountId', 'type', 'publishAt', 'targetUrl'] as const;

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);
const sameParts = (a: Part[], b: Part[]): boolean => a.length === b.length && a.every((p, i) => p.body === b[i]!.body);

function uniqueViolation(e: unknown): boolean {
  const x = e as { code?: string; cause?: { code?: string } };
  return x?.code === '23505' || x?.cause?.code === '23505';
}

/** A comment's text as task comments store it: a rich-text document. Plain text becomes paragraphs. */
function asDoc(body: string | Record<string, unknown>): Record<string, unknown> {
  if (typeof body !== 'string') return body;
  return {
    type: 'doc',
    content: body.split('\n').map((line) => (line ? { type: 'paragraph', content: [{ type: 'text', text: line }] } : { type: 'paragraph' })),
  };
}

// ── Reading ──

async function partsOf(itemIds: string[]): Promise<Map<string, Part[]>> {
  const out = new Map<string, Part[]>();
  if (!itemIds.length) return out;
  const { db } = getDb();
  const rows = await db.select().from(contentItemParts)
    .where(inArray(contentItemParts.itemId, itemIds))
    .orderBy(asc(contentItemParts.itemId), asc(contentItemParts.position));
  for (const r of rows) {
    const list = out.get(r.itemId) ?? [];
    list.push({ body: r.body });
    out.set(r.itemId, list);
  }
  return out;
}

/** The newest approval of each item: the live snapshot of an approved one. */
async function latestApprovals(itemIds: string[], reader: Pick<Tx, 'select'> = getDb().db): Promise<Map<string, ApprovalRow>> {
  const out = new Map<string, ApprovalRow>();
  if (!itemIds.length) return out;
  const rows = await reader.select().from(contentItemApprovals)
    .where(inArray(contentItemApprovals.itemId, itemIds))
    .orderBy(asc(contentItemApprovals.itemId), desc(contentItemApprovals.createdAt), desc(contentItemApprovals.id));
  for (const r of rows) if (!out.has(r.itemId)) out.set(r.itemId, r);
  return out;
}

interface TextAuthor {
  authorId: string | null;
  /** The agent run that wrote it; null for a person's session (and every version before migration 0065). */
  runId: string | null;
}

/** Who wrote each item's text as it stands: the author of its newest version, and the run it came from. */
async function latestTextAuthors(itemIds: string[]): Promise<Map<string, TextAuthor>> {
  const out = new Map<string, TextAuthor>();
  if (!itemIds.length) return out;
  const { db } = getDb();
  const rows = await db.selectDistinctOn([contentItemVersions.itemId], {
    itemId: contentItemVersions.itemId, authorId: contentItemVersions.authorId, runId: contentItemVersions.runId,
  })
    .from(contentItemVersions)
    .where(inArray(contentItemVersions.itemId, itemIds))
    .orderBy(contentItemVersions.itemId, desc(contentItemVersions.createdAt), desc(contentItemVersions.id));
  for (const r of rows) out.set(r.itemId, { authorId: r.authorId, runId: r.runId });
  return out;
}

/**
 * Whether the reader wrote the text as it stands: the same user, and the same
 * hand. An agent run owns only what an agent run wrote: under its owner's id a
 * personal assistant must not take the owner's own text for its own, and a
 * version that names no run counts as a person's.
 */
function textIsReaders(actor: Actor, author: TextAuthor): boolean {
  if (author.authorId !== actor.userId) return false;
  return actor.runId ? author.runId !== null : author.runId === null;
}

/** Whether the item's newest approval still stands: approved, published, or paused from approved. */
function snapshotStands(item: ItemRow): boolean {
  return item.status === 'approved' || item.status === 'published' || (item.status === 'paused' && item.pausedFrom === 'approved');
}

function brandCard(b: BrandRow) {
  return { bannedSymbols: strings(b.bannedSymbols), bannedWords: strings(b.bannedWords), neverMention: strings(b.neverMention) };
}

/** A cross-posted publication and its versions share one key: the id of the one they were made from. */
const groupKey = (i: Pick<ItemRow, 'id' | 'siblingOf'>): string => i.siblingOf ?? i.id;

/** Every live version in the groups these publications belong to that the reader may see, by group. */
async function groupsOf(actor: Actor, items: ItemRow[]): Promise<Map<string, ContentItemView[]>> {
  const keys = [...new Set(items.map(groupKey))];
  const brandIds = (await visibleBrands(actor)).map((b) => b.id);
  const groups = new Map<string, ContentItemView[]>();
  if (!keys.length || !brandIds.length) return groups;
  const rows = await getDb().db.select().from(contentItems)
    .where(and(isNull(contentItems.deletedAt), inArray(contentItems.brandId, brandIds), or(inArray(contentItems.id, keys), inArray(contentItems.siblingOf, keys))))
    .orderBy(asc(contentItems.createdAt), asc(contentItems.id));
  // Alone in its group: nothing to show, so nothing more is read.
  const size = new Map<string, number>();
  for (const r of rows) size.set(groupKey(r), (size.get(groupKey(r)) ?? 0) + 1);
  const seen = rows.filter((r) => size.get(groupKey(r))! > 1 && (!isGuest(actor) || contentItemVisibleToGuest(r.status, r.pausedFrom)));
  const views = await itemViews(actor, seen);
  views.forEach((v, n) => {
    const key = groupKey(seen[n]!);
    groups.set(key, [...(groups.get(key) ?? []), v]);
  });
  return groups;
}

async function itemViews(actor: Actor, items: ItemRow[], opts: { card?: boolean } = {}): Promise<ContentItemView[]> {
  if (!items.length) return [];
  const { db } = getDb();
  const ids = items.map((i) => i.id);
  const brandIds = [...new Set(items.map((i) => i.brandId))];
  const accountIds = [...new Set(items.map((i) => i.accountId))];
  const rubricIds = [...new Set(items.map((i) => i.rubricId).filter((x): x is string => !!x))];
  const guest = isGuest(actor);
  const [brands, accounts, rubrics, parts, approvals, textAuthors, media, groups] = await Promise.all([
    db.select({ brand: contentBrands, visibility: projects.visibility }).from(contentBrands)
      .innerJoin(projects, eq(projects.id, contentBrands.projectId)).where(inArray(contentBrands.id, brandIds)),
    db.select({ account: contentAccounts, network: contentNetworks }).from(contentAccounts)
      .innerJoin(contentNetworks, eq(contentNetworks.id, contentAccounts.networkId)).where(inArray(contentAccounts.id, accountIds)),
    rubricIds.length && !guest ? db.select().from(contentRubrics).where(inArray(contentRubrics.id, rubricIds)) : Promise.resolve([]),
    partsOf(ids),
    opts.card ? latestApprovals(ids.filter((id) => snapshotStands(items.find((i) => i.id === id)!))) : Promise.resolve(new Map<string, ApprovalRow>()),
    opts.card && !guest ? latestTextAuthors(ids) : Promise.resolve(new Map<string, TextAuthor>()),
    opts.card ? itemMediaViews(actor, ids) : Promise.resolve(new Map<string, ContentItemAssetView[]>()),
    opts.card ? groupsOf(actor, items) : Promise.resolve(new Map<string, ContentItemView[]>()),
  ]);
  const channels = opts.card && !guest ? await channelsOf(accountIds) : new Map();
  const connected = items.filter((i) => channels.has(i.accountId));
  const [deliveries, files] = await Promise.all([
    deliveriesOf(connected.flatMap((i) => approvals.get(i.id)?.id ?? [])),
    filesOf(connected.flatMap((i) => (media.get(i.id) ?? []).map((m) => m.assetVersionId))),
  ]);
  const userIds = [...new Set([
    ...items.map((i) => i.assigneeId),
    ...[...approvals.values()].map((a) => a.approverId),
    ...[...textAuthors.values()].map((t) => t.authorId),
  ].filter((x): x is string => !!x))];
  const people = userIds.length
    ? new Map((await db.select({ id: users.id, name: users.name, actorType: users.actorType }).from(users).where(inArray(users.id, userIds))).map((u) => [u.id, u]))
    : new Map<string, { id: string; name: string; actorType: string }>();
  const brandById = new Map(brands.map((b) => [b.brand.id, b]));
  const accountById = new Map(accounts.map((a) => [a.account.id, a]));
  const rubricById = new Map(rubrics.map((r) => [r.id, r]));

  return items.map((i) => {
    const b = brandById.get(i.brandId)!;
    const a = accountById.get(i.accountId)!;
    const role = effectiveProjectRole(actor, { id: b.brand.projectId, visibility: b.visibility as 'workspace' | 'private' });
    const member = isProjectMember(role);
    const itemParts = parts.get(i.id) ?? [];
    const rubric = i.rubricId ? rubricById.get(i.rubricId) : null;
    const approval = approvals.get(i.id);
    const view: ContentItemView = {
      id: i.id,
      brand: { id: b.brand.id, name: b.brand.name, color: b.brand.color, projectId: b.brand.projectId },
      account: {
        id: a.account.id, handle: a.account.handle, archived: !!a.account.archivedAt,
        network: { id: a.network.id, kind: a.network.kind, name: a.network.name, charLimit: a.network.charLimit },
      },
      type: i.type,
      status: i.status as ContentItemStatus,
      pausedFrom: (i.pausedFrom as ContentItemStatus | null) ?? null,
      returned: i.returned,
      publishAt: iso(i.publishAt),
      timezone: i.timezone,
      topic: i.topic,
      mediaNote: i.mediaNote,
      blocker: i.blocker,
      sources: strings(i.sources),
      targetUrl: i.targetUrl,
      publishedUrl: i.publishedUrl,
      publishedAt: iso(i.publishedAt),
      assignee: i.assigneeId ? (people.get(i.assigneeId) ?? { id: i.assigneeId, name: '', actorType: 'user' }) : null,
      ...(guest ? {} : { rubric: rubric ? { id: rubric.id, name: rubric.name, color: rubric.color, archived: !!rubric.archivedAt } : null }),
      ...(guest ? {} : { ideaId: i.ideaId }),
      siblingOf: i.siblingOf,
      externalKey: i.externalKey,
      customFields: (i.customFields as Record<string, unknown>) ?? {},
      parts: itemParts,
      createdBy: i.createdBy,
      createdAt: i.createdAt.toISOString(),
      updatedAt: i.updatedAt.toISOString(),
      version: i.version,
      access: {
        edit: !guest && member && i.status !== 'published',
        review: member && (i.status === 'in_review' || i.status === 'approved'),
        delete: !guest && (role === 'admin' || (member && i.createdBy === actor.userId && (i.status === 'idea' || i.status === 'draft'))),
        admin: !guest && role === 'admin',
        // The comments route's rule (addComment): a member of the brand's project, guests included.
        comment: member,
      },
    };
    if (opts.card) {
      view.snapshot = approval ? (approval.snapshot as ContentSnapshot) : null;
      view.snapshotHash = approval?.snapshotHash ?? null;
      view.approvedBy = approval ? {
        id: approval.approverId, via: approval.approverId ? null : 'client_link' as const,
        name: approval.approverId ? people.get(approval.approverId)?.name ?? '' : approval.clientName ?? '',
      } : null;
      view.approvedAt = approval ? approval.createdAt.toISOString() : null;
      view.assets = media.get(i.id) ?? [];
      view.siblings = (groups.get(groupKey(i)) ?? []).filter((v) => v.id !== i.id).map((v) => ({
        id: v.id, brand: v.brand, account: v.account, type: v.type, status: v.status, returned: v.returned,
        publishAt: v.publishAt, publishedUrl: v.publishedUrl, version: v.version,
        sameText: sameParts(v.parts, itemParts), access: { edit: v.access.edit },
      }));
      // The checks quote the card's bans, which a guest does not read.
      if (!guest) {
        view.delivery = deliveryView({
          item: i, parts: itemParts, files: view.assets.map((m) => files.get(m.assetVersionId) ?? null), networkKind: a.network.kind,
          archived: !!a.account.archivedAt, approvedAt: approval?.createdAt ?? null, channel: channels.get(i.accountId), delivery: approval && deliveries.get(approval.id),
        });
      }
      if (!guest) view.warnings = checkContentText(itemParts, { name: a.network.name, charLimit: a.network.charLimit }, brandCard(b.brand));
      if (!guest) {
        const author = textAuthors.get(i.id);
        const p = author?.authorId ? people.get(author.authorId) : undefined;
        view.textBy = author?.authorId
          ? { id: author.authorId, name: p?.name ?? '', actorType: p?.actorType ?? 'user', you: textIsReaders(actor, author) }
          : null;
      }
    }
    return view;
  });
}

export async function cardView(actor: Actor, item: ItemRow): Promise<ContentItemView> {
  return (await itemViews(actor, [item], { card: true }))[0]!;
}

/** Publications the caller already holds the right to read: as cards, and as rows. */
export const itemCards = (actor: Actor, rows: ItemRow[]): Promise<ContentItemView[]> => itemViews(actor, rows, { card: true });
export const itemRows = (actor: Actor, rows: ItemRow[]): Promise<ContentItemView[]> => itemViews(actor, rows);

/** What an action answers when its actor can no longer see the publication it moved. */
export interface ContentItemReceipt {
  ok: true;
  id: string;
  status: ContentItemStatus;
}

/**
 * The answer to an action: the card, or only a receipt when the move took
 * the publication out of the actor's sight – a guest who returns it to draft
 * is told it went, not shown the draft (KD3).
 */
async function actionResult(actor: Actor, item: ItemRow): Promise<ContentItemView | ContentItemReceipt> {
  if (isGuest(actor) && !contentItemVisibleToGuest(item.status, item.pausedFrom)) {
    return { ok: true, id: item.id, status: item.status as ContentItemStatus };
  }
  return cardView(actor, item);
}

export async function getItem(actor: Actor, id: string): Promise<ContentItemView> {
  const { item } = await assertItem(actor, id, 'viewer');
  return cardView(actor, item);
}

/** Which publications a list holds: the brands given, what a guest may see of them, and the filters asked for. */
function listConds(actor: Actor, brandIds: string[], q: z.infer<typeof contentItemListQuerySchema>): (SQL | undefined)[] {
  const { db } = getDb();
  const conds: (SQL | undefined)[] = [inArray(contentItems.brandId, brandIds), isNull(contentItems.deletedAt)];
  // A guest sees publications from review on, a paused one by the status it left (KD3).
  if (isGuest(actor)) {
    conds.push(or(
      inArray(contentItems.status, [...CONTENT_GUEST_STATUSES]),
      and(eq(contentItems.status, 'paused'), inArray(contentItems.pausedFrom, [...CONTENT_GUEST_STATUSES])),
    ));
  }
  if (q.accountId) conds.push(eq(contentItems.accountId, q.accountId));
  if (q.networkId) {
    conds.push(inArray(contentItems.accountId,
      db.select({ id: contentAccounts.id }).from(contentAccounts).where(eq(contentAccounts.networkId, q.networkId))));
  }
  if (q.status?.length) conds.push(inArray(contentItems.status, q.status));
  if (q.type?.length) conds.push(inArray(contentItems.type, q.type));
  if (q.rubricId) conds.push(eq(contentItems.rubricId, q.rubricId));
  if (q.assigneeId) conds.push(eq(contentItems.assigneeId, q.assigneeId));
  const dated = and(
    isNotNull(contentItems.publishAt),
    q.from ? gte(contentItems.publishAt, new Date(q.from)) : undefined,
    q.to ? lt(contentItems.publishAt, new Date(q.to)) : undefined,
  );
  conds.push(q.undated === '1' ? or(dated, isNull(contentItems.publishAt)) : dated);
  return conds;
}

export async function listItems(actor: Actor, q: z.infer<typeof contentItemListQuerySchema>): Promise<ContentItemView[]> {
  let brandIds = (await visibleBrands(actor)).map((b) => b.id);
  if (q.brandId) brandIds = brandIds.filter((id) => id === q.brandId);
  if (!brandIds.length) return [];
  const rows = await getDb().db.select().from(contentItems).where(and(...listConds(actor, brandIds, q)))
    .orderBy(sql`${contentItems.publishAt} asc nulls last`, asc(contentItems.createdAt), asc(contentItems.id))
    .limit(q.limit);
  return itemViews(actor, rows);
}

/** What the Inbox asks the list for under "In review" (web: useContentReviewQueue). */
const IN_REVIEW = contentItemListQuerySchema.parse({ status: 'in_review', undated: '1' });

/**
 * How many publications in review the actor may approve: the Inbox's "In
 * review", counted for its badge. The same publications as that list, kept
 * to the ones whose `access.review` it says yes to. In review, that is the
 * actor's role on the brand's project alone, so it is settled per brand
 * here and the publications are counted in SQL, none of them read. `brands`
 * are the visible ones (visibleBrandRoles).
 */
export async function countInReview(actor: Actor, brands: BrandRole[]): Promise<number> {
  const brandIds = brands.filter((b) => isProjectMember(b.role)).map((b) => b.id);
  if (!brandIds.length) return 0;
  const [row] = await getDb().db.select({ n: sql<number>`count(*)::int` }).from(contentItems)
    .where(and(...listConds(actor, brandIds, IN_REVIEW)));
  return Number(row?.n ?? 0);
}

// ── Validation of references ──

export async function loadAccount(id: string): Promise<AccountRow> {
  const { db } = getDb();
  const [row] = await db.select().from(contentAccounts).where(eq(contentAccounts.id, id));
  if (!row) throw err.notFound('Account not found');
  return row;
}

/** A rubric of this brand; an archived one takes no new publications. */
export async function checkRubric(brandId: string, rubricId: string): Promise<void> {
  const { db } = getDb();
  const [r] = await db.select().from(contentRubrics).where(eq(contentRubrics.id, rubricId));
  if (!r || r.brandId !== brandId) throw err.domain('The rubric is not one of this brand\'s', { field: 'rubricId' });
  if (r.archivedAt) throw err.domain(`The rubric "${r.name}" is archived`, { field: 'rubricId' });
}

/** An idea of this brand (U5): the link from a publication names one that is there. */
async function checkIdea(brandId: string, ideaId: string): Promise<void> {
  const { db } = getDb();
  const [idea] = await db.select({ brandId: contentIdeas.brandId }).from(contentIdeas)
    .where(and(eq(contentIdeas.id, ideaId), isNull(contentIdeas.deletedAt)));
  if (!idea || idea.brandId !== brandId) throw err.domain('The idea is not one of this brand\'s', { field: 'ideaId' });
}

/** The live idea that became this publication, if one did. */
async function takenBy(itemId: string): Promise<string | null> {
  const { db } = getDb();
  const [idea] = await db.select({ id: contentIdeas.id }).from(contentIdeas)
    .where(and(eq(contentIdeas.contentItemId, itemId), eq(contentIdeas.status, 'taken'), isNull(contentIdeas.deletedAt)));
  return idea?.id ?? null;
}

/** The idea, if it is a live one of this brand; otherwise null. */
async function liveIdea(brandId: string, ideaId: string | null): Promise<string | null> {
  if (!ideaId) return null;
  const { db } = getDb();
  const [idea] = await db.select({ id: contentIdeas.id }).from(contentIdeas)
    .where(and(eq(contentIdeas.id, ideaId), eq(contentIdeas.brandId, brandId), isNull(contentIdeas.deletedAt)));
  return idea?.id ?? null;
}

/** A person or agent who can open the brand's project. */
async function checkAssignee(projectId: string, userId: string): Promise<void> {
  if (!(await userCanOpenProject(userId, projectId))) {
    throw err.domain('The assignee cannot open this brand\'s project', { field: 'assigneeId' });
  }
}

async function workspaceTimezone(): Promise<string> {
  const { db } = getDb();
  const [ws] = await db.select({ timezone: schema.workspaceSettings.timezone }).from(schema.workspaceSettings).limit(1);
  return ws?.timezone ?? 'Europe/Kyiv';
}

// ── Writing ──

async function writeParts(tx: Tx, actor: Actor, itemId: string, parts: Part[], replace: boolean): Promise<void> {
  if (replace) await tx.delete(contentItemParts).where(eq(contentItemParts.itemId, itemId));
  if (parts.length) {
    await tx.insert(contentItemParts).values(parts.map((p, position) => ({ id: ulid(), itemId, position, body: p.body })));
  }
  // Every change to the text is kept (R6).
  await tx.insert(contentItemVersions).values({
    id: ulid(), itemId, parts: parts.map((p) => ({ body: p.body })), authorId: actor.userId, runId: actor.runId ?? null,
  });
}

function externalKeyTaken(key: string | null | undefined) {
  return err.domain(`This brand already has a publication with the external key "${key}"`, { field: 'externalKey' });
}

/**
 * A new publication, and with `also` one linked version for each more account
 * of the brand (R11). They are written in one transaction, so a refused
 * account leaves none behind; from then on each is its own publication, with
 * its own text, review and approval (KD5).
 */
export async function createItem(actor: Actor, input: z.infer<typeof contentItemInputSchema>): Promise<ContentItemView> {
  const account = await loadAccount(input.accountId);
  const brand = await assertBrand(actor, account.brandId, 'member');
  assertItemWriter(actor);
  const also = input.also ?? [];
  if (new Set([account.id, ...also.map((v) => v.accountId)]).size !== also.length + 1) {
    throw err.domain('Name each account once', { field: 'also' });
  }
  const others = await Promise.all(also.map(async (v) => {
    const a = await loadAccount(v.accountId);
    if (a.brandId !== brand.id) {
      // One of a brand the actor cannot open reads as one that does not exist.
      await assertBrand(actor, a.brandId).catch(() => { throw err.notFound('Account not found'); });
      throw err.domain('An account in also belongs to another brand: duplicate the publication to it instead', { field: 'also' });
    }
    return { account: a, v };
  }));
  const first: NewItem = {
    status: input.status, type: input.type, publishAt: input.publishAt ? new Date(input.publishAt) : null,
    timezone: input.timezone, topic: input.topic ?? '', mediaNote: input.mediaNote ?? null, blocker: input.blocker || null,
    sources: input.sources ?? [], targetUrl: input.targetUrl ?? null, assigneeId: input.assigneeId ?? null,
    rubricId: input.rubricId ?? null, ideaId: input.ideaId ?? null, externalKey: input.externalKey ?? null,
    customFields: input.customFields ?? {}, siblingOf: null, parts: input.parts ?? [],
  };
  const versions: PreparedItem[] = [];
  for (const { account: a, v } of others) {
    versions.push(await prepareItem(brand, a, { ...first, externalKey: null, type: v.type ?? first.type, parts: v.parts ?? first.parts }));
  }
  return insertItem(actor, brand, account, first, { action: 'created' }, async (tx, row) => {
    for (const p of versions) {
      await writeItem(tx, actor, brand, { ...p, v: { ...p.v, siblingOf: row.id } }, { action: 'created', diff: { versionOf: row.id } });
    }
  });
}

export interface NewItem {
  status: 'idea' | 'draft';
  type: ContentItemType;
  publishAt: Date | null;
  timezone?: string;
  topic: string;
  mediaNote: string | null;
  blocker: string | null;
  sources: string[];
  targetUrl: string | null;
  assigneeId: string | null;
  rubricId: string | null;
  ideaId: string | null;
  externalKey: string | null;
  customFields: Record<string, unknown>;
  siblingOf: string | null;
  parts: Part[];
  /** Set by an upsert: the fingerprint of what it wrote, computed once the time zone is known. */
  upsert?: boolean;
  /** Pinned asset versions to carry over (a duplicate on the same brand). */
  media?: string[];
}

/** A new publication that passed the rules which hold for all of them, ready to write. */
interface PreparedItem { account: AccountRow; v: NewItem; timezone: string }

async function prepareItem(brand: BrandRow, account: AccountRow, v: NewItem): Promise<PreparedItem> {
  if (account.archivedAt) throw err.domain(`The account ${account.handle} is archived and takes no new publications`, { field: 'accountId' });
  if (v.rubricId) await checkRubric(brand.id, v.rubricId);
  if (v.ideaId) await checkIdea(brand.id, v.ideaId);
  if (v.assigneeId) await checkAssignee(brand.projectId, v.assigneeId);
  return { account, v, timezone: v.timezone ?? (await workspaceTimezone()) };
}

async function writeItem(tx: Tx, actor: Actor, brand: BrandRow, { account, v, timezone }: PreparedItem, trail: { action: string; diff?: Record<string, unknown> }): Promise<ItemRow> {
  const id = ulid();
  const upsertFingerprint = v.upsert
    ? fingerprintOf({
      accountId: account.id, type: v.type, publishAt: iso(v.publishAt), timezone, topic: v.topic, rubricId: v.rubricId,
      targetUrl: v.targetUrl, mediaNote: v.mediaNote, sources: v.sources, assigneeId: v.assigneeId, parts: v.parts,
    })
    : null;
  const [created] = await tx.insert(contentItems).values({
    id, brandId: brand.id, accountId: account.id, type: v.type, status: v.status, publishAt: v.publishAt, timezone,
    topic: v.topic, mediaNote: v.mediaNote, blocker: v.blocker, sources: v.sources, targetUrl: v.targetUrl,
    assigneeId: v.assigneeId, rubricId: v.rubricId, ideaId: v.ideaId, siblingOf: v.siblingOf, externalKey: v.externalKey,
    customFields: v.customFields, createdBy: actor.userId, upsertFingerprint,
  }).returning();
  await writeParts(tx, actor, id, v.parts, false);
  if (v.media?.length) {
    await tx.insert(contentItemAssets).values(v.media.map((assetVersionId, position) => ({ itemId: id, assetVersionId, position })));
  }
  await writeActivity(tx, {
    entityType: 'content_item', entityId: id, action: trail.action,
    after: { status: v.status, type: v.type, accountId: account.id, publishAt: iso(v.publishAt), parts: v.parts.length },
    ...(trail.diff ? { diff: trail.diff } : {}),
    actorId: actor.userId, actorType: actor.actorType,
  });
  return created!;
}

/**
 * Every new publication is written here, with the rules that hold for all of
 * them. `within` runs inside the same transaction once the row is written:
 * an idea becoming this publication is marked taken there (ideas.ts), so the
 * two never disagree, and its versions for other accounts are written there.
 */
export async function insertItem(
  actor: Actor, brand: BrandRow, account: AccountRow, v: NewItem, trail: { action: string; diff?: Record<string, unknown> },
  within?: (tx: Tx, row: ItemRow) => Promise<void>,
): Promise<ContentItemView> {
  const prepared = await prepareItem(brand, account, v);
  let row: ItemRow;
  try {
    row = await getDb().db.transaction(async (tx) => {
      const created = await writeItem(tx, actor, brand, prepared, trail);
      if (within) await within(tx, created);
      return created;
    });
  } catch (e) {
    if (uniqueViolation(e)) throw externalKeyTaken(v.externalKey);
    throw e;
  }
  return cardView(actor, row);
}

export async function updateItem(
  actor: Actor, id: string, input: z.infer<typeof contentItemPatchSchema>, opts: { upsertFingerprint?: string } = {},
): Promise<ContentItemView> {
  const { item: before, brand } = await assertItem(actor, id, 'member');
  assertItemWriter(actor);
  assertVersion(before, input.version, await cardView(actor, before));
  const patch: Partial<ItemRow> = {};
  const changed = new Set<string>();

  if (input.accountId !== undefined && input.accountId !== before.accountId) {
    const account = await loadAccount(input.accountId);
    if (account.brandId !== before.brandId) {
      throw err.domain('The account belongs to another brand: duplicate the publication to it instead', { field: 'accountId' });
    }
    if (account.archivedAt) throw err.domain(`The account ${account.handle} is archived`, { field: 'accountId' });
    patch.accountId = account.id;
    changed.add('accountId');
  }
  if (input.type !== undefined && input.type !== before.type) {
    await assertTypeKeepsLink(id, input.type);
    patch.type = input.type;
    changed.add('type');
  }
  if (input.publishAt !== undefined) {
    const next = input.publishAt ? new Date(input.publishAt) : null;
    if ((next?.getTime() ?? null) !== (before.publishAt?.getTime() ?? null)) { patch.publishAt = next; changed.add('publishAt'); }
  }
  if (input.targetUrl !== undefined && input.targetUrl !== before.targetUrl) { patch.targetUrl = input.targetUrl; changed.add('targetUrl'); }
  const currentParts = (await partsOf([id])).get(id) ?? [];
  const nextParts = input.parts?.map((p) => ({ body: p.body }));
  if (nextParts && !sameParts(currentParts, nextParts)) changed.add('parts');

  if (input.timezone !== undefined && input.timezone !== before.timezone) { patch.timezone = input.timezone; changed.add('timezone'); }
  if (input.topic !== undefined && input.topic !== before.topic) { patch.topic = input.topic; changed.add('topic'); }
  if (input.mediaNote !== undefined && input.mediaNote !== before.mediaNote) { patch.mediaNote = input.mediaNote; changed.add('mediaNote'); }
  if (input.blocker !== undefined && (input.blocker || null) !== before.blocker) { patch.blocker = input.blocker || null; changed.add('blocker'); }
  if (input.sources !== undefined && JSON.stringify(input.sources) !== JSON.stringify(strings(before.sources))) { patch.sources = input.sources; changed.add('sources'); }
  if (input.assigneeId !== undefined && input.assigneeId !== before.assigneeId) {
    if (input.assigneeId) await checkAssignee(brand.projectId, input.assigneeId);
    patch.assigneeId = input.assigneeId;
    changed.add('assigneeId');
  }
  if (input.rubricId !== undefined && input.rubricId !== before.rubricId) {
    if (input.rubricId) await checkRubric(before.brandId, input.rubricId);
    patch.rubricId = input.rubricId;
    changed.add('rubricId');
  }
  if (input.ideaId !== undefined && input.ideaId !== before.ideaId) {
    // A publication made from an idea keeps that link: the idea is marked
    // taken and points back here. The link changes from the idea's side, or
    // by deleting the publication, which returns the idea to the bank.
    if (await takenBy(id)) {
      throw err.domain('This publication was made from an idea: delete the publication to return the idea to the bank', { field: 'ideaId' });
    }
    if (input.ideaId) await checkIdea(before.brandId, input.ideaId);
    patch.ideaId = input.ideaId;
    changed.add('ideaId');
  }
  if (input.externalKey !== undefined && input.externalKey !== before.externalKey) { patch.externalKey = input.externalKey; changed.add('externalKey'); }
  if (input.customFields !== undefined) { patch.customFields = input.customFields; changed.add('customFields'); }

  const snapshotChanged = SNAPSHOT_FIELDS.filter((f) => changed.has(f));
  if (before.status === 'published' && snapshotChanged.length) {
    throw err.domain(`This publication is already published; its ${snapshotChanged.join(', ')} can no longer change`);
  }
  if (input.status !== undefined && input.status !== before.status) {
    if (before.status === 'paused') throw err.domain('Resume the publication before changing its status');
    if (!canMoveContentItem(before.status as ContentItemStatus, input.status)) {
      throw err.domain(`A publication cannot move from ${before.status} to ${input.status} here`, { field: 'status' });
    }
    patch.status = input.status;
    changed.add('status');
  }
  // What the approval covered changed: it no longer stands (KD5). A paused
  // publication that was approved resumes to draft instead.
  let fellBack = false;
  if (snapshotChanged.length && before.status === 'approved' && patch.status === undefined) {
    patch.status = 'draft';
    fellBack = true;
  }
  if (snapshotChanged.length && before.status === 'paused' && before.pausedFrom === 'approved') {
    patch.pausedFrom = 'draft';
    fellBack = true;
  }
  // A rubric is required from review on (R7): judged on where this edit
  // leaves the publication, a paused one by the status it resumes to.
  const status = patch.status ?? before.status;
  const standing = status === 'paused' ? (patch.pausedFrom !== undefined ? patch.pausedFrom : before.pausedFrom) : status;
  // One sent to review without a rubric (its brand had none) is not held to it.
  if (before.rubricId && patch.rubricId === null && standing && RUBRIC_REQUIRED.includes(standing as ContentItemStatus)) {
    throw err.domain(`A publication that is ${standing.replace('_', ' ')} keeps its rubric; move it back to draft to clear it`, { field: 'rubricId' });
  }
  if (!changed.size) return cardView(actor, before);
  if (opts.upsertFingerprint !== undefined) patch.upsertFingerprint = opts.upsertFingerprint;

  const { db } = getDb();
  let updated: ItemRow;
  try {
    updated = await db.transaction(async (tx) => {
      // The row is written even when only the parts change, so the version
      // moves and an approval made against the old one is refused.
      const [row] = await tx.update(contentItems).set({ ...patch, updatedAt: new Date() })
        .where(and(eq(contentItems.id, id), eq(contentItems.version, before.version)))
        .returning();
      const done = assertUpdated(row, null);
      await assertNotSending(tx, [id]);
      if (changed.has('parts')) await writeParts(tx, actor, id, nextParts!, true);
      await syncTouchOnEdit(tx, done, changed);
      const fields = [...changed].filter((f) => f !== 'parts' && f !== 'customFields');
      await writeActivity(tx, {
        entityType: 'content_item', entityId: id, action: 'updated',
        before: { ...Object.fromEntries(fields.map((f) => [f, auditValue(before, f)])), ...(changed.has('parts') ? { parts: currentParts.length } : {}) },
        after: { ...Object.fromEntries(fields.map((f) => [f, auditValue(done, f)])), ...(changed.has('parts') ? { parts: nextParts!.length } : {}) },
        actorId: actor.userId, actorType: actor.actorType,
      });
      if (fellBack) {
        await writeActivity(tx, {
          entityType: 'content_item', entityId: id, action: 'approval_withdrawn',
          diff: { reason: 'changed_after_approval', fields: snapshotChanged },
          actorId: actor.userId, actorType: actor.actorType,
        });
      }
      return done;
    });
  } catch (e) {
    if (uniqueViolation(e)) throw externalKeyTaken(input.externalKey);
    if ((e as { code?: string }).code === 'version_conflict') throw err.conflict('The record was modified by someone else', await cardView(actor, before));
    throw e;
  }
  return cardView(actor, updated);
}

function auditValue(row: ItemRow, field: string): unknown {
  const v = (row as Record<string, unknown>)[field];
  return v instanceof Date ? v.toISOString() : v;
}

// ── Upsert by external key (U4) ──

/** The fields an upsert writes, as they stand: what its fingerprint hashes. */
interface UpsertState {
  accountId: string;
  type: string;
  publishAt: string | null;
  timezone: string;
  topic: string;
  rubricId: string | null;
  targetUrl: string | null;
  mediaNote: string | null;
  sources: string[];
  assigneeId: string | null;
  parts: Part[];
}

/**
 * SHA-256 of the canonical JSON of the fields an upsert writes. Stored with
 * each upsert and compared at the next: a row that no longer hashes to it was
 * changed another way since – by a person in the app, or by another tool.
 */
export function fingerprintOf(s: UpsertState): string {
  return sha256(canonicalJson({ ...s, parts: s.parts.map((p) => p.body) }));
}

function upsertStateOf(item: ItemRow, parts: Part[]): UpsertState {
  return {
    accountId: item.accountId, type: item.type, publishAt: iso(item.publishAt), timezone: item.timezone, topic: item.topic,
    rubricId: item.rubricId, targetUrl: item.targetUrl, mediaNote: item.mediaNote, sources: strings(item.sources),
    assigneeId: item.assigneeId, parts,
  };
}

type UpsertInput = z.infer<typeof contentItemUpsertSchema>;

/** What an upsert did, or with dryRun would do. */
export interface ContentUpsertResult {
  action: 'created' | 'updated' | 'unchanged' | 'would_create' | 'would_update';
  itemId: string | null;
  /** The fields it changes (or would), by CONTENT_UPSERT_FIELDS name. */
  changed: string[];
  /** The version of the publication the key found, as this call read it: what expectVersion pins a later write to. */
  version?: number;
  /** The card, after a write or for an unchanged publication (dry run or not); none for a dry run that would write. */
  item?: ContentItemView;
}

const EDITED_SINCE_UPSERT = 'was changed in ordi since it was last written by upsert';
/** The statuses an upsert writes over without force: before anyone reviews it. */
const UPSERT_OPEN: readonly string[] = ['idea', 'draft'];

/**
 * Create or update the brand's publication with this external key, holding
 * to upsert_task's contract (packages/mcp/src/tasks.ts):
 * - a re-run finds the publication by its key and never files a second one;
 *   a run that would change nothing writes nothing;
 * - a publication changed another way since the last upsert (its fields no
 *   longer hash to the stored fingerprint, or it has none), or one past
 *   draft, is refused without force, so a person's edit or review is never
 *   replaced with stale generated text;
 * - every write stores the fingerprint of what it wrote.
 * The checks and the write share the version read here as their guard.
 */
export async function upsertItem(actor: Actor, input: UpsertInput): Promise<ContentUpsertResult> {
  const account = await loadAccount(input.accountId);
  const brand = await assertBrand(actor, account.brandId, 'member');
  assertItemWriter(actor);
  const { db } = getDb();
  const [existing] = await db.select().from(contentItems)
    .where(and(eq(contentItems.brandId, account.brandId), eq(contentItems.externalKey, input.externalKey), isNull(contentItems.deletedAt)));
  if (input.expectItemId !== undefined && (existing?.id ?? null) !== input.expectItemId) {
    throw err.conflict('Not run: the key now names a different publication (or none) than when this was proposed. Nothing was changed; propose it again.', { itemId: existing?.id ?? null });
  }

  if (!existing) {
    if (input.dryRun) return { action: 'would_create', itemId: null, changed: [...CONTENT_UPSERT_FIELDS].filter((f) => input[f] !== undefined) };
    const item = await insertItem(actor, brand, account, {
      status: input.status ?? 'draft', type: input.type ?? 'post', publishAt: input.publishAt ? new Date(input.publishAt) : null,
      timezone: input.timezone, topic: input.topic ?? '', mediaNote: input.mediaNote ?? null, blocker: null,
      sources: input.sources ?? [], targetUrl: input.targetUrl ?? null, assigneeId: input.assigneeId ?? null,
      rubricId: input.rubricId ?? null, ideaId: null, externalKey: input.externalKey, customFields: {}, siblingOf: null,
      parts: (input.parts ?? []).map((p) => ({ body: p.body })), upsert: true,
    }, { action: 'created', diff: { via: 'upsert' } });
    return { action: 'created', itemId: item.id, changed: [...CONTENT_UPSERT_FIELDS].filter((f) => input[f] !== undefined), item };
  }

  // The key is the brand's, but the item answers to its own access rules.
  await assertItem(actor, existing.id, 'member');
  // Decided on an earlier read (a dry run, an approved proposal): a version
  // that moved since is refused, so the caller decides again on what is there.
  if (input.expectVersion !== undefined && existing.version !== input.expectVersion) {
    throw err.conflict('The record was modified by someone else', { itemId: existing.id, version: existing.version });
  }
  const current = upsertStateOf(existing, (await partsOf([existing.id])).get(existing.id) ?? []);
  const next: UpsertState = {
    accountId: account.id,
    type: input.type ?? current.type,
    publishAt: input.publishAt !== undefined ? (input.publishAt ? new Date(input.publishAt).toISOString() : null) : current.publishAt,
    timezone: input.timezone ?? current.timezone,
    topic: input.topic ?? current.topic,
    rubricId: input.rubricId !== undefined ? input.rubricId : current.rubricId,
    targetUrl: input.targetUrl !== undefined ? input.targetUrl : current.targetUrl,
    mediaNote: input.mediaNote !== undefined ? input.mediaNote : current.mediaNote,
    sources: input.sources ?? current.sources,
    assigneeId: input.assigneeId !== undefined ? input.assigneeId : current.assigneeId,
    parts: input.parts ? input.parts.map((p) => ({ body: p.body })) : current.parts,
  };
  const changed = CONTENT_UPSERT_FIELDS.filter((f) => canonicalJson(current[f]) !== canonicalJson(next[f]));
  if (!changed.length) {
    return { action: 'unchanged', itemId: existing.id, changed: [], version: existing.version, item: await cardView(actor, existing) };
  }
  if (!input.force) {
    if (!existing.upsertFingerprint || existing.upsertFingerprint !== fingerprintOf(current)) {
      throw err.conflict(
        `The publication with the key "${input.externalKey}" ${existing.upsertFingerprint ? EDITED_SINCE_UPSERT : 'was not written by upsert'}: its text, time, account, rubric or another field differs from what the last upsert wrote. `
        + 'Read it with get_content and merge your change into it with update_content, or call again with force to replace it.',
        { itemId: existing.id, reason: 'edited' },
      );
    }
    if (!UPSERT_OPEN.includes(existing.status)) {
      throw err.conflict(
        `The publication with the key "${input.externalKey}" is ${existing.status.replace('_', ' ')}: a person has it for review or approved it, so an upsert does not change it. `
        + 'Read it with get_content; call again with force only if it must change (an approved one then goes back to draft).',
        { itemId: existing.id, reason: 'status', status: existing.status },
      );
    }
  }
  if (input.dryRun) return { action: 'would_update', itemId: existing.id, changed, version: existing.version };
  const patch: z.infer<typeof contentItemPatchSchema> = { version: existing.version };
  for (const f of changed) {
    if (f === 'parts') patch.parts = next.parts;
    else (patch as Record<string, unknown>)[f] = next[f];
  }
  const item = await updateItem(actor, existing.id, patch, { upsertFingerprint: fingerprintOf(next) });
  return { action: 'updated', itemId: existing.id, changed, version: item.version, item };
}

/** Moves the item's status with its version as the guard; 409 when it moved meanwhile. */
async function moveStatus(tx: Tx, item: ItemRow, set: { [K in keyof ItemRow]?: ItemRow[K] | SQL }): Promise<ItemRow> {
  const [row] = await tx.update(contentItems).set({ ...set, updatedAt: new Date() })
    .where(and(eq(contentItems.id, item.id), eq(contentItems.version, item.version)))
    .returning();
  const done = assertUpdated(row, null);
  await assertNotSending(tx, [item.id]);
  return done;
}

export function eventPayload(item: ItemRow, brand: BrandRow, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { itemId: item.id, brandId: item.brandId, projectId: brand.projectId, accountId: item.accountId, status: item.status, version: item.version, ...extra };
}

/** What stands between a publication and review (R7); empty when it is ready. */
async function readinessProblems(item: ItemRow): Promise<string[]> {
  const { db } = getDb();
  const problems: string[] = [];
  const [account] = await db.select().from(contentAccounts).where(eq(contentAccounts.id, item.accountId));
  if (!account || account.archivedAt) problems.push('its account is archived: pick an active one');
  if (!item.rubricId) {
    // A brand that keeps no rubrics is not made to have one (plan 2026-12-24-004, KD2).
    const [any] = await db.select({ id: contentRubrics.id }).from(contentRubrics)
      .where(and(eq(contentRubrics.brandId, item.brandId), isNull(contentRubrics.archivedAt))).limit(1);
    if (any) problems.push('it has no rubric');
  } else {
    const [r] = await db.select().from(contentRubrics).where(eq(contentRubrics.id, item.rubricId));
    if (!r || r.brandId !== item.brandId) problems.push('its rubric is not one of the brand\'s');
    else if (r.archivedAt) problems.push(`its rubric "${r.name}" is archived`);
  }
  if (!item.publishAt) problems.push('it has no publish time');
  const parts = (await partsOf([item.id])).get(item.id) ?? [];
  if (!parts.some((p) => p.body.trim())) problems.push('it has no text');
  if (item.blocker) problems.push(`it is blocked: ${item.blocker}`);
  if ((CONTENT_ITEM_TYPES_WITH_TARGET as readonly string[]).includes(item.type) && !item.targetUrl) {
    problems.push(`a ${item.type === 'comment' ? 'comment' : 'reply batch'} needs the link to the post it answers`);
  }
  return problems;
}

function notReady(problems: string[]) {
  return err.domain(`This publication is not ready for review: ${problems.join('; ')}.`, { problems });
}

export async function submitItem(actor: Actor, id: string, version: number): Promise<ContentItemView | ContentItemReceipt> {
  const { item, brand } = await assertItem(actor, id, 'member');
  assertItemWriter(actor);
  assertVersion(item, version, await cardView(actor, item));
  if (item.status !== 'draft') throw err.domain(`A publication goes to review from draft; this one is ${item.status}`);
  const problems = await readinessProblems(item);
  if (problems.length) throw notReady(problems);
  const { db } = getDb();
  const updated = await db.transaction(async (tx) => {
    // The first time in review is when a guest's view of the comments starts.
    const row = await moveStatus(tx, item, {
      status: 'in_review', returned: false, firstSubmittedAt: sql`coalesce(${contentItems.firstSubmittedAt}, now())`,
    });
    await publishEvent(tx, {
      type: 'content.submitted', aggregateType: 'content_item', aggregateId: id,
      payload: eventPayload(row, brand), actorId: actor.userId, actorType: actor.actorType,
    });
    await writeActivity(tx, {
      entityType: 'content_item', entityId: id, action: 'submitted',
      before: { status: item.status }, after: { status: row.status }, actorId: actor.userId, actorType: actor.actorType,
    });
    return row;
  });
  return actionResult(actor, updated);
}

/** The snapshot of an item as it stands, and its hash: SHA-256 of the canonical JSON (KD7). */
export function snapshotOf(
  item: ItemRow, account: Pick<AccountRow, 'id' | 'handle' | 'networkId'>, parts: Part[], assets: string[] = [],
): { snapshot: ContentSnapshot; hash: string } {
  const snapshot: ContentSnapshot = {
    accountId: account.id, accountHandle: account.handle, networkId: account.networkId,
    type: item.type, publishAt: iso(item.publishAt), targetUrl: item.targetUrl,
    parts: parts.map((p) => ({ body: p.body })), assets: [...assets],
  };
  return { snapshot, hash: sha256(canonicalJson(snapshot)) };
}

/** A client's decision through a link (review-links.ts): what stands in for an actor. */
export interface ClientDecision {
  linkId: string;
  /** Who made the link: they hear that something was returned. */
  linkBy: string | null;
  name: string | null;
  /** Holds the link for the transaction, or refuses. */
  guard: (tx: Tx) => Promise<void>;
  /** Refuses when this snapshot, going where the account publishes now, is not what their page showed. */
  check: (tx: Tx, hash: string) => Promise<void>;
}

/** Who did it, for an event or the trail: nobody in the workspace, when a client did. */
const by = (actor: Actor | null) => (actor ? { actorId: actor.userId, actorType: actor.actorType } : { actorId: null, actorType: 'system' as const });
const viaLink = (client: ClientDecision | undefined) => (client ? { clientLink: { id: client.linkId, name: client.name } } : {});

/** What approving an item now would freeze: a client's page shows exactly this. */
export async function snapshotNow(reader: Pick<Tx, 'select'>, item: ItemRow, account: Pick<AccountRow, 'id' | 'handle' | 'networkId'>) {
  const parts = await reader.select().from(contentItemParts).where(eq(contentItemParts.itemId, item.id)).orderBy(asc(contentItemParts.position));
  return snapshotOf(item, account, parts.map((p) => ({ body: p.body })), await pinnedMedia(reader, item.id));
}

/**
 * Approve one item the caller has already been cleared for: in review, at
 * the version the person saw, and still ready. The status move, the
 * snapshot, the event and the trail commit together. A client's approval
 * through a link has no actor, and holds to the snapshot their page showed.
 */
export async function approveLoaded(actor: Actor | null, item: ItemRow, brand: BrandRow, client?: ClientDecision): Promise<ItemRow> {
  const problems = await readinessProblems(item);
  // What is missing is the team's to read, a client is only told that something is.
  if (problems.length) throw client ? err.domain('This post is not ready to be approved yet') : notReady(problems);
  const { db } = getDb();
  return db.transaction(async (tx) => {
    await client?.guard(tx);
    // The account first, under a share lock, in the order updateAccount
    // takes them (account, then its items): an edit to its handle or network
    // either waits for this approval and then withdraws it, or commits first
    // and moves the item's version, which fails the guarded update below.
    // Parts and media are read after that update has locked the row: an
    // edit committed in between bumped the version and fails it too.
    const [account] = await tx.select().from(contentAccounts).where(eq(contentAccounts.id, item.accountId)).for('share');
    const row = await moveStatus(tx, item, { status: 'approved' });
    const parts = await tx.select().from(contentItemParts).where(eq(contentItemParts.itemId, item.id)).orderBy(asc(contentItemParts.position));
    const media = await pinnedMedia(tx, item.id);
    const { snapshot, hash } = snapshotOf(item, account!, parts.map((p) => ({ body: p.body })), media);
    await client?.check(tx, hash);
    await tx.insert(contentItemApprovals).values({
      id: ulid(), itemId: item.id, approverId: actor?.userId ?? null, reviewLinkId: client?.linkId ?? null, clientName: client?.name ?? null,
      snapshot, snapshotHash: hash, itemVersion: item.version,
    });
    await publishEvent(tx, {
      type: 'content.approved', aggregateType: 'content_item', aggregateId: item.id,
      // Its time had passed: whoever publishes it is told once (publishing.ts).
      payload: eventPayload(row, brand, { snapshotHash: hash, ...(row.publishAt && row.publishAt < new Date() ? { late: true } : {}), ...viaLink(client) }), ...by(actor),
    });
    await writeActivity(tx, {
      entityType: 'content_item', entityId: item.id, action: 'approved',
      before: { status: item.status }, after: { status: 'approved', snapshotHash: hash, version: item.version, ...viaLink(client) },
      ...by(actor),
    });
    return row;
  });
}

export async function approveItem(actor: Actor, id: string, version: number): Promise<ContentItemView | ContentItemReceipt> {
  const { item, brand } = await assertItem(actor, id, 'member');
  assertVersion(item, version, await cardView(actor, item));
  if (item.status !== 'in_review') throw err.domain(`Only a publication in review is approved; this one is ${item.status}`);
  return actionResult(actor, await approveLoaded(actor, item, brand));
}

export interface BulkApproveResult {
  approved: string[];
  /** Changed since the version the person saw: left as they are, to be looked at again. */
  changed: string[];
  refused: Array<{ id: string; reason: string }>;
}

/**
 * "1-3 yes" (KD6): each item is approved against the version the person saw.
 * One that moved meanwhile is listed as changed and never approved; one the
 * person may not approve, or that is not in review, is refused with why.
 * Each approval commits on its own, so one refusal leaves the rest standing.
 */
export async function approveBulk(actor: Actor, items: Array<{ id: string; version: number }>): Promise<BulkApproveResult> {
  const out: BulkApproveResult = { approved: [], changed: [], refused: [] };
  const seen = new Set<string>();
  for (const { id, version } of items) {
    if (seen.has(id)) continue;
    seen.add(id);
    try {
      const { item, brand } = await assertItem(actor, id, 'member');
      if (item.version !== version) { out.changed.push(id); continue; }
      if (item.status !== 'in_review') { out.refused.push({ id, reason: `It is ${item.status}, not in review` }); continue; }
      await approveLoaded(actor, item, brand);
      out.approved.push(id);
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code === 'version_conflict') out.changed.push(id);
      else if (code === 'not_found' || code === 'forbidden' || code === 'domain_rule') out.refused.push({ id, reason: (e as Error).message });
      else throw e;
    }
  }
  return out;
}

export async function returnItem(actor: Actor, id: string, input: z.infer<typeof contentItemReturnSchema>): Promise<ContentItemView | ContentItemReceipt> {
  const { item, brand } = await assertItem(actor, id, 'member');
  assertVersion(item, input.version, await cardView(actor, item));
  if (item.status !== 'in_review' && item.status !== 'approved') {
    throw err.domain(`Only a publication in review or approved is returned; this one is ${item.status}`);
  }
  const body = asDoc(input.comment);
  if (!docToText(body).trim()) throw err.validation('Say what to correct: the comment is empty', { field: 'comment' });
  return actionResult(actor, await returnLoaded(actor, item, brand, body));
}

/** Back to draft with a review comment that says what to correct, for a caller already cleared for it. */
export async function returnLoaded(actor: Actor | null, item: ItemRow, brand: BrandRow, body: Record<string, unknown>, client?: ClientDecision): Promise<ItemRow> {
  return getDb().db.transaction(async (tx) => {
    await client?.guard(tx);
    // In the order approveLoaded takes them: the account, then its item.
    const [account] = client ? await tx.select().from(contentAccounts).where(eq(contentAccounts.id, item.accountId)).for('share') : [];
    const row = await moveStatus(tx, item, { status: 'draft', returned: true });
    if (client) await client.check(tx, (await snapshotNow(tx, item, account!)).hash);
    const commentId = await insertComment(tx, actor, row, brand, body, 'review', [], client);
    await publishEvent(tx, {
      type: 'content.returned', aggregateType: 'content_item', aggregateId: item.id,
      payload: eventPayload(row, brand, { commentId, assigneeId: row.assigneeId, createdBy: row.createdBy, ...(client ? { linkBy: client.linkBy } : {}), ...viaLink(client) }),
      ...by(actor),
    });
    await writeActivity(tx, {
      entityType: 'content_item', entityId: item.id, action: 'returned',
      before: { status: item.status }, after: { status: 'draft', commentId, ...viaLink(client) }, ...by(actor),
    });
    return row;
  });
}

export async function pauseItem(actor: Actor, id: string, version: number): Promise<ContentItemView | ContentItemReceipt> {
  const { item } = await assertItem(actor, id, 'member');
  assertItemWriter(actor);
  assertVersion(item, version, await cardView(actor, item));
  if (!canMoveContentItem(item.status as ContentItemStatus, 'paused')) {
    throw err.domain(`A ${item.status} publication cannot be paused`);
  }
  const { db } = getDb();
  const updated = await db.transaction(async (tx) => {
    const row = await moveStatus(tx, item, { status: 'paused', pausedFrom: item.status });
    await writeActivity(tx, {
      entityType: 'content_item', entityId: id, action: 'paused',
      before: { status: item.status }, after: { status: 'paused' }, actorId: actor.userId, actorType: actor.actorType,
    });
    return row;
  });
  return actionResult(actor, updated);
}

export async function resumeItem(actor: Actor, id: string, version: number): Promise<ContentItemView | ContentItemReceipt> {
  const { item } = await assertItem(actor, id, 'member');
  assertItemWriter(actor);
  assertVersion(item, version, await cardView(actor, item));
  if (item.status !== 'paused') throw err.domain(`Only a paused publication resumes; this one is ${item.status}`);
  const to = (item.pausedFrom as ContentItemStatus | null) ?? 'draft';
  const { db } = getDb();
  const updated = await db.transaction(async (tx) => {
    const row = await moveStatus(tx, item, { status: to, pausedFrom: null });
    await writeActivity(tx, {
      entityType: 'content_item', entityId: id, action: 'resumed',
      before: { status: 'paused' }, after: { status: to }, actorId: actor.userId, actorType: actor.actorType,
    });
    return row;
  });
  return actionResult(actor, updated);
}

export const CHANGED_SINCE_APPROVAL = 'This publication changed since it was approved: the snapshot you published from is not the approved one. Do not publish it; read the publication again, and it goes out once a person approves it again.';

/**
 * The publisher agent's step (R9): it posted the approved snapshot and says
 * where. The hash proves which snapshot it posted; one that is not the live
 * snapshot's – the text was edited, or approved again since – is a 409.
 */
export async function markPublished(actor: Actor, id: string, input: z.infer<typeof contentItemPublishedSchema>): Promise<ContentItemView | ContentItemReceipt> {
  const { item, brand } = await assertItem(actor, id, 'member');
  assertItemWriter(actor);
  if (item.status === 'published') throw err.conflict('This publication is already marked published', { status: item.status, publishedUrl: item.publishedUrl });
  if (item.status !== 'approved') throw err.conflict(`${CHANGED_SINCE_APPROVAL} (It is ${item.status} now.)`, { status: item.status });
  const live = (await latestApprovals([id])).get(id);
  if (!live || live.snapshotHash !== input.snapshotHash) throw err.conflict(CHANGED_SINCE_APPROVAL, { status: item.status });
  const { db } = getDb();
  const updated = await db.transaction(async (tx) => {
    // The version guard: an edit between the read above and this write moved it.
    const [row] = await tx.update(contentItems)
      .set({ status: 'published', publishedUrl: input.url, publishedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(contentItems.id, id), eq(contentItems.version, item.version), eq(contentItems.status, 'approved')))
      .returning();
    if (!row) throw err.conflict(CHANGED_SINCE_APPROVAL, { status: item.status });
    // Posted by hand while ordi posts it too would be twice; anything else ordi began is over with this.
    await assertNotOnItsWay(tx, id);
    await tx.update(contentDeliveries).set({ status: 'published', sendingStep: null, nextAttemptAt: null, error: null }).where(eq(contentDeliveries.approvalId, live.id));
    // Its touch on a lead, if it has one, happened now (KD10).
    await completeTouchOnPublish(tx, actor, row);
    await publishEvent(tx, {
      type: 'content.published', aggregateType: 'content_item', aggregateId: id,
      payload: eventPayload(row, brand, { snapshotHash: input.snapshotHash, publishedUrl: input.url }),
      actorId: actor.userId, actorType: actor.actorType,
    });
    await writeActivity(tx, {
      entityType: 'content_item', entityId: id, action: 'published',
      before: { status: 'approved' }, after: { status: 'published', publishedUrl: input.url, snapshotHash: input.snapshotHash },
      actorId: actor.userId, actorType: actor.actorType,
    });
    return row;
  });
  return actionResult(actor, updated);
}

/** Project admin, or the creator while it is still an idea or a draft. */
export async function deleteItem(actor: Actor, id: string, version?: number): Promise<void> {
  const { item, role } = await assertItem(actor, id, 'viewer');
  assertItemWriter(actor);
  // The version the confirmation was opened on, when the caller sends one: a publication changed since answers 409.
  assertVersion(item, version, await cardView(actor, item));
  const own = item.createdBy === actor.userId && (item.status === 'idea' || item.status === 'draft') && role !== 'viewer';
  if (role !== 'admin' && !own) {
    throw err.forbidden('Deleting a publication needs project admin, or being its creator while it is an idea or a draft.');
  }
  const { db } = getDb();
  await db.transaction(async (tx) => {
    // Guarded by what was checked: the version read, still live, and – for a
    // creator who is not admin – still theirs and still an idea or a draft.
    const [row] = await tx.update(contentItems).set({ deletedAt: new Date() })
      .where(and(
        eq(contentItems.id, id), eq(contentItems.version, item.version), isNull(contentItems.deletedAt),
        role === 'admin' ? undefined : and(eq(contentItems.createdBy, actor.userId), inArray(contentItems.status, ['idea', 'draft'])),
      ))
      .returning({ id: contentItems.id });
    assertUpdated(row, null);
    await assertNotSending(tx, [id]);
    await cancelTouchOnDelete(tx, actor, id);
    await writeActivity(tx, {
      entityType: 'content_item', entityId: id, action: 'deleted',
      before: { status: item.status, topic: item.topic }, actorId: actor.userId, actorType: actor.actorType,
    });
    // The idea it was made from goes back to the bank (U5): taken by nothing.
    await tx.update(contentIdeas).set({ status: 'new', contentItemId: null, updatedAt: new Date() })
      .where(and(eq(contentIdeas.contentItemId, id), eq(contentIdeas.status, 'taken'), isNull(contentIdeas.deletedAt)));
  });
}

/** Cross-post (KD4): a draft copy for another account, linked to its siblings. */
export async function duplicateItem(actor: Actor, id: string, accountId: string): Promise<ContentItemView> {
  const { item } = await assertItem(actor, id, 'viewer');
  assertItemWriter(actor);
  const account = await loadAccount(accountId);
  const brand = await assertBrand(actor, account.brandId, 'member');
  const parts = (await partsOf([id])).get(id) ?? [];
  const sameBrand = account.brandId === item.brandId;
  // The media are the brand's library: kept only on the same brand.
  const media = sameBrand ? await pinnedMedia(getDb().db, id) : [];
  return insertItem(actor, brand, account, {
    status: 'draft', type: item.type as ContentItemType, publishAt: item.publishAt, timezone: item.timezone,
    topic: item.topic, mediaNote: item.mediaNote, blocker: item.blocker, sources: strings(item.sources),
    targetUrl: item.targetUrl,
    // The assignee and rubric are the brand's: kept only on the same brand.
    assigneeId: sameBrand ? item.assigneeId : null, rubricId: sameBrand ? item.rubricId : null,
    // The idea is the brand's too: a copy for another brand is not made from it.
    // On the same brand only while the idea is still there: an older row may
    // name one that is gone (the foreign key is NOT VALID), or deleted since.
    ideaId: sameBrand ? await liveIdea(item.brandId, item.ideaId) : null, externalKey: null, customFields: (item.customFields as Record<string, unknown>) ?? {},
    siblingOf: item.siblingOf ?? item.id, parts, media,
  }, { action: 'created', diff: { duplicatedFrom: item.id } });
}

// ── Versions, comments, trail ──

/** The text's history; a guest reviews the text as it is, not its drafts (KD3): an empty list. */
export async function listVersions(actor: Actor, id: string) {
  await assertItem(actor, id, 'viewer');
  if (isGuest(actor)) return [];
  const { db } = getDb();
  const rows = await db.select({ version: contentItemVersions, authorName: users.name })
    .from(contentItemVersions)
    .leftJoin(users, eq(users.id, contentItemVersions.authorId))
    .where(eq(contentItemVersions.itemId, id))
    .orderBy(desc(contentItemVersions.createdAt), desc(contentItemVersions.id));
  return rows.map(({ version: v, authorName }) => ({
    id: v.id, parts: v.parts as Part[], author: v.authorId ? { id: v.authorId, name: authorName ?? '' } : null, createdAt: v.createdAt.toISOString(),
  }));
}

/**
 * One comment, its mention event and its trail line, in the caller's
 * transaction. Mentions come from the explicit list and the rich-text body,
 * as on task comments; whether a mentioned person may see the publication is
 * decided when the notification is delivered.
 */
async function insertComment(
  tx: Tx, actor: Actor | null, item: ItemRow, brand: BrandRow, body: Record<string, unknown>, kind: 'comment' | 'review', extraMentions: string[], client?: ClientDecision,
): Promise<string> {
  const id = ulid();
  const mentions = [...new Set<string>([...extraMentions, ...extractMentions(body).users])].filter((u) => u !== actor?.userId);
  await tx.insert(contentItemComments).values({
    id, itemId: item.id, authorId: actor?.userId ?? null, via: actor?.clientLabel ?? null, reviewLinkId: client?.linkId ?? null, clientName: client?.name ?? null, body, kind,
  });
  if (mentions.length) {
    await publishEvent(tx, {
      type: 'content.mentioned', aggregateType: 'content_item', aggregateId: item.id,
      payload: eventPayload(item, brand, { commentId: id, mentions }), ...by(actor),
    });
  }
  await writeActivity(tx, {
    entityType: 'content_item', entityId: item.id, action: 'commented',
    after: { commentId: id, kind, ...viaLink(client) }, ...by(actor),
  });
  return id;
}

/**
 * The comments. A guest reads those made from the moment the publication
 * first went to review on: what the team said about it while drafting is
 * the team's (KD3).
 */
export async function listComments(actor: Actor, id: string) {
  await assertItem(actor, id, 'viewer');
  const { db } = getDb();
  // Compared in SQL, at the database's precision; never submitted (null): none.
  const sinceReview = sql`${contentItemComments.createdAt} >= (select ci.first_submitted_at from content_items ci where ci.id = ${id})`;
  return db.select().from(contentItemComments)
    .where(and(
      eq(contentItemComments.itemId, id), isNull(contentItemComments.deletedAt),
      isGuest(actor) ? sinceReview : undefined,
    ))
    .orderBy(asc(contentItemComments.createdAt), asc(contentItemComments.id));
}

/** A guest of the project comments too: that is how a client reviews. */
export async function addComment(actor: Actor, id: string, input: z.infer<typeof contentCommentInputSchema>): Promise<{ id: string }> {
  const { item, brand } = await assertItem(actor, id, 'member');
  const body = asDoc(input.body);
  if (!docToText(body).trim()) throw err.validation('The comment is empty', { field: 'body' });
  const { db } = getDb();
  const commentId = await db.transaction((tx) => insertComment(tx, actor, item, brand, body, 'comment', input.mentions));
  return { id: commentId };
}

/**
 * The publication's trail, under its own rule: it is kept out of the general
 * feeds (core/activity.ts). A guest gets an empty list, as on the brand's
 * trail: it is the team's working record.
 */
export async function itemActivity(actor: Actor, id: string) {
  await assertItem(actor, id, 'viewer');
  if (isGuest(actor)) return [];
  const { db } = getDb();
  return db.select().from(schema.activityLog)
    .where(and(eq(schema.activityLog.entityType, 'content_item'), eq(schema.activityLog.entityId, id)))
    .orderBy(desc(schema.activityLog.createdAt), desc(schema.activityLog.id)).limit(200);
}

/** Titles by id: the topic, or the text's first line. */
export async function itemLabels(itemIds: string[]): Promise<Map<string, string>> {
  const labels = await Promise.all(itemIds.map(async (id) => [id, (await itemLabel(id))?.title ?? ''] as const));
  return new Map(labels);
}

/** For the notifications consumer: the brand name and a title for a publication. */
export async function itemLabel(itemId: string): Promise<{ ref: string; title: string } | null> {
  const { db } = getDb();
  const [row] = await db.select({ topic: contentItems.topic, brand: contentBrands.name })
    .from(contentItems).innerJoin(contentBrands, eq(contentBrands.id, contentItems.brandId))
    .where(eq(contentItems.id, itemId));
  if (!row) return null;
  let title = row.topic;
  if (!title) {
    const [first] = await db.select({ body: contentItemParts.body }).from(contentItemParts)
      .where(eq(contentItemParts.itemId, itemId)).orderBy(asc(contentItemParts.position)).limit(1);
    title = (first?.body ?? '').split('\n')[0]!.slice(0, 80);
  }
  return { ref: row.brand, title };
}


// ── Media (U6) ──

/** The asset versions pinned on a publication, in order: what its snapshot holds. */
async function pinnedMedia(reader: Pick<Tx, 'select'>, itemId: string): Promise<string[]> {
  const rows = await reader.select({ id: contentItemAssets.assetVersionId }).from(contentItemAssets)
    .where(eq(contentItemAssets.itemId, itemId)).orderBy(asc(contentItemAssets.position), asc(contentItemAssets.assetVersionId));
  return rows.map((r) => r.id);
}

/** A media change's answer: the card, what to look at on what was attached, and whether an approval went. */
export type ContentMediaResult = ContentItemView & { mediaWarnings: ContentMediaWarning[]; approvalWithdrawn: boolean };

const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Every media change goes through here: the publication's version guards it,
 * and on an approved publication (or one paused from approved) the change
 * withdraws the approval in the same transaction that bumps the version –
 * the snapshot pins the media, so an approval never covers media nobody
 * approved (KD5, KD7). A published publication keeps its media.
 */
async function changeMedia(
  actor: Actor, id: string, version: number,
  plan: (item: ItemRow, current: string[]) => Promise<{ next: string[]; action: string; diff: Record<string, unknown>; warnings?: ContentMediaWarning[] }>,
): Promise<ContentMediaResult> {
  const { item: before } = await assertItem(actor, id, 'member');
  assertItemWriter(actor);
  assertVersion(before, version, await cardView(actor, before));
  if (before.status === 'published') throw err.domain('This publication is already published; its media can no longer change');
  const { db } = getDb();
  const current = await pinnedMedia(db, id);
  const { next, action, diff, warnings = [] } = await plan(before, current);
  if (sameList(current, next)) return { ...(await cardView(actor, before)), mediaWarnings: warnings, approvalWithdrawn: false };

  const patch: Partial<ItemRow> = {};
  let fellBack = false;
  if (before.status === 'approved') { patch.status = 'draft'; fellBack = true; }
  if (before.status === 'paused' && before.pausedFrom === 'approved') { patch.pausedFrom = 'draft'; fellBack = true; }
  let updated: ItemRow;
  try {
    updated = await db.transaction(async (tx) => {
      // The row is written so the version moves: an approval made against
      // the old one, or a mark-published on its snapshot, is refused.
      const [row] = await tx.update(contentItems).set({ ...patch, updatedAt: new Date() })
        .where(and(eq(contentItems.id, id), eq(contentItems.version, before.version)))
        .returning();
      const done = assertUpdated(row, null);
      await assertNotSending(tx, [id]);
      await tx.delete(contentItemAssets).where(eq(contentItemAssets.itemId, id));
      if (next.length) await tx.insert(contentItemAssets).values(next.map((assetVersionId, position) => ({ itemId: id, assetVersionId, position })));
      await writeActivity(tx, {
        entityType: 'content_item', entityId: id, action,
        before: { assets: current }, after: { assets: next }, diff,
        actorId: actor.userId, actorType: actor.actorType,
      });
      if (fellBack) {
        await writeActivity(tx, {
          entityType: 'content_item', entityId: id, action: 'approval_withdrawn',
          diff: { reason: 'changed_after_approval', fields: ['assets'] },
          actorId: actor.userId, actorType: actor.actorType,
        });
      }
      return done;
    });
  } catch (e) {
    if ((e as { code?: string }).code === 'version_conflict') throw err.conflict('The record was modified by someone else', await cardView(actor, before));
    throw e;
  }
  return { ...(await cardView(actor, updated)), mediaWarnings: warnings, approvalWithdrawn: fellBack };
}

/** What to look at on a version being attached: it is attached anyway (R19). */
function mediaWarnings(asset: { id: string; title: string; status: string }, v: { id: string; versionNo: number; rejectedReason: string | null }): ContentMediaWarning[] {
  const out: ContentMediaWarning[] = [];
  const base = { assetId: asset.id, assetVersionId: v.id };
  if (asset.status === 'draft') out.push({ ...base, code: 'asset_draft', message: `"${asset.title}" is still a draft in the media library: make sure it is ready before this goes to review.` });
  if (asset.status === 'archived') out.push({ ...base, code: 'asset_archived', message: `"${asset.title}" is archived in the media library.` });
  if (v.rejectedReason) out.push({ ...base, code: 'version_rejected', message: `Version ${v.versionNo} of "${asset.title}" was rejected: ${v.rejectedReason}` });
  return out;
}

/**
 * Attach an asset of the publication's brand: its newest version, or the
 * version named. With `replaces` it takes that pinned version's place (a
 * swap); with `position` it goes there; otherwise to the end. A version
 * already pinned moves instead of doubling.
 */
export async function attachAsset(actor: Actor, id: string, input: z.infer<typeof contentItemAssetAttachSchema>): Promise<ContentMediaResult> {
  return changeMedia(actor, id, input.version, async (item, current) => {
    const { db } = getDb();
    const notHere = () => err.notFound('Asset not found in this brand\'s media library');
    let asset: typeof contentAssets.$inferSelect | undefined;
    let v: typeof contentAssetVersions.$inferSelect | undefined;
    if (input.assetVersionId) {
      const [row] = await db.select({ v: contentAssetVersions, asset: contentAssets }).from(contentAssetVersions)
        .innerJoin(contentAssets, eq(contentAssets.id, contentAssetVersions.assetId))
        .where(eq(contentAssetVersions.id, input.assetVersionId));
      asset = row?.asset;
      v = row?.v;
    } else {
      [asset] = await db.select().from(contentAssets).where(eq(contentAssets.id, input.assetId!));
      if (asset) {
        [v] = await db.select().from(contentAssetVersions).where(eq(contentAssetVersions.assetId, asset.id))
          .orderBy(desc(contentAssetVersions.versionNo)).limit(1);
        if (!v && asset.brandId === item.brandId && !asset.deletedAt) throw err.domain(`"${asset.title}" has no file yet: upload one first`);
      }
    }
    // Another brand's asset is not there for this publication, whatever the caller can see.
    if (!asset || !v || asset.deletedAt || asset.brandId !== item.brandId) throw notHere();
    let next = current.filter((x) => x !== v.id);
    let at = input.position ?? next.length;
    if (input.replaces) {
      const i = current.indexOf(input.replaces);
      if (i < 0) throw err.notFound('The media to replace is not on this publication');
      if (input.replaces !== v.id) next = next.filter((x) => x !== input.replaces);
      at = input.position ?? i;
    }
    next.splice(Math.min(at, next.length), 0, v.id);
    return {
      next,
      action: input.replaces ? 'media_swapped' : 'media_attached',
      diff: { assetId: asset.id, assetVersionId: v.id, versionNo: v.versionNo, ...(input.replaces ? { replaces: input.replaces } : {}) },
      warnings: mediaWarnings(asset, v),
    };
  });
}

export async function detachAsset(actor: Actor, id: string, assetVersionId: string, version: number): Promise<ContentMediaResult> {
  return changeMedia(actor, id, version, async (_item, current) => {
    if (!current.includes(assetVersionId)) throw err.notFound('That media is not on this publication');
    return { next: current.filter((x) => x !== assetVersionId), action: 'media_detached', diff: { assetVersionId } };
  });
}

/** The same media in a new order: every pinned version, each once. */
export async function reorderAssets(actor: Actor, id: string, input: z.infer<typeof contentItemAssetOrderSchema>): Promise<ContentMediaResult> {
  return changeMedia(actor, id, input.version, async (_item, current) => {
    const next = input.assetVersionIds;
    if (next.length !== current.length || new Set(next).size !== next.length || next.some((x) => !current.includes(x))) {
      throw err.domain('Send every media of the publication, each once, in the new order; attach or detach to change which');
    }
    return { next, action: 'media_reordered', diff: {} };
  });
}
