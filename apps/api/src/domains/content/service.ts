/**
 * Content planning, unit U1 (plan 2026-11-30-001): networks, brands with
 * their card, accounts and rubrics.
 *
 * Every read goes through access.ts: a brand is visible exactly when its
 * project is, and a guest sees its name, colour and accounts only.
 */
import { getDb, schema, eq, and, asc, inArray, isNull, isNotNull, desc, sql } from '@ordi/db';
import { ulid } from 'ulid';
import type { z } from 'zod';
import type {
  contentAccountInputSchema, contentAccountPatchSchema, contentBrandInputSchema, contentBrandPatchSchema,
  contentNetworkInputSchema, contentNetworkPatchSchema, contentRubricInputSchema, contentRubricPatchSchema,
  ContentBrandFact,
} from '@ordi/shared';
import type { Actor } from '../../context';
import { assertProject, effectiveProjectRole } from '../../core/access';
import { writeActivity } from '../../core/activity';
import { assertVersion, assertUpdated } from '../../core/locking';
import { err } from '../../lib/errors';
import { assertBrand, assertBrandWriter, isGuest, visibleBrands, type BrandRow } from './access';
import { assertNotSending } from './delivery-hold';
import { channelsOf } from './delivery-state';
import { cancelTouchesOnBrandDelete, syncTouchChannelOnAccount } from './crm-links';

const { contentNetworks, contentBrands, contentAccounts, contentRubrics, contentItems, contentChannels, projects } = schema;
type Tx = Parameters<Parameters<ReturnType<typeof getDb>['db']['transaction']>[0]>[0];

type NetworkRow = typeof contentNetworks.$inferSelect;
type AccountRow = typeof contentAccounts.$inferSelect;
type RubricRow = typeof contentRubrics.$inferSelect;

export interface SizePreset { label: string; width: number; height: number }

export interface NetworkView {
  id: string;
  kind: string;
  name: string;
  charLimit: number | null;
  sizePresets: SizePreset[];
  position: number;
  archived: boolean;
}

export interface AccountView {
  id: string;
  brandId: string;
  network: { id: string; kind: string; name: string; charLimit: number | null };
  handle: string;
  url: string | null;
  kind: string;
  position: number;
  archived: boolean;
  /** Where ordi publishes for it by itself (plan 2026-12-24-004, U5); null when a person does. Left out for a guest. */
  channel?: { kind: string; title: string; username: string | null; botUsername: string; connectedAt: string } | null;
}

export interface RubricView {
  id: string;
  brandId: string;
  name: string;
  targetShare: number | null;
  color: string;
  position: number;
  archived: boolean;
}

export interface BrandCard {
  language: string;
  positioning: string;
  audience: string;
  tone: string;
  bannedTopics: string[];
  bannedWords: string[];
  bannedSymbols: string[];
  neverMention: string[];
  numberRules: string;
  facts: ContentBrandFact[];
}

export interface BrandView {
  id: string;
  project: { id: string; key: string; name: string };
  name: string;
  color: string;
  position: number;
  version: number;
  accounts: AccountView[];
  /** Left out for a guest, with the card (access.ts). */
  rubrics?: RubricView[];
  /** The rules writers follow; left out for a guest. */
  card?: BrandCard;
  /** What this reader may do: edit the card, accounts and rubrics; delete or move the brand. */
  access: { edit: boolean; admin: boolean };
  updatedAt: string;
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

function networkView(n: NetworkRow): NetworkView {
  return {
    id: n.id, kind: n.kind, name: n.name, charLimit: n.charLimit,
    sizePresets: Array.isArray(n.sizePresets) ? (n.sizePresets as SizePreset[]) : [],
    position: n.position, archived: !!n.archivedAt,
  };
}

function rubricView(r: RubricRow): RubricView {
  return {
    id: r.id, brandId: r.brandId, name: r.name, targetShare: r.targetShare, color: r.color,
    position: r.position, archived: !!r.archivedAt,
  };
}

function cardOf(b: BrandRow): BrandCard {
  return {
    language: b.language, positioning: b.positioning, audience: b.audience, tone: b.tone,
    bannedTopics: strings(b.bannedTopics), bannedWords: strings(b.bannedWords),
    bannedSymbols: strings(b.bannedSymbols), neverMention: strings(b.neverMention),
    numberRules: b.numberRules,
    facts: Array.isArray(b.facts) ? (b.facts as ContentBrandFact[]) : [],
  };
}

/** The card and the account's network, as the writing rules take them (writing.ts). */
export async function brandForWriting(brand: BrandRow, networkId: string): Promise<{ card: BrandCard & { name: string }; network: NetworkView }> {
  return { card: { name: brand.name, ...cardOf(brand) }, network: networkView(await loadNetwork(networkId)) };
}

/** Facts keep their ids across edits; a new one gets one here. */
function withFactIds(facts: Array<Omit<ContentBrandFact, 'id'> & { id?: string }>): ContentBrandFact[] {
  return facts.map((f) => ({
    id: f.id ?? ulid(), text: f.text, sourceUrl: f.sourceUrl ?? null, confirmed: !!f.confirmed,
  }));
}

// ── Networks: workspace data ──

export async function listNetworks(includeArchived: boolean): Promise<NetworkView[]> {
  const { db } = getDb();
  const rows = await db.select().from(contentNetworks)
    .where(includeArchived ? undefined : isNull(contentNetworks.archivedAt))
    .orderBy(asc(contentNetworks.position), asc(contentNetworks.name));
  return rows.map(networkView);
}

async function loadNetwork(id: string): Promise<NetworkRow> {
  const { db } = getDb();
  const [row] = await db.select().from(contentNetworks).where(eq(contentNetworks.id, id));
  if (!row) throw err.notFound('Network not found');
  return row;
}

export async function createNetwork(actor: Actor, input: z.infer<typeof contentNetworkInputSchema>): Promise<NetworkView> {
  const { db } = getDb();
  const [{ max } = { max: null }] = await db.select({ max: sql<number | null>`max(${contentNetworks.position})` }).from(contentNetworks);
  const [row] = await db.insert(contentNetworks).values({
    id: ulid(), kind: input.kind, name: input.name, charLimit: input.charLimit ?? null,
    sizePresets: input.sizePresets ?? [], position: (max ?? -1) + 1,
  }).returning();
  await writeActivity(db, {
    entityType: 'content_network', entityId: row!.id, action: 'created',
    after: { name: row!.name, kind: row!.kind }, actorId: actor.userId, actorType: actor.actorType,
  });
  return networkView(row!);
}

export async function updateNetwork(actor: Actor, id: string, input: z.infer<typeof contentNetworkPatchSchema>): Promise<NetworkView> {
  const before = await loadNetwork(id);
  const patch: Partial<NetworkRow> = {};
  if (input.kind !== undefined) patch.kind = input.kind;
  if (input.name !== undefined) patch.name = input.name;
  if (input.charLimit !== undefined) patch.charLimit = input.charLimit;
  if (input.sizePresets !== undefined) patch.sizePresets = input.sizePresets;
  if (input.position !== undefined) patch.position = input.position;
  if (input.archived !== undefined) patch.archivedAt = input.archived ? (before.archivedAt ?? new Date()) : null;
  if (!Object.keys(patch).length) return networkView(before);
  const { db } = getDb();
  if (patch.kind !== undefined && patch.kind !== before.kind) {
    const [connected] = await db.select({ handle: contentAccounts.handle }).from(contentAccounts)
      .innerJoin(contentChannels, eq(contentChannels.accountId, contentAccounts.id))
      .where(and(eq(contentAccounts.networkId, id), isNotNull(contentChannels.token))).limit(1);
    if (connected) throw err.domain('ordi publishes to accounts of this network by itself: disconnect their channels before you change its kind');
  }
  const [row] = await db.update(contentNetworks).set(patch).where(eq(contentNetworks.id, id)).returning();
  await writeActivity(db, {
    entityType: 'content_network', entityId: id, action: 'updated',
    before: { name: before.name, charLimit: before.charLimit, archived: !!before.archivedAt },
    after: { name: row!.name, charLimit: row!.charLimit, archived: !!row!.archivedAt },
    actorId: actor.userId, actorType: actor.actorType,
  });
  return networkView(row!);
}

// ── Brands ──

async function accountsOf(brandIds: string[], guest = false): Promise<Map<string, AccountView[]>> {
  const out = new Map<string, AccountView[]>();
  if (!brandIds.length) return out;
  const { db } = getDb();
  const rows = await db
    .select({ account: contentAccounts, network: contentNetworks })
    .from(contentAccounts)
    .innerJoin(contentNetworks, eq(contentNetworks.id, contentAccounts.networkId))
    .where(inArray(contentAccounts.brandId, brandIds))
    .orderBy(asc(contentAccounts.position), asc(contentAccounts.createdAt));
  const channels = guest ? new Map() : await channelsOf(rows.map((r) => r.account.id));
  for (const { account: a, network: n } of rows) {
    const c = channels.get(a.id)?.token ? channels.get(a.id) : undefined;
    const list = out.get(a.brandId) ?? [];
    list.push({
      id: a.id, brandId: a.brandId,
      network: { id: n.id, kind: n.kind, name: n.name, charLimit: n.charLimit },
      handle: a.handle, url: a.url, kind: a.kind, position: a.position, archived: !!a.archivedAt,
      ...(guest ? {} : { channel: c ? { kind: c.kind, title: c.title, username: c.username, botUsername: c.botUsername, connectedAt: c.connectedAt.toISOString() } : null }),
    });
    out.set(a.brandId, list);
  }
  return out;
}

async function rubricsOf(brandIds: string[]): Promise<Map<string, RubricView[]>> {
  const out = new Map<string, RubricView[]>();
  if (!brandIds.length) return out;
  const { db } = getDb();
  const rows = await db.select().from(contentRubrics)
    .where(inArray(contentRubrics.brandId, brandIds))
    .orderBy(asc(contentRubrics.position), asc(contentRubrics.createdAt));
  for (const r of rows) {
    const list = out.get(r.brandId) ?? [];
    list.push(rubricView(r));
    out.set(r.brandId, list);
  }
  return out;
}

async function brandViews(actor: Actor, brands: BrandRow[]): Promise<BrandView[]> {
  if (!brands.length) return [];
  const ids = brands.map((b) => b.id);
  const { db } = getDb();
  const projectIds = [...new Set(brands.map((b) => b.projectId))];
  const [accounts, rubrics, projectRows] = await Promise.all([
    accountsOf(ids, isGuest(actor)),
    isGuest(actor) ? Promise.resolve(new Map<string, RubricView[]>()) : rubricsOf(ids),
    db.select({ id: projects.id, key: projects.key, name: projects.name, visibility: projects.visibility })
      .from(projects).where(inArray(projects.id, projectIds)),
  ]);
  const projectById = new Map(projectRows.map((p) => [p.id, p]));
  const guest = isGuest(actor);
  // The same rule the writes apply (assertBrandWriter, then the project role).
  const writer = !guest;
  const roleOf = (projectId: string) => {
    const p = projectById.get(projectId);
    return p ? effectiveProjectRole(actor, { id: p.id, visibility: p.visibility as 'workspace' | 'private' }) : null;
  };
  return brands.map((b) => ({
    id: b.id,
    project: (({ id, key, name }) => ({ id, key, name }))(projectById.get(b.projectId) ?? { id: b.projectId, key: '', name: '' }),
    name: b.name, color: b.color, position: b.position, version: b.version,
    accounts: accounts.get(b.id) ?? [],
    ...(guest ? {} : { rubrics: rubrics.get(b.id) ?? [], card: cardOf(b) }),
    access: {
      edit: writer && (roleOf(b.projectId) === 'member' || roleOf(b.projectId) === 'admin'),
      admin: writer && roleOf(b.projectId) === 'admin',
    },
    updatedAt: b.updatedAt.toISOString(),
  }));
}

export async function listBrands(actor: Actor, opts: { projectId?: string }): Promise<BrandView[]> {
  return brandViews(actor, await visibleBrands(actor, opts.projectId));
}

export async function getBrand(actor: Actor, id: string): Promise<BrandView> {
  const brand = await assertBrand(actor, id, 'viewer');
  return (await brandViews(actor, [brand]))[0]!;
}

function nameTaken(e: unknown): boolean {
  return (e as { code?: string; constraint_name?: string })?.code === '23505';
}

export async function createBrand(actor: Actor, input: z.infer<typeof contentBrandInputSchema>): Promise<BrandView> {
  await assertProject(actor, input.projectId, 'member');
  assertBrandWriter(actor);
  for (const a of input.accounts ?? []) await liveNetwork(a.networkId);
  const { db } = getDb();
  const [{ max } = { max: null }] = await db.select({ max: sql<number | null>`max(${contentBrands.position})` })
    .from(contentBrands).where(isNull(contentBrands.deletedAt));
  let row: BrandRow;
  try {
    // One transaction: a brand never appears without the accounts and rubrics it was asked for with.
    row = await db.transaction(async (tx) => {
      const [created] = await tx.insert(contentBrands).values({
        id: ulid(), projectId: input.projectId, name: input.name, color: input.color, language: input.language,
        positioning: input.positioning ?? '', audience: input.audience ?? '', tone: input.tone ?? '',
        bannedTopics: input.bannedTopics ?? [], bannedWords: input.bannedWords ?? [],
        bannedSymbols: input.bannedSymbols ?? [], neverMention: input.neverMention ?? [],
        numberRules: input.numberRules ?? '', facts: withFactIds(input.facts ?? []),
        position: (max ?? -1) + 1, createdBy: actor.userId,
      }).returning();
      await writeActivity(tx, {
        entityType: 'content_brand', entityId: created!.id, action: 'created',
        after: { name: created!.name, projectId: created!.projectId }, actorId: actor.userId, actorType: actor.actorType,
      });
      for (const [position, a] of (input.accounts ?? []).entries()) await insertAccount(tx, actor, created!.id, a, position);
      for (const [position, r] of (input.rubrics ?? []).entries()) await insertRubric(tx, actor, created!, r, position);
      return created!;
    });
  } catch (e) {
    if (nameTaken(e)) throw err.domain(`This project already has a brand named "${input.name}"`);
    throw e;
  }
  return (await brandViews(actor, [row]))[0]!;
}

/** The card fields as stored, for the activity diff. */
function auditable(b: BrandRow): Record<string, unknown> {
  return { name: b.name, color: b.color, projectId: b.projectId, ...cardOf(b) };
}

export async function updateBrand(actor: Actor, id: string, input: z.infer<typeof contentBrandPatchSchema>): Promise<BrandView> {
  const before = await assertBrand(actor, id, 'member');
  assertBrandWriter(actor);
  assertVersion(before, input.version, (await brandViews(actor, [before]))[0]);
  const patch: Partial<BrandRow> = {};
  const fields = ['name', 'color', 'language', 'positioning', 'audience', 'tone', 'bannedTopics', 'bannedWords',
    'bannedSymbols', 'neverMention', 'numberRules', 'position'] as const;
  for (const f of fields) {
    if (input[f] !== undefined) (patch as Record<string, unknown>)[f] = input[f];
  }
  if (input.facts !== undefined) patch.facts = withFactIds(input.facts);
  if (input.projectId !== undefined && input.projectId !== before.projectId) {
    // Moving a brand changes who sees it: admin on both sides.
    await assertProject(actor, before.projectId, 'admin');
    await assertProject(actor, input.projectId, 'admin');
    patch.projectId = input.projectId;
  }
  if (!Object.keys(patch).length) return (await brandViews(actor, [before]))[0]!;
  const { db } = getDb();
  let row: BrandRow | undefined;
  try {
    [row] = await db.update(contentBrands).set(patch)
      .where(and(eq(contentBrands.id, id), eq(contentBrands.version, before.version)))
      .returning();
  } catch (e) {
    if (nameTaken(e)) throw err.domain(`This project already has a brand named "${input.name}"`);
    throw e;
  }
  const updated = assertUpdated(row, (await brandViews(actor, [before]))[0]);
  await writeActivity(db, {
    entityType: 'content_brand', entityId: id, action: 'updated',
    before: auditable(before), after: auditable(updated), actorId: actor.userId, actorType: actor.actorType,
  });
  return (await brandViews(actor, [updated]))[0]!;
}

export async function deleteBrand(actor: Actor, id: string): Promise<void> {
  const brand = await assertBrand(actor, id, 'viewer');
  assertBrandWriter(actor);
  await assertBrand(actor, id, 'admin');
  const { db } = getDb();
  await db.transaction(async (tx) => {
    await tx.update(contentBrands).set({ deletedAt: new Date() }).where(eq(contentBrands.id, id));
    // Its publications will not go out: their planned touches leave the Work queue with it.
    await cancelTouchesOnBrandDelete(tx, actor, id);
    await writeActivity(tx, {
      entityType: 'content_brand', entityId: id, action: 'deleted',
      before: { name: brand.name }, actorId: actor.userId, actorType: actor.actorType,
    });
  });
}

/** A brand's own trail, under the brand's access rule (it is kept out of the general feeds). */
export async function brandActivity(actor: Actor, id: string) {
  await assertBrand(actor, id, 'viewer');
  if (isGuest(actor)) return [];
  const { db } = getDb();
  return db.select().from(schema.activityLog)
    .where(and(eq(schema.activityLog.entityType, 'content_brand'), eq(schema.activityLog.entityId, id)))
    .orderBy(desc(schema.activityLog.createdAt)).limit(200);
}

// ── Accounts ──

async function liveNetwork(networkId: string): Promise<NetworkRow> {
  const n = await loadNetwork(networkId);
  if (n.archivedAt) throw err.domain(`The network "${n.name}" is archived`);
  return n;
}

async function loadAccount(id: string): Promise<AccountRow> {
  const { db } = getDb();
  const [row] = await db.select().from(contentAccounts).where(eq(contentAccounts.id, id));
  if (!row) throw err.notFound('Account not found');
  return row;
}

/** One account, as its brand's card lists it. */
export async function getAccount(actor: Actor, id: string): Promise<AccountView> {
  const row = await loadAccount(id);
  await assertBrand(actor, row.brandId);
  return accountView(row);
}

async function accountView(row: AccountRow): Promise<AccountView> {
  return (await accountsOf([row.brandId])).get(row.brandId)!.find((a) => a.id === row.id)!;
}

export async function createAccount(actor: Actor, brandId: string, input: z.infer<typeof contentAccountInputSchema>): Promise<AccountView> {
  await assertBrand(actor, brandId, 'member');
  assertBrandWriter(actor);
  await liveNetwork(input.networkId);
  const { db } = getDb();
  const [{ max } = { max: null }] = await db.select({ max: sql<number | null>`max(${contentAccounts.position})` })
    .from(contentAccounts).where(eq(contentAccounts.brandId, brandId));
  return accountView(await insertAccount(db, actor, brandId, input, (max ?? -1) + 1));
}

/** The account's row and its line in the brand's trail; the caller has checked the brand and the network. */
async function insertAccount(
  tx: Pick<Tx, 'insert'>, actor: Actor, brandId: string, input: z.infer<typeof contentAccountInputSchema>, position: number,
): Promise<AccountRow> {
  const [row] = await tx.insert(contentAccounts).values({
    id: ulid(), brandId, networkId: input.networkId, handle: input.handle, url: input.url ?? null,
    kind: input.kind, position, createdBy: actor.userId,
  }).returning();
  await writeActivity(tx, {
    entityType: 'content_brand', entityId: brandId, action: 'account_added',
    after: { handle: row!.handle, networkId: row!.networkId, kind: row!.kind }, actorId: actor.userId, actorType: actor.actorType,
  });
  return row!;
}

export async function updateAccount(actor: Actor, id: string, input: z.infer<typeof contentAccountPatchSchema>): Promise<AccountView> {
  const before = await loadAccount(id);
  await assertBrand(actor, before.brandId, 'member');
  assertBrandWriter(actor);
  const patch: Partial<AccountRow> = {};
  if (input.networkId !== undefined && input.networkId !== before.networkId) {
    await liveNetwork(input.networkId);
    patch.networkId = input.networkId;
  }
  if (input.handle !== undefined && input.handle !== before.handle) patch.handle = input.handle;
  if (input.url !== undefined) patch.url = input.url;
  if (input.kind !== undefined) patch.kind = input.kind;
  if (input.position !== undefined) patch.position = input.position;
  if (input.archived !== undefined) patch.archivedAt = input.archived ? (before.archivedAt ?? new Date()) : null;
  if (!Object.keys(patch).length) return accountView(before);
  // The handle and the network are where a publication goes out: part of
  // what a person approved (items.ts, snapshotOf).
  const destination = (['handle', 'networkId'] as const).filter((f) => patch[f] !== undefined);
  const { db } = getDb();
  const row = await db.transaction(async (tx) => {
    const [updated] = await tx.update(contentAccounts).set(patch).where(eq(contentAccounts.id, id)).returning();
    await writeActivity(tx, {
      entityType: 'content_brand', entityId: before.brandId, action: 'account_updated',
      before: { handle: before.handle, networkId: before.networkId, url: before.url, kind: before.kind, archived: !!before.archivedAt },
      after: { handle: updated!.handle, networkId: updated!.networkId, url: updated!.url, kind: updated!.kind, archived: !!updated!.archivedAt },
      actorId: actor.userId, actorType: actor.actorType,
    });
    if (destination.length) await withdrawApprovalsOn(tx, actor, id, [...destination]);
    // The channel it was connected to is of the old network.
    if (patch.networkId !== undefined) await tx.update(contentChannels).set({ token: null, updatedAt: new Date() }).where(eq(contentChannels.accountId, id));
    // Another network is another channel for the planned touches of its publications.
    if (patch.networkId !== undefined) await syncTouchChannelOnAccount(tx, id);
    return updated!;
  });
  return accountView(row);
}

/**
 * The account's destination changed under its publications, in the caller's
 * transaction, which already holds the account row: an approval pinned the
 * old handle or network, so it no longer stands (KD5, KD7).
 * - approved → draft, and paused from approved resumes to draft;
 * - in review: its version moves, so an approval of what the person saw
 *   before the change is refused as changed (approve, approve-bulk).
 * Each gets a line in its trail saying why.
 */
export async function withdrawApprovalsOn(tx: Tx, actor: Actor, accountId: string, fields: string[]): Promise<void> {
  const live = and(eq(contentItems.accountId, accountId), isNull(contentItems.deletedAt));
  const now = new Date();
  const fellBack = await tx.update(contentItems).set({ status: 'draft', updatedAt: now })
    .where(and(live, eq(contentItems.status, 'approved'))).returning({ id: contentItems.id });
  const pausedBack = await tx.update(contentItems).set({ pausedFrom: 'draft', updatedAt: now })
    .where(and(live, eq(contentItems.status, 'paused'), eq(contentItems.pausedFrom, 'approved'))).returning({ id: contentItems.id });
  const inReview = await tx.update(contentItems).set({ updatedAt: now })
    .where(and(live, eq(contentItems.status, 'in_review'))).returning({ id: contentItems.id });
  await assertNotSending(tx, [...fellBack, ...pausedBack].map((i) => i.id));
  for (const { id } of [...fellBack, ...pausedBack]) {
    await writeActivity(tx, {
      entityType: 'content_item', entityId: id, action: 'approval_withdrawn',
      diff: { reason: 'account_changed', accountId, fields }, actorId: actor.userId, actorType: actor.actorType,
    });
  }
  for (const { id } of inReview) {
    await writeActivity(tx, {
      entityType: 'content_item', entityId: id, action: 'account_changed',
      diff: { accountId, fields }, actorId: actor.userId, actorType: actor.actorType,
    });
  }
}

// ── Rubrics ──

async function loadRubric(id: string): Promise<RubricRow> {
  const { db } = getDb();
  const [row] = await db.select().from(contentRubrics).where(eq(contentRubrics.id, id));
  if (!row) throw err.notFound('Rubric not found');
  return row;
}

export async function createRubric(actor: Actor, brandId: string, input: z.infer<typeof contentRubricInputSchema>): Promise<RubricView> {
  const brand = await assertBrand(actor, brandId, 'member');
  assertBrandWriter(actor);
  const { db } = getDb();
  const [{ max } = { max: null }] = await db.select({ max: sql<number | null>`max(${contentRubrics.position})` })
    .from(contentRubrics).where(eq(contentRubrics.brandId, brandId));
  return rubricView(await insertRubric(db, actor, brand, input, (max ?? -1) + 1));
}

async function insertRubric(
  tx: Pick<Tx, 'insert'>, actor: Actor, brand: Pick<BrandRow, 'id' | 'color'>, input: z.infer<typeof contentRubricInputSchema>, position: number,
): Promise<RubricRow> {
  const [row] = await tx.insert(contentRubrics).values({
    id: ulid(), brandId: brand.id, name: input.name, targetShare: input.targetShare ?? null,
    color: input.color ?? brand.color, position, createdBy: actor.userId,
  }).returning();
  await writeActivity(tx, {
    entityType: 'content_brand', entityId: brand.id, action: 'rubric_added',
    after: { name: row!.name, targetShare: row!.targetShare }, actorId: actor.userId, actorType: actor.actorType,
  });
  return row!;
}

export async function updateRubric(actor: Actor, id: string, input: z.infer<typeof contentRubricPatchSchema>): Promise<RubricView> {
  const before = await loadRubric(id);
  await assertBrand(actor, before.brandId, 'member');
  assertBrandWriter(actor);
  const patch: Partial<RubricRow> = {};
  if (input.name !== undefined) patch.name = input.name;
  if (input.targetShare !== undefined) patch.targetShare = input.targetShare;
  if (input.color !== undefined) patch.color = input.color;
  if (input.position !== undefined) patch.position = input.position;
  if (input.archived !== undefined) patch.archivedAt = input.archived ? (before.archivedAt ?? new Date()) : null;
  if (!Object.keys(patch).length) return rubricView(before);
  const { db } = getDb();
  const [row] = await db.update(contentRubrics).set(patch).where(eq(contentRubrics.id, id)).returning();
  await writeActivity(db, {
    entityType: 'content_brand', entityId: before.brandId, action: 'rubric_updated',
    before: { name: before.name, targetShare: before.targetShare, archived: !!before.archivedAt },
    after: { name: row!.name, targetShare: row!.targetShare, archived: !!row!.archivedAt },
    actorId: actor.userId, actorType: actor.actorType,
  });
  return rubricView(row!);
}
