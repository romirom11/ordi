/**
 * The media library, unit U6 (plan 2026-11-30-001, R18): a brand's covers,
 * banners, cards, screenshots and video, each with its versions.
 *
 * - The library answers to its brand's project (assertAsset). A guest of the
 *   project sees none of it, only the files a publication they can see
 *   carries (access.ts canReadAssetVersionFile).
 * - A file is uploaded the one way every file is (POST /attachments, loose),
 *   and a version claims it: the attachment then hangs off the version
 *   (CONTENT_ASSET_FILE_ENTITY) and opens by the asset's rule. Only the
 *   caller's own loose upload that no record names can be claimed
 *   (insertVersion).
 * - A version is never changed or removed, only rejected with a reason, so a
 *   publication that pinned it keeps the file a person approved.
 * - Writing is for the project's members and agents, never a guest.
 */
import { getDb, schema, eq, and, asc, desc, inArray, isNull, sql, count, type SQL } from '@ordi/db';
import { ulid } from 'ulid';
import type { z } from 'zod';
import {
  CONTENT_ASSET_FILE_ENTITY,
  type contentAssetInputSchema, type contentAssetPatchSchema, type contentAssetListQuerySchema,
  type contentAssetVersionInputSchema, type contentAssetRejectSchema,
  type ContentAssetStatus, type ContentAssetType,
} from '@ordi/shared';
import type { Actor } from '../../context';
import { effectiveProjectRole } from '../../core/access';
import { writeActivity } from '../../core/activity';
import { assertAttachable, fileIsNamedByRecord } from '../../core/file-access';
import { assertVersion, assertUpdated } from '../../core/locking';
import { fileSrc } from '../../lib/file-tokens';
import { err } from '../../lib/errors';
import {
  assertAsset, assertBrand, assertItemWriter, assertLibraryReader, isGuest, visibleBrands,
  type AssetRow, type BrandRow,
} from './access';

const {
  contentAssets, contentAssetVersions, contentItemAssets, contentItems, contentNetworks, contentBrands, attachments, users, projects,
} = schema;

type Tx = Parameters<Parameters<ReturnType<typeof getDb>['db']['transaction']>[0]>[0];
type VersionRow = typeof contentAssetVersions.$inferSelect;
type SizePreset = { label: string; width: number; height: number };

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

export interface ContentAssetFile {
  id: string;
  filename: string;
  mime: string;
  size: number;
  /** The signed path (lib/file-tokens): the API signs it afresh for each reader who may open it. */
  src: string;
}

export interface ContentAssetVersionView {
  id: string;
  versionNo: number;
  comment: string | null;
  rejectedReason: string | null;
  rejectedAt: string | null;
  rejectedBy: { id: string; name: string } | null;
  createdBy: { id: string; name: string } | null;
  createdAt: string;
  file: ContentAssetFile;
}

export interface ContentAssetView {
  id: string;
  brand: { id: string; name: string; color: string; projectId: string };
  title: string;
  type: ContentAssetType;
  networks: Array<{ id: string; name: string; kind: string; sizePresets: SizePreset[] }>;
  sizePreset: string | null;
  width: number | null;
  height: number | null;
  tags: string[];
  status: ContentAssetStatus;
  usedAt: string | null;
  description: string;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
  /** The newest version: what an attach without a version pins. */
  latest: ContentAssetVersionView | null;
  versionCount: number;
  /** The asset's own read only: every version, newest first. */
  versions?: ContentAssetVersionView[];
  /** The asset's own read only: the publications that pin one of its versions. */
  usedIn?: Array<{ itemId: string; topic: string; status: string; publishAt: string | null; assetVersionId: string; versionNo: number }>;
  access: { edit: boolean; delete: boolean };
}

/** A pinned asset version as a publication's card shows it. */
export interface ContentItemAssetView {
  assetVersionId: string;
  position: number;
  assetId: string;
  title: string;
  type: string;
  versionNo: number;
  file: ContentAssetFile;
  /** Left out for a guest of the project: the library's own working state. */
  assetStatus?: ContentAssetStatus;
  latestVersionNo?: number;
  /** The newest version's id: what "Use vN" pins, the version the reader saw and not one uploaded after. */
  latestVersionId?: string;
  rejectedReason?: string | null;
  /** The asset was deleted from the library; the pinned file stays. */
  assetDeleted?: boolean;
}

// ── Reading ──

function fileOf(a: { id: string; filename: string; mime: string; size: number }): ContentAssetFile {
  return { id: a.id, filename: a.filename, mime: a.mime, size: a.size, src: fileSrc(a.id) };
}

async function names(ids: Array<string | null | undefined>): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.filter((x): x is string => !!x))];
  if (!wanted.length) return new Map();
  const { db } = getDb();
  return new Map((await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, wanted))).map((u) => [u.id, u.name]));
}

function versionView(v: VersionRow, file: ContentAssetFile, people: Map<string, string>): ContentAssetVersionView {
  return {
    id: v.id, versionNo: v.versionNo, comment: v.comment, rejectedReason: v.rejectedReason,
    rejectedAt: v.rejectedAt ? v.rejectedAt.toISOString() : null,
    rejectedBy: v.rejectedBy ? { id: v.rejectedBy, name: people.get(v.rejectedBy) ?? '' } : null,
    createdBy: v.createdBy ? { id: v.createdBy, name: people.get(v.createdBy) ?? '' } : null,
    createdAt: v.createdAt.toISOString(),
    file,
  };
}

/** Versions of these assets with their files, newest first per asset. */
async function versionsOf(assetIds: string[], latestOnly: boolean): Promise<Map<string, Array<{ v: VersionRow; file: ContentAssetFile }>>> {
  const out = new Map<string, Array<{ v: VersionRow; file: ContentAssetFile }>>();
  if (!assetIds.length) return out;
  const { db } = getDb();
  const cols = { v: contentAssetVersions, a: { id: attachments.id, filename: attachments.filename, mime: attachments.mime, size: attachments.size } };
  const rows = latestOnly
    ? await db.selectDistinctOn([contentAssetVersions.assetId], cols).from(contentAssetVersions)
      .innerJoin(attachments, eq(attachments.id, contentAssetVersions.attachmentId))
      .where(inArray(contentAssetVersions.assetId, assetIds))
      .orderBy(contentAssetVersions.assetId, desc(contentAssetVersions.versionNo))
    : await db.select(cols).from(contentAssetVersions)
      .innerJoin(attachments, eq(attachments.id, contentAssetVersions.attachmentId))
      .where(inArray(contentAssetVersions.assetId, assetIds))
      .orderBy(asc(contentAssetVersions.assetId), desc(contentAssetVersions.versionNo));
  for (const r of rows) {
    const list = out.get(r.v.assetId) ?? [];
    list.push({ v: r.v, file: fileOf(r.a) });
    out.set(r.v.assetId, list);
  }
  return out;
}

async function networksById(ids: string[]): Promise<Map<string, { id: string; name: string; kind: string; sizePresets: SizePreset[] }>> {
  if (!ids.length) return new Map();
  const { db } = getDb();
  const rows = await db.select().from(contentNetworks).where(inArray(contentNetworks.id, ids));
  return new Map(rows.map((n) => [n.id, { id: n.id, name: n.name, kind: n.kind, sizePresets: (n.sizePresets as SizePreset[]) ?? [] }]));
}

async function assetViews(actor: Actor, assets: AssetRow[], opts: { detail?: boolean } = {}): Promise<ContentAssetView[]> {
  if (!assets.length) return [];
  const { db } = getDb();
  const ids = assets.map((a) => a.id);
  const brandIds = [...new Set(assets.map((a) => a.brandId))];
  const [brands, versions, counts, nets] = await Promise.all([
    db.select({ brand: contentBrands, visibility: projects.visibility }).from(contentBrands)
      .innerJoin(projects, eq(projects.id, contentBrands.projectId)).where(inArray(contentBrands.id, brandIds)),
    versionsOf(ids, !opts.detail),
    db.select({ assetId: contentAssetVersions.assetId, n: count() }).from(contentAssetVersions)
      .where(inArray(contentAssetVersions.assetId, ids)).groupBy(contentAssetVersions.assetId),
    networksById([...new Set(assets.flatMap((a) => strings(a.networks)))]),
  ]);
  const usedIn = opts.detail ? await usedInOf(ids) : new Map<string, NonNullable<ContentAssetView['usedIn']>>();
  const people = opts.detail
    ? await names([...versions.values()].flat().flatMap(({ v }) => [v.createdBy, v.rejectedBy]))
    : new Map<string, string>();
  const brandById = new Map(brands.map((b) => [b.brand.id, b]));
  const countOf = new Map(counts.map((c) => [c.assetId, Number(c.n)]));
  return assets.map((a) => {
    const b = brandById.get(a.brandId)!;
    const role = effectiveProjectRole(actor, { id: b.brand.projectId, visibility: b.visibility as 'workspace' | 'private' });
    const member = !isGuest(actor) && (role === 'member' || role === 'admin');
    const list = versions.get(a.id) ?? [];
    const view: ContentAssetView = {
      id: a.id,
      brand: { id: b.brand.id, name: b.brand.name, color: b.brand.color, projectId: b.brand.projectId },
      title: a.title,
      type: a.type as ContentAssetType,
      networks: strings(a.networks).map((id) => nets.get(id)).filter((n): n is NonNullable<typeof n> => !!n),
      sizePreset: a.sizePreset,
      width: a.width,
      height: a.height,
      tags: strings(a.tags),
      status: a.status as ContentAssetStatus,
      usedAt: a.usedAt,
      description: a.description,
      createdBy: a.createdBy,
      createdAt: a.createdAt.toISOString(),
      updatedAt: a.updatedAt.toISOString(),
      version: a.version,
      latest: list[0] ? versionView(list[0].v, list[0].file, people) : null,
      versionCount: countOf.get(a.id) ?? 0,
      access: { edit: member, delete: member && (role === 'admin' || a.createdBy === actor.userId) },
    };
    if (opts.detail) {
      view.versions = list.map(({ v, file }) => versionView(v, file, people));
      view.usedIn = usedIn.get(a.id) ?? [];
    }
    return view;
  });
}

/** The live publications pinning a version of each asset. The reader is never a guest here (assertAsset). */
async function usedInOf(assetIds: string[]): Promise<Map<string, NonNullable<ContentAssetView['usedIn']>>> {
  const out = new Map<string, NonNullable<ContentAssetView['usedIn']>>();
  const { db } = getDb();
  const rows = await db.select({
    assetId: contentAssetVersions.assetId, assetVersionId: contentAssetVersions.id, versionNo: contentAssetVersions.versionNo,
    itemId: contentItems.id, topic: contentItems.topic, status: contentItems.status, publishAt: contentItems.publishAt,
  })
    .from(contentItemAssets)
    .innerJoin(contentAssetVersions, eq(contentAssetVersions.id, contentItemAssets.assetVersionId))
    .innerJoin(contentItems, eq(contentItems.id, contentItemAssets.itemId))
    .where(and(inArray(contentAssetVersions.assetId, assetIds), isNull(contentItems.deletedAt)))
    .orderBy(sql`${contentItems.publishAt} asc nulls last`, asc(contentItems.id));
  for (const r of rows) {
    const list = out.get(r.assetId) ?? [];
    list.push({ itemId: r.itemId, topic: r.topic, status: r.status, publishAt: r.publishAt ? r.publishAt.toISOString() : null, assetVersionId: r.assetVersionId, versionNo: r.versionNo });
    out.set(r.assetId, list);
  }
  return out;
}

/**
 * The media pinned on these publications, in order, as their cards show it.
 * Read by the card (items.ts), for whoever may see the publication: a guest
 * gets the file and what it is, not the library's working state.
 */
export async function itemMediaViews(actor: Actor, itemIds: string[], reader: Pick<Tx, 'select'> = getDb().db): Promise<Map<string, ContentItemAssetView[]>> {
  const out = new Map<string, ContentItemAssetView[]>();
  if (!itemIds.length) return out;
  const rows = await reader.select({
    itemId: contentItemAssets.itemId, position: contentItemAssets.position,
    v: contentAssetVersions, asset: contentAssets,
    a: { id: attachments.id, filename: attachments.filename, mime: attachments.mime, size: attachments.size },
  })
    .from(contentItemAssets)
    .innerJoin(contentAssetVersions, eq(contentAssetVersions.id, contentItemAssets.assetVersionId))
    .innerJoin(contentAssets, eq(contentAssets.id, contentAssetVersions.assetId))
    .innerJoin(attachments, eq(attachments.id, contentAssetVersions.attachmentId))
    .where(inArray(contentItemAssets.itemId, itemIds))
    .orderBy(asc(contentItemAssets.itemId), asc(contentItemAssets.position));
  const guest = isGuest(actor);
  const latest = guest ? new Map<string, { id: string; versionNo: number }>() : await latestVersions([...new Set(rows.map((r) => r.asset.id))]);
  for (const r of rows) {
    const list = out.get(r.itemId) ?? [];
    list.push({
      assetVersionId: r.v.id, position: r.position, assetId: r.asset.id, title: r.asset.title, type: r.asset.type,
      versionNo: r.v.versionNo, file: fileOf(r.a),
      ...(guest ? {} : {
        assetStatus: r.asset.status as ContentAssetStatus,
        latestVersionNo: latest.get(r.asset.id)?.versionNo ?? r.v.versionNo,
        latestVersionId: latest.get(r.asset.id)?.id ?? r.v.id,
        rejectedReason: r.v.rejectedReason,
        assetDeleted: !!r.asset.deletedAt,
      }),
    });
    out.set(r.itemId, list);
  }
  return out;
}

async function latestVersions(assetIds: string[]): Promise<Map<string, { id: string; versionNo: number }>> {
  if (!assetIds.length) return new Map();
  const { db } = getDb();
  const rows = await db.selectDistinctOn([contentAssetVersions.assetId], {
    assetId: contentAssetVersions.assetId, id: contentAssetVersions.id, versionNo: contentAssetVersions.versionNo,
  }).from(contentAssetVersions).where(inArray(contentAssetVersions.assetId, assetIds))
    .orderBy(contentAssetVersions.assetId, desc(contentAssetVersions.versionNo));
  return new Map(rows.map((r) => [r.assetId, { id: r.id, versionNo: r.versionNo }]));
}

export async function listAssets(actor: Actor, q: z.infer<typeof contentAssetListQuerySchema>): Promise<ContentAssetView[]> {
  assertLibraryReader(actor);
  let brandIds = (await visibleBrands(actor)).map((b) => b.id);
  if (q.brandId) brandIds = brandIds.filter((id) => id === q.brandId);
  if (!brandIds.length) return [];
  const conds: (SQL | undefined)[] = [inArray(contentAssets.brandId, brandIds), isNull(contentAssets.deletedAt)];
  if (q.type?.length) conds.push(inArray(contentAssets.type, q.type));
  if (q.status?.length) conds.push(inArray(contentAssets.status, q.status));
  if (q.networkId) conds.push(sql`${contentAssets.networks} @> ${JSON.stringify([q.networkId])}::jsonb`);
  if (q.tags?.length) conds.push(sql`${contentAssets.tags} @> ${JSON.stringify(q.tags)}::jsonb`);
  if (q.q) {
    const like = `%${q.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    conds.push(sql`(${contentAssets.title} ilike ${like} or ${contentAssets.description} ilike ${like} or coalesce(${contentAssets.usedAt}, '') ilike ${like})`);
  }
  const { db } = getDb();
  const rows = await db.select().from(contentAssets).where(and(...conds))
    .orderBy(desc(contentAssets.updatedAt), desc(contentAssets.id)).limit(q.limit);
  return assetViews(actor, rows);
}

export async function getAsset(actor: Actor, id: string): Promise<ContentAssetView> {
  const { asset } = await assertAsset(actor, id, 'viewer');
  return (await assetViews(actor, [asset], { detail: true }))[0]!;
}

// ── Writing ──

/** The networks named exist; returns their size presets, to fill a preset's size in. */
async function checkNetworks(ids: string[]): Promise<Map<string, { id: string; name: string; kind: string; sizePresets: SizePreset[] }>> {
  const nets = await networksById(ids);
  const missing = ids.filter((id) => !nets.has(id));
  if (missing.length) throw err.domain(`No network ${missing.join(', ')}`, { field: 'networks' });
  return nets;
}

/** A preset chosen without a size takes the size the networks' preset of that label has. */
function presetSize(label: string | null | undefined, nets: Iterable<{ sizePresets: SizePreset[] }>): { width: number; height: number } | null {
  if (!label) return null;
  for (const n of nets) {
    const p = n.sizePresets.find((x) => x.label.trim().toLowerCase() === label.trim().toLowerCase());
    if (p) return { width: p.width, height: p.height };
  }
  return null;
}

/** The asset's write rule: a member of the brand's project, an agent included, never a guest. */
async function assertAssetWriter(actor: Actor, id: string): Promise<{ asset: AssetRow; brand: BrandRow; role: 'viewer' | 'member' | 'admin' }> {
  const access = await assertAsset(actor, id, 'member');
  assertItemWriter(actor);
  return access;
}

const UNCLAIMABLE = 'Unknown attachment: upload the file first';

/**
 * Inserts a version claiming the caller's own loose upload, under the
 * asset's row lock so two uploads get two numbers. Only a file the caller
 * uploaded, that hangs off nothing and that no record names is claimed: a
 * loose file a leave request, an expense or a PDF page names opens for that
 * record's readers, and claiming it would move it out from under them. The
 * file's row is locked first, so nothing claims it meanwhile. Every refusal
 * reads the same, so ids cannot be probed.
 */
async function insertVersion(tx: Tx, actor: Actor, assetId: string, attachmentId: string, comment: string | null): Promise<VersionRow> {
  await tx.select({ id: contentAssets.id }).from(contentAssets).where(eq(contentAssets.id, assetId)).for('update');
  const [file] = await tx.select({ id: attachments.id }).from(attachments)
    .where(and(eq(attachments.id, attachmentId), isNull(attachments.entityType), isNull(attachments.entityId), eq(attachments.createdBy, actor.userId)))
    .for('update');
  if (!file || await fileIsNamedByRecord(tx, attachmentId)) throw err.validation(UNCLAIMABLE);
  const [{ n }] = await tx.select({ n: sql<number>`coalesce(max(${contentAssetVersions.versionNo}), 0)` })
    .from(contentAssetVersions).where(eq(contentAssetVersions.assetId, assetId)) as [{ n: number }];
  const id = ulid();
  const [claimed] = await tx.update(attachments).set({ entityType: CONTENT_ASSET_FILE_ENTITY, entityId: id })
    .where(and(eq(attachments.id, attachmentId), isNull(attachments.entityType), isNull(attachments.entityId), eq(attachments.createdBy, actor.userId)))
    .returning({ id: attachments.id });
  if (!claimed) throw err.validation(UNCLAIMABLE);
  const [row] = await tx.insert(contentAssetVersions).values({
    id, assetId, versionNo: Number(n) + 1, attachmentId, comment: comment || null, createdBy: actor.userId,
  }).returning();
  return row!;
}

export async function createAsset(actor: Actor, input: z.infer<typeof contentAssetInputSchema>): Promise<ContentAssetView> {
  const brand = await assertBrand(actor, input.brandId, 'member');
  assertItemWriter(actor);
  if (input.attachmentId) await assertAttachable(actor, input.attachmentId);
  const networks = input.networks ?? [];
  const nets = await checkNetworks(networks);
  const size = input.width == null && input.height == null ? presetSize(input.sizePreset, nets.values()) : null;
  const { db } = getDb();
  const id = ulid();
  const row = await db.transaction(async (tx) => {
    const [created] = await tx.insert(contentAssets).values({
      id, brandId: brand.id, title: input.title, type: input.type, networks, sizePreset: input.sizePreset ?? null,
      width: size?.width ?? input.width ?? null, height: size?.height ?? input.height ?? null,
      tags: input.tags ?? [], status: input.status, usedAt: input.usedAt || null, description: input.description ?? '',
      createdBy: actor.userId,
    }).returning();
    let versionNo: number | null = null;
    if (input.attachmentId) versionNo = (await insertVersion(tx, actor, id, input.attachmentId, input.comment ?? null)).versionNo;
    await writeActivity(tx, {
      entityType: 'content_asset', entityId: id, action: 'created',
      after: { brandId: brand.id, title: input.title, type: input.type, status: input.status, ...(versionNo ? { versionNo } : {}) },
      actorId: actor.userId, actorType: actor.actorType,
    });
    return created!;
  });
  return getAsset(actor, row.id);
}

const PATCH_FIELDS = ['title', 'type', 'networks', 'sizePreset', 'width', 'height', 'tags', 'status', 'usedAt', 'description'] as const;

export async function updateAsset(actor: Actor, id: string, input: z.infer<typeof contentAssetPatchSchema>): Promise<ContentAssetView> {
  const { asset: before } = await assertAssetWriter(actor, id);
  assertVersion(before, input.version, await getAsset(actor, id));
  const patch: Partial<AssetRow> = {};
  for (const f of PATCH_FIELDS) {
    const v = input[f];
    if (v === undefined) continue;
    const next = f === 'usedAt' ? (v || null) : v;
    if (JSON.stringify(next) !== JSON.stringify(before[f] ?? null)) (patch as Record<string, unknown>)[f] = next;
  }
  const networks = patch.networks !== undefined ? strings(patch.networks) : strings(before.networks);
  if (patch.networks !== undefined || patch.sizePreset !== undefined) {
    const nets = await checkNetworks(networks);
    // A preset picked without a size of its own takes the preset's size.
    if (patch.sizePreset && input.width === undefined && input.height === undefined) {
      const size = presetSize(patch.sizePreset, nets.values());
      if (size) { patch.width = size.width; patch.height = size.height; }
    }
  }
  const changed = Object.keys(patch);
  if (!changed.length) return getAsset(actor, id);
  const { db } = getDb();
  await db.transaction(async (tx) => {
    const [row] = await tx.update(contentAssets).set({ ...patch, updatedAt: new Date() })
      .where(and(eq(contentAssets.id, id), eq(contentAssets.version, before.version), isNull(contentAssets.deletedAt)))
      .returning();
    assertUpdated(row, null);
    await writeActivity(tx, {
      entityType: 'content_asset', entityId: id, action: 'updated',
      before: Object.fromEntries(changed.map((f) => [f, (before as Record<string, unknown>)[f]])),
      after: Object.fromEntries(changed.map((f) => [f, (patch as Record<string, unknown>)[f]])),
      actorId: actor.userId, actorType: actor.actorType,
    });
  }).catch(async (e) => {
    if ((e as { code?: string }).code === 'version_conflict') throw err.conflict('The record was modified by someone else', await getAsset(actor, id));
    throw e;
  });
  return getAsset(actor, id);
}

/**
 * A new file for the asset. Publications that pinned an older version keep
 * it: nothing they carry changes until someone attaches this one (R19).
 */
export async function addAssetVersion(actor: Actor, id: string, input: z.infer<typeof contentAssetVersionInputSchema>): Promise<ContentAssetView> {
  await assertAssetWriter(actor, id);
  await assertAttachable(actor, input.attachmentId);
  const { db } = getDb();
  await db.transaction(async (tx) => {
    const v = await insertVersion(tx, actor, id, input.attachmentId, input.comment ?? null);
    // The asset moves with it, so a list sorted by change shows it on top.
    await tx.update(contentAssets).set({ updatedAt: new Date() }).where(eq(contentAssets.id, id));
    await writeActivity(tx, {
      entityType: 'content_asset', entityId: id, action: 'version_added',
      after: { versionId: v.id, versionNo: v.versionNo }, actorId: actor.userId, actorType: actor.actorType,
    });
  });
  return getAsset(actor, id);
}

/**
 * A version not to be used, and why. It stays on the publications that pin
 * it, which then warn. A version is rejected once: a second rejection, two
 * people at the same moment included, gets 409 with the asset as it is, and
 * the first reason stands.
 */
export async function rejectAssetVersion(actor: Actor, versionId: string, input: z.infer<typeof contentAssetRejectSchema>): Promise<ContentAssetView> {
  const { db } = getDb();
  const [v] = await db.select().from(contentAssetVersions).where(eq(contentAssetVersions.id, versionId));
  if (!v) throw err.notFound('Asset version not found');
  await assertAssetWriter(actor, v.assetId);
  const alreadyRejected = async () => err.conflict(`Version ${v.versionNo} was already rejected`, await getAsset(actor, v.assetId));
  if (v.rejectedAt) throw await alreadyRejected();
  const done = await db.transaction(async (tx) => {
    const [row] = await tx.update(contentAssetVersions).set({ rejectedReason: input.reason, rejectedBy: actor.userId, rejectedAt: new Date() })
      .where(and(eq(contentAssetVersions.id, versionId), isNull(contentAssetVersions.rejectedAt)))
      .returning({ id: contentAssetVersions.id });
    if (!row) return false;
    await tx.update(contentAssets).set({ updatedAt: new Date() }).where(eq(contentAssets.id, v.assetId));
    await writeActivity(tx, {
      entityType: 'content_asset', entityId: v.assetId, action: 'version_rejected',
      before: { rejectedReason: v.rejectedReason }, after: { versionId, versionNo: v.versionNo, rejectedReason: input.reason },
      actorId: actor.userId, actorType: actor.actorType,
    });
    return true;
  });
  if (!done) throw await alreadyRejected();
  return getAsset(actor, v.assetId);
}

/**
 * Out of the library: project admin, or its creator. Publications that pin
 * one of its versions keep the file; the library no longer offers it.
 */
export async function deleteAsset(actor: Actor, id: string, version?: number): Promise<void> {
  const { asset, role } = await assertAssetWriter(actor, id);
  assertVersion(asset, version);
  if (role !== 'admin' && asset.createdBy !== actor.userId) {
    throw err.forbidden('Deleting an asset needs project admin, or being the one who added it.');
  }
  const { db } = getDb();
  await db.transaction(async (tx) => {
    const [row] = await tx.update(contentAssets).set({ deletedAt: new Date() })
      .where(and(eq(contentAssets.id, id), eq(contentAssets.version, asset.version), isNull(contentAssets.deletedAt)))
      .returning({ id: contentAssets.id });
    assertUpdated(row, null);
    await writeActivity(tx, {
      entityType: 'content_asset', entityId: id, action: 'deleted',
      before: { title: asset.title }, actorId: actor.userId, actorType: actor.actorType,
    });
  });
}

/** The asset's trail; the library's, so never a guest's (assertAsset). */
export async function assetActivity(actor: Actor, id: string) {
  await assertAsset(actor, id, 'viewer');
  const { db } = getDb();
  return db.select().from(schema.activityLog)
    .where(and(eq(schema.activityLog.entityType, 'content_asset'), eq(schema.activityLog.entityId, id)))
    .orderBy(desc(schema.activityLog.createdAt), desc(schema.activityLog.id)).limit(200);
}
