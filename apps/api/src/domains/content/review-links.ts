/**
 * Client approval by link, without an account (plan 2026-12-24-004, U6,
 * R17-R19, KD8).
 *
 * A member of the brand's project makes a link for a batch of its
 * publications in review and sends it to the client. Whoever holds the link
 * sees those that are still in review, each as it will go out, and approves
 * or returns them. The link proves a link, not a person: a decision is kept
 * as "via client link", with the name the visitor typed if any, and never as
 * a member's.
 *
 * - The page holds nothing internal: no topic, rubric, comments, warnings or
 *   people.
 * - A decision names the version and the hash of what the page showed: the
 *   snapshot that would be frozen, and the channel ordi would publish it to.
 *   It is refused when either moved, so nobody decides on what they did not
 *   see.
 * - The token is looked up by its hash. It is kept encrypted too, so the
 *   team can copy the link again; an expired, revoked or unknown one answers
 *   the same 404.
 */
import { getDb, schema, eq, and, asc, desc, gt, inArray, isNotNull, isNull, lt, lte, or, sql } from '@ordi/db';
import { ulid } from 'ulid';
import type { z } from 'zod';
import type { contentClientDecisionSchema, contentReviewLinkInputSchema } from '@ordi/shared';
import type { Actor } from '../../context';
import { env } from '../../env';
import { writeActivity } from '../../core/activity';
import { moduleEnabled } from '../../core/modules';
import { decrypt, encrypt, generateToken, sha256 } from '../../lib/crypto';
import { err } from '../../lib/errors';
import { fileSrc } from '../../lib/file-tokens';
import { assertBrand, assertBrandWriter, assertItem, assertItemWriter, visibleBrands, type BrandRow, type ItemRow } from './access';
import { onceApproved } from './delivery-state';
import { approveLoaded, itemLabels, returnLoaded, snapshotNow, type ClientDecision } from './items';

const { contentAccounts, contentAssetVersions, contentChannels, contentBrands, contentItems, contentNetworks, contentReviewLinkItems, contentReviewLinks, attachments, projects, users, workspaceSettings } = schema;

type LinkRow = typeof contentReviewLinks.$inferSelect;
type Tx = Parameters<Parameters<ReturnType<typeof getDb>['db']['transaction']>[0]>[0];

const DAY = 86_400_000;
/** How long a dead link stays on the team's list. */
const KEEP_DAYS = 30;
const DEAD_SHOWN = 50;

export type ReviewLinkState = 'open' | 'expired' | 'revoked';

export interface ReviewLinkView {
  id: string;
  brand: { id: string; name: string; color: string };
  /** What the team called it: whom it is for. Never shown on the page. */
  label: string;
  /** The page's address. Null once it is dead, and to a read-only token: whoever has it approves. */
  url: string | null;
  state: ReviewLinkState;
  expiresAt: string;
  createdAt: string;
  createdBy: { id: string; name: string } | null;
  lastOpenedAt: string | null;
  items: Array<{ id: string; title: string; status: string }>;
}

const stateOf = (l: LinkRow, now = new Date()): ReviewLinkState => (l.revokedAt ? 'revoked' : l.expiresAt <= now ? 'expired' : 'open');

async function linkViews(actor: Actor, rows: LinkRow[]): Promise<ReviewLinkView[]> {
  if (!rows.length) return [];
  const { db } = getDb();
  const [brands, items, people] = await Promise.all([
    db.select({ id: contentBrands.id, name: contentBrands.name, color: contentBrands.color }).from(contentBrands).where(inArray(contentBrands.id, rows.map((r) => r.brandId))),
    db.select({ linkId: contentReviewLinkItems.linkId, item: contentItems }).from(contentReviewLinkItems)
      .innerJoin(contentItems, and(eq(contentItems.id, contentReviewLinkItems.itemId), isNull(contentItems.deletedAt)))
      .where(inArray(contentReviewLinkItems.linkId, rows.map((r) => r.id))).orderBy(asc(contentReviewLinkItems.position)),
    db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, rows.map((r) => r.createdBy).filter((x): x is string => !!x).concat(''))),
  ]);
  const titles = await itemLabels([...new Set(items.map((i) => i.item.id))]);
  return rows.map((l) => {
    const state = stateOf(l);
    return {
      id: l.id, brand: brands.find((b) => b.id === l.brandId)!, label: l.label, state,
      url: state === 'open' && !actor.readOnly ? `${env.appUrl}/r/${decrypt(l.token)}` : null,
      expiresAt: l.expiresAt.toISOString(), createdAt: l.createdAt.toISOString(),
      createdBy: people.find((p) => p.id === l.createdBy) ?? null, lastOpenedAt: l.lastOpenedAt?.toISOString() ?? null,
      items: items.filter((i) => i.linkId === l.id).map(({ item }) => ({ id: item.id, title: titles.get(item.id) ?? '', status: item.status })),
    };
  });
}

/** One link for publications of one brand, so a client never sees another's. */
export async function createReviewLink(actor: Actor, input: z.infer<typeof contentReviewLinkInputSchema>): Promise<ReviewLinkView> {
  assertItemWriter(actor);
  const ids = [...new Set(input.itemIds)];
  const loaded = [];
  for (const id of ids) loaded.push(await assertItem(actor, id, 'member'));
  const brand = loaded[0]!.brand;
  if (loaded.some((l) => l.brand.id !== brand.id)) throw err.domain('A link holds the publications of one brand: make one for each');
  const not = loaded.filter((l) => l.item.status !== 'in_review');
  if (not.length) {
    throw err.domain(`Only publications in review go into a link; ${not.length === 1 ? 'one is' : `${not.length} are`} not`, { items: not.map((l) => ({ id: l.item.id, status: l.item.status })) });
  }
  const token = generateToken(32);
  const [row] = await getDb().db.transaction(async (tx) => {
    const made = await tx.insert(contentReviewLinks).values({
      id: ulid(), brandId: brand.id, tokenHash: sha256(token), token: encrypt(token), label: input.label ?? '',
      expiresAt: new Date(Date.now() + input.expiresInDays * DAY), createdBy: actor.userId,
    }).returning();
    await tx.insert(contentReviewLinkItems).values(ids.map((itemId, position) => ({ linkId: made[0]!.id, itemId, position })));
    await writeActivity(tx, {
      entityType: 'content_brand', entityId: brand.id, action: 'review_link_created',
      after: { linkId: made[0]!.id, label: input.label ?? '', items: ids.length, expiresAt: made[0]!.expiresAt.toISOString() }, actorId: actor.userId, actorType: actor.actorType,
    });
    return made;
  });
  return (await linkViews(actor, [row!]))[0]!;
}

/** The links of the brands this person may write for: every live one, then the newest dead of the last month. */
export async function listReviewLinks(actor: Actor, opts: { brandId?: string } = {}): Promise<ReviewLinkView[]> {
  assertItemWriter(actor);
  const brandIds = opts.brandId ? [(await assertBrand(actor, opts.brandId, 'member')).id] : await memberBrands(actor);
  if (!brandIds.length) return [];
  const { db } = getDb();
  const now = new Date();
  const mine = inArray(contentReviewLinks.brandId, brandIds);
  const newest = [desc(contentReviewLinks.createdAt), desc(contentReviewLinks.id)];
  // A live link lets somebody approve, so none is ever cut off the list it is revoked from.
  const live = await db.select().from(contentReviewLinks)
    .where(and(mine, isNull(contentReviewLinks.revokedAt), gt(contentReviewLinks.expiresAt, now))).orderBy(...newest);
  const dead = await db.select().from(contentReviewLinks)
    .where(and(mine, or(isNotNull(contentReviewLinks.revokedAt), lte(contentReviewLinks.expiresAt, now)), gt(contentReviewLinks.expiresAt, new Date(now.getTime() - KEEP_DAYS * DAY))))
    .orderBy(...newest).limit(DEAD_SHOWN);
  return linkViews(actor, [...live, ...dead]);
}

/** Brands where the link itself may be read: it approves, so a viewer of the project does not get it. */
async function memberBrands(actor: Actor): Promise<string[]> {
  const out: string[] = [];
  for (const b of await visibleBrands(actor)) {
    if (await assertBrand(actor, b.id, 'member').then(() => true, () => false)) out.push(b.id);
  }
  return out;
}

export async function revokeReviewLink(actor: Actor, id: string): Promise<ReviewLinkView> {
  assertBrandWriter(actor);
  const { db } = getDb();
  const [link] = await db.select().from(contentReviewLinks).where(eq(contentReviewLinks.id, id));
  if (!link) throw err.notFound('Link not found');
  await assertBrand(actor, link.brandId, 'member').catch((e) => { throw (e as { code?: string }).code === 'not_found' ? err.notFound('Link not found') : e; });
  await db.transaction(async (tx) => {
    const [gone] = await tx.update(contentReviewLinks).set({ revokedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(contentReviewLinks.id, id), isNull(contentReviewLinks.revokedAt))).returning({ id: contentReviewLinks.id });
    if (!gone) return;
    await writeActivity(tx, {
      entityType: 'content_brand', entityId: link.brandId, action: 'review_link_revoked',
      after: { linkId: id, label: link.label }, actorId: actor.userId, actorType: actor.actorType,
    });
  });
  const [now] = await db.select().from(contentReviewLinks).where(eq(contentReviewLinks.id, id));
  return (await linkViews(actor, [now!]))[0]!;
}

/** A link that opens now and has posts waiting. */
export interface LiveReviewLink { brand: string; waiting: number; token: string }

/**
 * For the client's page (domains/public/client-page): the live links of these
 * projects' brands, those that add nothing to a fuller one left out, and by
 * brand how many posts in review no live link holds. The page makes no link of
 * its own: what a link holds and how long it works stays the team's choice.
 */
export async function liveReviewLinks(projectIds: string[]): Promise<{ links: LiveReviewLink[]; without: { brand: string; projectId: string; posts: number }[] }> {
  if (!projectIds.length || !(await moduleEnabled('content'))) return { links: [], without: [] };
  const { db } = getDb();
  const posts = await db.select({ id: contentItems.id, brandId: contentBrands.id, brand: contentBrands.name, projectId: contentBrands.projectId }).from(contentItems)
    .innerJoin(contentBrands, and(eq(contentBrands.id, contentItems.brandId), isNull(contentBrands.deletedAt), inArray(contentBrands.projectId, projectIds)))
    .where(and(eq(contentItems.status, 'in_review'), isNull(contentItems.deletedAt))).orderBy(asc(contentBrands.name), asc(contentItems.id));
  if (!posts.length) return { links: [], without: [] };
  const held = await db.select({ id: contentReviewLinks.id, brandId: contentReviewLinks.brandId, token: contentReviewLinks.token, itemId: contentReviewLinkItems.itemId })
    .from(contentReviewLinks).innerJoin(contentReviewLinkItems, eq(contentReviewLinkItems.linkId, contentReviewLinks.id))
    .where(and(inArray(contentReviewLinkItems.itemId, posts.map((p) => p.id)), isNull(contentReviewLinks.revokedAt), gt(contentReviewLinks.expiresAt, new Date())))
    .orderBy(desc(contentReviewLinks.id));

  const links: LiveReviewLink[] = [];
  const without: { brand: string; projectId: string; posts: number }[] = [];
  for (const brandId of new Set(posts.map((p) => p.brandId))) {
    const ofBrand = posts.filter((p) => p.brandId === brandId);
    const { brand, projectId } = ofBrand[0]!;
    const byLink = new Map<string, { token: string; items: string[] }>();
    for (const h of held.filter((x) => x.brandId === brandId)) {
      const link = byLink.get(h.id) ?? { token: h.token, items: [] };
      link.items.push(h.itemId);
      byLink.set(h.id, link);
    }
    const covered = new Set<string>();
    for (const l of [...byLink.values()].sort((a, b) => b.items.length - a.items.length)) {
      if (l.items.every((i) => covered.has(i))) continue;
      l.items.forEach((i) => covered.add(i));
      links.push({ brand, waiting: l.items.length, token: decrypt(l.token) });
    }
    const left = ofBrand.filter((p) => !covered.has(p.id)).length;
    if (left) without.push({ brand, projectId, posts: left });
  }
  return { links, without };
}

// ── The page: whoever holds the token ──

export interface ClientReviewItem {
  id: string;
  version: number;
  /** Stands for all that is shown here: sent back with the decision. */
  shown: string;
  /** The channel ordi publishes it to by itself once it is approved: at its time, or at once when that has just passed. Null when a person does. */
  channel: { title: string; username: string | null; atOnce: boolean } | null;
  account: { handle: string; network: { kind: string; name: string; charLimit: number | null } };
  type: string;
  publishAt: string | null;
  timezone: string;
  targetUrl: string | null;
  parts: Array<{ body: string }>;
  media: Array<{ id: string; file: { filename: string; mime: string; size: number; src: string } }>;
}

export interface ClientReview {
  brand: { name: string; color: string };
  workspace: { name: string; logo: string | null };
  expiresAt: string;
  /** Publications the link was made for that are not in review now: decided, or taken back by the team. */
  settled: number;
  items: ClientReviewItem[];
}

async function openLink(token: string): Promise<{ link: LinkRow; brand: BrandRow }> {
  if (!/^[\w-]{20,100}$/.test(token) || !(await moduleEnabled('content'))) throw err.notFound();
  const [row] = await getDb().db.select({ link: contentReviewLinks, brand: contentBrands }).from(contentReviewLinks)
    .innerJoin(contentBrands, and(eq(contentBrands.id, contentReviewLinks.brandId), isNull(contentBrands.deletedAt)))
    .innerJoin(projects, and(eq(projects.id, contentBrands.projectId), isNull(projects.deletedAt)))
    .where(eq(contentReviewLinks.tokenHash, sha256(token)));
  if (!row || stateOf(row.link) !== 'open') throw err.notFound();
  return row;
}

type Reader = Pick<Tx, 'select'>;

/** The channel an account is connected to, if ordi publishes to it by itself. */
async function channelNow(reader: Reader, accountId: string) {
  const [c] = await reader.select().from(contentChannels).where(and(eq(contentChannels.accountId, accountId), isNotNull(contentChannels.token)));
  return c ?? null;
}

const shownHash = (snapshotHash: string, channel: { chatId: string } | null) => sha256(`${snapshotHash}:${channel?.chatId ?? ''}`);

export async function clientReview(token: string): Promise<ClientReview> {
  const { link, brand } = await openLink(token);
  const { db } = getDb();
  const [ws] = await db.select({ name: workspaceSettings.name, logo: workspaceSettings.logo }).from(workspaceSettings).where(eq(workspaceSettings.id, 'workspace'));
  // When the client looked, for the team; not on every refetch of an open page.
  await db.update(contentReviewLinks).set({ lastOpenedAt: new Date() })
    .where(and(eq(contentReviewLinks.id, link.id), or(isNull(contentReviewLinks.lastOpenedAt), lt(contentReviewLinks.lastOpenedAt, new Date(Date.now() - 60_000)))));
  // One moment of the database: a post taken back and rewritten in between never shows its new draft as if it were in review.
  return db.transaction(async (tx) => {
    const rows = await tx.select({ item: contentItems, account: contentAccounts, network: contentNetworks }).from(contentReviewLinkItems)
      .innerJoin(contentItems, eq(contentItems.id, contentReviewLinkItems.itemId))
      .innerJoin(contentAccounts, eq(contentAccounts.id, contentItems.accountId))
      .innerJoin(contentNetworks, eq(contentNetworks.id, contentAccounts.networkId))
      .where(and(eq(contentReviewLinkItems.linkId, link.id), isNull(contentItems.deletedAt), eq(contentItems.brandId, link.brandId)))
      .orderBy(asc(contentItems.publishAt), asc(contentReviewLinkItems.position));
    const open = rows.filter((r) => r.item.status === 'in_review');
    const items: ClientReviewItem[] = [];
    for (const { item, account, network } of open) {
      const { snapshot, hash } = await snapshotNow(tx, item, account);
      const channel = await channelNow(tx, account.id);
      const then = onceApproved({ item, channel, archived: !!account.archivedAt });
      items.push({
        id: item.id, version: item.version, shown: shownHash(hash, channel), channel: channel && (then === null || then === 'at_once') ? { title: channel.title, username: channel.username, atOnce: then === 'at_once' } : null,
        account: { handle: account.handle, network: { kind: network.kind, name: network.name, charLimit: network.charLimit } },
        type: item.type, publishAt: snapshot.publishAt, timezone: item.timezone, targetUrl: snapshot.targetUrl,
        parts: snapshot.parts, media: await mediaOf(tx, snapshot.assets),
      });
    }
    return { brand: { name: brand.name, color: brand.color }, workspace: { name: ws?.name ?? 'ordi', logo: ws?.logo ?? null }, expiresAt: link.expiresAt.toISOString(), settled: rows.length - open.length, items };
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
}

async function mediaOf(reader: Reader, versionIds: string[]): Promise<ClientReviewItem['media']> {
  if (!versionIds.length) return [];
  const rows = await reader.select({ versionId: contentAssetVersions.id, id: attachments.id, filename: attachments.filename, mime: attachments.mime, size: attachments.size })
    .from(contentAssetVersions).innerJoin(attachments, eq(attachments.id, contentAssetVersions.attachmentId)).where(inArray(contentAssetVersions.id, versionIds));
  return versionIds.flatMap((v) => rows.filter((r) => r.versionId === v).map((r) => ({ id: v, file: { filename: r.filename, mime: r.mime, size: r.size, src: fileSrc(r.id) } })));
}

/** A visitor's words as text and nothing else: no image or mention that the team's browsers would act on. */
function literalDoc(text: string): Record<string, unknown> {
  return {
    type: 'doc',
    content: text.replace(/\r\n?/g, '\n').split(/\n{2,}/).map((block) => ({
      type: 'paragraph',
      content: block.split('\n').flatMap((line, i) => [...(i ? [{ type: 'hardBreak' }] : []), ...(line ? [{ type: 'text', text: line }] : [])]),
    })),
  };
}

const CHANGED = 'This post changed while the page was open';

/** One decision from the page. A post that moved meanwhile answers 409, and the page shows it as it is now. */
export async function decideByLink(token: string, itemId: string, input: z.infer<typeof contentClientDecisionSchema>): Promise<{ status: string }> {
  const { link, brand } = await openLink(token);
  const { db } = getDb();
  const [row] = await db.select({ item: contentItems }).from(contentReviewLinkItems)
    .innerJoin(contentItems, eq(contentItems.id, contentReviewLinkItems.itemId))
    .where(and(eq(contentReviewLinkItems.linkId, link.id), eq(contentItems.id, itemId), eq(contentItems.brandId, link.brandId), isNull(contentItems.deletedAt)));
  if (!row) throw err.notFound();
  const item: ItemRow = row.item;
  if (item.status !== 'in_review' || item.version !== input.version) throw err.conflict(CHANGED);
  const client: ClientDecision = {
    linkId: link.id, linkBy: link.createdBy, name: input.name?.trim() || null,
    // Held for the decision, so a revoke either waits for it or comes first and refuses it.
    guard: async (tx: Tx) => {
      const [live] = await tx.select({ id: contentReviewLinks.id }).from(contentReviewLinks)
        .where(and(eq(contentReviewLinks.id, link.id), isNull(contentReviewLinks.revokedAt), sql`${contentReviewLinks.expiresAt} > now()`)).for('share');
      if (!live) throw err.notFound();
    },
    // The account is locked by now, and with it its channel (connectChannel).
    check: async (tx: Tx, hash: string) => {
      if (shownHash(hash, await channelNow(tx, item.accountId)) !== input.shown) throw err.conflict(CHANGED);
    },
  };
  const done = input.decision === 'approve'
    ? await approveLoaded(null, item, brand, client)
    : await returnLoaded(null, item, brand, literalDoc(input.comment!), client);
  return { status: done.status };
}
