/**
 * The idea bank and the rubric balance, unit U5 (plan 2026-11-30-001,
 * R15-R17).
 *
 * An idea is a topic for a brand, maybe with a rubric, a description and
 * the link it came from, proposed by a person or an agent. "Make a
 * publication" turns it into a publication through the same insertItem every
 * publication is written by, so every rule on publications holds; the idea
 * is marked taken in that transaction, and each points at the other.
 *
 * The rubric balance compares, for one brand and a window of publish times,
 * each rubric's share of the publications counted (published and planned,
 * CONTENT_BALANCE_STATUSES) with its target, and marks a rubric drifting
 * when the two differ by more than the workspace's threshold.
 *
 * Access is the brand's project, as for publications (access.ts). Ideas and
 * the balance are working material: a guest of the project sees neither,
 * and writes them neither. Agents create, edit and take ideas.
 */
import { getDb, schema, eq, and, asc, desc, inArray, isNull, gte, lt, or, sql, type SQL } from '@ordi/db';
import { ulid } from 'ulid';
import type { z } from 'zod';
import {
  CONTENT_BALANCE_STATUSES, CONTENT_RUBRIC_DRIFT_PP_DEFAULT,
  type contentIdeaInputSchema, type contentIdeaPatchSchema, type contentIdeaListQuerySchema,
  type contentIdeaToContentSchema, type contentRubricBalanceQuerySchema,
  type ContentIdeaPriority, type ContentIdeaStatus, type ContentItemStatus,
} from '@ordi/shared';
import type { Actor } from '../../context';
import { effectiveProjectRole, userCanOpenProject } from '../../core/access';
import { writeActivity } from '../../core/activity';
import { assertVersion, assertUpdated } from '../../core/locking';
import { err } from '../../lib/errors';
import { assertBrand, assertIdea, assertNotGuest, isGuest, visibleBrands, type BrandRow, type IdeaRow } from './access';
import { checkRubric, insertItem, loadAccount, type ContentItemView } from './items';

const { contentIdeas, contentBrands, contentRubrics, contentItems, contentAccounts, projects, users } = schema;

export interface ContentIdeaView {
  id: string;
  brand: { id: string; name: string; color: string; projectId: string };
  rubric: { id: string; name: string; color: string; archived: boolean } | null;
  topic: string;
  description: string;
  sourceUrl: string | null;
  priority: ContentIdeaPriority;
  status: ContentIdeaStatus;
  proposedBy: { id: string; name: string; actorType: string } | null;
  /** The publication it became, while that publication lives. */
  contentItem: { id: string; status: ContentItemStatus; topic: string; publishAt: string | null } | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
  /** What this reader may do: edit it (and make a publication of it), delete it. */
  access: { edit: boolean; delete: boolean };
}

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

async function ideaViews(actor: Actor, rows: IdeaRow[]): Promise<ContentIdeaView[]> {
  if (!rows.length) return [];
  const { db } = getDb();
  const brandIds = [...new Set(rows.map((r) => r.brandId))];
  const rubricIds = [...new Set(rows.map((r) => r.rubricId).filter((x): x is string => !!x))];
  const itemIds = [...new Set(rows.map((r) => r.contentItemId).filter((x): x is string => !!x))];
  const userIds = [...new Set(rows.map((r) => r.proposedBy).filter((x): x is string => !!x))];
  const [brands, rubrics, items, people] = await Promise.all([
    db.select({ brand: contentBrands, visibility: projects.visibility }).from(contentBrands)
      .innerJoin(projects, eq(projects.id, contentBrands.projectId)).where(inArray(contentBrands.id, brandIds)),
    rubricIds.length ? db.select().from(contentRubrics).where(inArray(contentRubrics.id, rubricIds)) : Promise.resolve([]),
    itemIds.length
      ? db.select({ id: contentItems.id, status: contentItems.status, topic: contentItems.topic, publishAt: contentItems.publishAt })
        .from(contentItems).where(and(inArray(contentItems.id, itemIds), isNull(contentItems.deletedAt)))
      : Promise.resolve([]),
    userIds.length
      ? db.select({ id: users.id, name: users.name, actorType: users.actorType }).from(users).where(inArray(users.id, userIds))
      : Promise.resolve([]),
  ]);
  const brandById = new Map(brands.map((b) => [b.brand.id, b]));
  const rubricById = new Map(rubrics.map((r) => [r.id, r]));
  const itemById = new Map(items.map((i) => [i.id, i]));
  const personById = new Map(people.map((p) => [p.id, p]));
  return rows.map((r) => {
    const b = brandById.get(r.brandId)!;
    const role = effectiveProjectRole(actor, { id: b.brand.projectId, visibility: b.visibility as 'workspace' | 'private' });
    const member = role === 'member' || role === 'admin';
    const rubric = r.rubricId ? rubricById.get(r.rubricId) : undefined;
    const item = r.contentItemId ? itemById.get(r.contentItemId) : undefined;
    return {
      id: r.id,
      brand: { id: b.brand.id, name: b.brand.name, color: b.brand.color, projectId: b.brand.projectId },
      rubric: rubric ? { id: rubric.id, name: rubric.name, color: rubric.color, archived: !!rubric.archivedAt } : null,
      topic: r.topic,
      description: r.description,
      sourceUrl: r.sourceUrl,
      priority: r.priority as ContentIdeaPriority,
      status: r.status as ContentIdeaStatus,
      proposedBy: r.proposedBy ? (personById.get(r.proposedBy) ?? { id: r.proposedBy, name: '', actorType: 'user' }) : null,
      contentItem: item ? { id: item.id, status: item.status as ContentItemStatus, topic: item.topic, publishAt: iso(item.publishAt) } : null,
      createdBy: r.createdBy,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
      version: r.version,
      access: {
        edit: member && !isGuest(actor),
        delete: !isGuest(actor) && (role === 'admin' || (member && r.createdBy === actor.userId)),
      },
    };
  });
}

async function ideaView(actor: Actor, row: IdeaRow): Promise<ContentIdeaView> {
  return (await ideaViews(actor, [row]))[0]!;
}

/** `%` and `_` in what the reader typed are letters, not wildcards. */
const likeText = (q: string) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** High first, then the newest. */
const PRIORITY_RANK = sql`case ${contentIdeas.priority} when 'high' then 0 when 'medium' then 1 else 2 end`;

export async function listIdeas(actor: Actor, q: z.infer<typeof contentIdeaListQuerySchema>): Promise<ContentIdeaView[]> {
  // A guest sees no ideas at all, on any brand.
  if (isGuest(actor)) return [];
  let brandIds = (await visibleBrands(actor)).map((b) => b.id);
  if (q.brandId) brandIds = brandIds.filter((id) => id === q.brandId);
  if (!brandIds.length) return [];
  const conds: (SQL | undefined)[] = [inArray(contentIdeas.brandId, brandIds), isNull(contentIdeas.deletedAt)];
  if (q.rubricId) conds.push(eq(contentIdeas.rubricId, q.rubricId));
  if (q.status?.length) conds.push(inArray(contentIdeas.status, q.status));
  if (q.priority?.length) conds.push(inArray(contentIdeas.priority, q.priority));
  if (q.proposedBy) conds.push(eq(contentIdeas.proposedBy, q.proposedBy));
  if (q.q) {
    const like = likeText(q.q);
    conds.push(or(sql`${contentIdeas.topic} ilike ${like}`, sql`${contentIdeas.description} ilike ${like}`));
  }
  const { db } = getDb();
  const rows = await db.select().from(contentIdeas).where(and(...conds))
    .orderBy(PRIORITY_RANK, desc(contentIdeas.createdAt), desc(contentIdeas.id))
    .limit(q.limit);
  return ideaViews(actor, rows);
}

export async function getIdea(actor: Actor, id: string): Promise<ContentIdeaView> {
  const { idea } = await assertIdea(actor, id, 'viewer');
  return ideaView(actor, idea);
}

/** Whoever proposed it opens the brand's project: a person or an agent who works on it. */
async function checkProposer(projectId: string, userId: string): Promise<void> {
  if (!(await userCanOpenProject(userId, projectId))) {
    throw err.domain('Whoever proposed the idea must be able to open this brand\'s project', { field: 'proposedBy' });
  }
}

export async function createIdea(actor: Actor, input: z.infer<typeof contentIdeaInputSchema>): Promise<ContentIdeaView> {
  const brand = await assertBrand(actor, input.brandId, 'member');
  assertNotGuest(actor);
  if (input.rubricId) await checkRubric(brand.id, input.rubricId);
  const proposedBy = input.proposedBy === undefined ? actor.userId : input.proposedBy;
  if (proposedBy && proposedBy !== actor.userId) await checkProposer(brand.projectId, proposedBy);
  const { db } = getDb();
  const id = ulid();
  const row = await db.transaction(async (tx) => {
    const [created] = await tx.insert(contentIdeas).values({
      id, brandId: brand.id, rubricId: input.rubricId ?? null, topic: input.topic, description: input.description ?? '',
      sourceUrl: input.sourceUrl ?? null, priority: input.priority, proposedBy, status: 'new', createdBy: actor.userId,
    }).returning();
    // The trail names fields, never the idea's words: it is working material.
    await writeActivity(tx, {
      entityType: 'content_idea', entityId: id, action: 'created',
      after: { brandId: brand.id, rubricId: input.rubricId ?? null, priority: input.priority },
      actorId: actor.userId, actorType: actor.actorType,
    });
    return created!;
  });
  return ideaView(actor, row);
}

export async function updateIdea(actor: Actor, id: string, input: z.infer<typeof contentIdeaPatchSchema>): Promise<ContentIdeaView> {
  const { idea: before, brand } = await assertIdea(actor, id, 'member');
  assertVersion(before, input.version, await ideaView(actor, before));
  const patch: Partial<IdeaRow> = {};
  if (input.topic !== undefined && input.topic !== before.topic) patch.topic = input.topic;
  if (input.description !== undefined && input.description !== before.description) patch.description = input.description;
  if (input.sourceUrl !== undefined && input.sourceUrl !== before.sourceUrl) patch.sourceUrl = input.sourceUrl;
  if (input.priority !== undefined && input.priority !== before.priority) patch.priority = input.priority;
  if (input.rubricId !== undefined && input.rubricId !== before.rubricId) {
    if (input.rubricId) await checkRubric(before.brandId, input.rubricId);
    patch.rubricId = input.rubricId;
  }
  if (input.proposedBy !== undefined && input.proposedBy !== before.proposedBy) {
    if (input.proposedBy) await checkProposer(brand.projectId, input.proposedBy);
    patch.proposedBy = input.proposedBy;
  }
  if (input.status !== undefined && input.status !== before.status) {
    if (before.status === 'taken') {
      // It is a publication now; only once that publication is gone does it go back.
      const { db } = getDb();
      const [item] = before.contentItemId
        ? await db.select({ id: contentItems.id }).from(contentItems).where(and(eq(contentItems.id, before.contentItemId), isNull(contentItems.deletedAt)))
        : [];
      if (item) {
        throw err.domain('This idea became a publication: change the publication instead, or delete it to put the idea back in the bank', { field: 'status', contentItemId: item.id });
      }
      patch.contentItemId = null;
    }
    patch.status = input.status;
  }
  if (!Object.keys(patch).length) return ideaView(actor, before);
  const { db } = getDb();
  let updated: IdeaRow;
  try {
    updated = await db.transaction(async (tx) => {
      const [row] = await tx.update(contentIdeas).set({ ...patch, updatedAt: new Date() })
        .where(and(eq(contentIdeas.id, id), eq(contentIdeas.version, before.version), isNull(contentIdeas.deletedAt)))
        .returning();
      const done = assertUpdated(row, null);
      const fields = Object.keys(patch).filter((f) => f !== 'topic' && f !== 'description');
      await writeActivity(tx, {
        entityType: 'content_idea', entityId: id, action: 'updated',
        before: Object.fromEntries(fields.map((f) => [f, (before as Record<string, unknown>)[f]])),
        after: Object.fromEntries(fields.map((f) => [f, (done as Record<string, unknown>)[f]])),
        diff: { fields: Object.keys(patch) },
        actorId: actor.userId, actorType: actor.actorType,
      });
      return done;
    });
  } catch (e) {
    if ((e as { code?: string }).code === 'version_conflict') throw err.conflict('The record was modified by someone else', await ideaView(actor, before));
    throw e;
  }
  return ideaView(actor, updated);
}

/** Deleting an idea needs project admin, or being the one who created it. */
export async function deleteIdea(actor: Actor, id: string, version: number): Promise<void> {
  const { idea, role } = await assertIdea(actor, id, 'viewer');
  assertVersion(idea, version, await ideaView(actor, idea));
  const own = idea.createdBy === actor.userId && role !== 'viewer';
  if (role !== 'admin' && !own) throw err.forbidden('Deleting an idea needs project admin, or being the one who added it.');
  const { db } = getDb();
  await db.transaction(async (tx) => {
    const [row] = await tx.update(contentIdeas).set({ deletedAt: new Date() })
      .where(and(eq(contentIdeas.id, id), eq(contentIdeas.version, idea.version), isNull(contentIdeas.deletedAt)))
      .returning({ id: contentIdeas.id });
    assertUpdated(row, null);
    await writeActivity(tx, {
      entityType: 'content_idea', entityId: id, action: 'deleted',
      before: { status: idea.status }, actorId: actor.userId, actorType: actor.actorType,
    });
  });
}

/** The publication an idea became, and the idea now taken. */
export interface IdeaToContentResult {
  idea: ContentIdeaView;
  item: ContentItemView;
}

/**
 * Make a publication of an idea (R16): its topic, rubric and source go over,
 * and its description becomes the starting text. The publication is written
 * by insertItem, so the account, rubric and every other rule of a new
 * publication hold; in the same transaction the idea is marked taken and
 * points at the publication, and the publication at the idea.
 */
export async function ideaToContent(actor: Actor, id: string, input: z.infer<typeof contentIdeaToContentSchema>): Promise<IdeaToContentResult> {
  const { idea, brand } = await assertIdea(actor, id, 'member');
  assertVersion(idea, input.version, await ideaView(actor, idea));
  if (idea.status === 'taken') {
    throw err.domain('This idea already became a publication', { contentItemId: idea.contentItemId });
  }
  if (idea.status === 'dropped') throw err.domain('This idea was dropped: move it back to new first', { field: 'status' });
  const account = await pickAccount(brand, input.accountId);
  const description = idea.description.trim();
  let created;
  try {
    created = await insertItem(actor, brand, account, {
      status: input.status, type: 'post', publishAt: input.publishAt ? new Date(input.publishAt) : null,
      topic: idea.topic, mediaNote: null, blocker: null, sources: idea.sourceUrl ? [idea.sourceUrl] : [], targetUrl: null,
      assigneeId: null, rubricId: idea.rubricId, ideaId: idea.id, externalKey: null, customFields: {}, siblingOf: null,
      parts: description ? [{ body: idea.description }] : [],
    }, { action: 'created', diff: { fromIdea: idea.id } }, async (tx, row) => {
      // Still new, and still the version read: a second click, or an edit
      // meanwhile, leaves no second publication behind.
      const [taken] = await tx.update(contentIdeas).set({ status: 'taken', contentItemId: row.id, updatedAt: new Date() })
        .where(and(
          eq(contentIdeas.id, idea.id), eq(contentIdeas.version, idea.version), eq(contentIdeas.status, 'new'), isNull(contentIdeas.deletedAt),
        ))
        .returning({ id: contentIdeas.id });
      assertUpdated(taken, null);
      await writeActivity(tx, {
        entityType: 'content_idea', entityId: idea.id, action: 'taken',
        before: { status: idea.status }, after: { status: 'taken', contentItemId: row.id },
        actorId: actor.userId, actorType: actor.actorType,
      });
    });
  } catch (e) {
    if ((e as { code?: string }).code === 'version_conflict') {
      const { idea: now } = await assertIdea(actor, id, 'viewer');
      throw err.conflict('The idea was changed meanwhile, or already became a publication', await ideaView(actor, now));
    }
    throw e;
  }
  const { idea: after } = await assertIdea(actor, id, 'viewer');
  return { idea: await ideaView(actor, after), item: created };
}

/** The account named, or the brand's only active one. */
async function pickAccount(brand: BrandRow, accountId: string | undefined) {
  if (accountId) {
    const account = await loadAccount(accountId);
    if (account.brandId !== brand.id) throw err.domain('The account is not one of this brand\'s', { field: 'accountId' });
    return account;
  }
  const { db } = getDb();
  const live = await db.select().from(contentAccounts)
    .where(and(eq(contentAccounts.brandId, brand.id), isNull(contentAccounts.archivedAt)))
    .orderBy(asc(contentAccounts.position), asc(contentAccounts.createdAt));
  if (live.length === 1) return live[0]!;
  const accounts = live.map((a) => ({ id: a.id, handle: a.handle }));
  throw err.domain(
    live.length
      ? `${brand.name} has ${live.length} active accounts: name the one the publication goes out from`
      : `${brand.name} has no active account: add one on the brand card first`,
    { field: 'accountId', accounts },
  );
}

/* ─────────────────────────────── Rubric balance (R17) ─────────────────────────────── */

export interface RubricBalanceRow {
  id: string;
  name: string;
  color: string;
  /** Percent; null when the rubric has no target. */
  targetShare: number | null;
  count: number;
  /** Percent of the publications counted, one decimal; null when none were. */
  share: number | null;
  /** share − target, in percentage points, one decimal; null without a target or publications. */
  drift: number | null;
  /** |drift| above the workspace threshold. */
  drifting: boolean;
}

export interface RubricBalance {
  brand: { id: string; name: string; color: string };
  from: string;
  to: string;
  /** The workspace's drift threshold, in percentage points. */
  threshold: number;
  /** The statuses counted: published and planned (a paused one by the status it left). */
  statuses: readonly ContentItemStatus[];
  /** Publications counted in the window. */
  total: number;
  /** The live rubrics' targets added up; they need not make 100 (R4). */
  targetSum: number;
  rubrics: RubricBalanceRow[];
  /** Publications in a rubric archived since: counted in the total, shown on their own. */
  archivedRubrics: { count: number; share: number | null };
  /** Publications with no rubric yet (a draft may have none). */
  withoutRubric: {
    count: number;
    share: number | null;
    items: Array<{ id: string; topic: string; status: ContentItemStatus; publishAt: string | null; account: string }>;
  };
}

/** One decimal, halves away from zero, so +x and −x round alike. */
const round1 = (x: number) => (Math.sign(x) * Math.round(Math.abs(x) * 10)) / 10 || 0;

/**
 * The balance maths, apart from the database: each live rubric's count and
 * share of the total, and its drift from the target. A rubric with no target
 * never drifts; neither does anything in a window with nothing counted.
 */
export function balanceRows(
  rubrics: Array<{ id: string; name: string; color: string; targetShare: number | null }>,
  counts: Map<string, number>,
  total: number,
  threshold: number,
): RubricBalanceRow[] {
  return rubrics.map((r) => {
    const count = counts.get(r.id) ?? 0;
    const measured = total > 0 && r.targetShare !== null;
    // In whole numbers, scaled by the total: share − target is
    // (100·count − target·total) / total points, and comparing it with the
    // threshold that way leaves no float error at the edge (7 of 25 against
    // 18% is exactly 10 points, not 10.000000000000004).
    const gap = measured ? 100 * count - r.targetShare! * total : null;
    return {
      id: r.id, name: r.name, color: r.color, targetShare: r.targetShare, count,
      share: total ? round1((100 * count) / total) : null,
      drift: gap === null ? null : round1(gap / total),
      drifting: gap !== null && Math.abs(gap) > threshold * total,
    };
  });
}

export async function workspaceDriftThreshold(): Promise<number> {
  const { db } = getDb();
  const [ws] = await db.select({ pp: schema.workspaceSettings.contentRubricDriftPp }).from(schema.workspaceSettings).limit(1);
  return ws?.pp ?? CONTENT_RUBRIC_DRIFT_PP_DEFAULT;
}

/** The brand's rubric balance for publications planned from `from` (inclusive) to `to` (exclusive). */
export async function rubricBalance(actor: Actor, brandId: string, q: z.infer<typeof contentRubricBalanceQuerySchema>): Promise<RubricBalance> {
  const brand = await assertBrand(actor, brandId, 'viewer');
  assertNotGuest(actor, 'the rubric balance');
  const from = new Date(q.from);
  const to = new Date(q.to);
  const counted = [...CONTENT_BALANCE_STATUSES];
  const { db } = getDb();
  const [rubrics, items, threshold] = await Promise.all([
    db.select().from(contentRubrics).where(eq(contentRubrics.brandId, brand.id))
      .orderBy(asc(contentRubrics.position), asc(contentRubrics.name)),
    db.select({
      id: contentItems.id, topic: contentItems.topic, status: contentItems.status, publishAt: contentItems.publishAt,
      rubricId: contentItems.rubricId, handle: contentAccounts.handle,
    })
      .from(contentItems)
      .innerJoin(contentAccounts, eq(contentAccounts.id, contentItems.accountId))
      .where(and(
        eq(contentItems.brandId, brand.id), isNull(contentItems.deletedAt),
        gte(contentItems.publishAt, from), lt(contentItems.publishAt, to),
        or(inArray(contentItems.status, counted), and(eq(contentItems.status, 'paused'), inArray(contentItems.pausedFrom, counted))),
      ))
      .orderBy(asc(contentItems.publishAt), asc(contentItems.id)),
    workspaceDriftThreshold(),
  ]);
  const live = rubrics.filter((r) => !r.archivedAt);
  const liveIds = new Set(live.map((r) => r.id));
  const counts = new Map<string, number>();
  let archived = 0;
  const without: typeof items = [];
  for (const i of items) {
    if (!i.rubricId) without.push(i);
    else if (liveIds.has(i.rubricId)) counts.set(i.rubricId, (counts.get(i.rubricId) ?? 0) + 1);
    else archived += 1;
  }
  const total = items.length;
  const shareOf = (n: number) => (total ? round1((n / total) * 100) : null);
  return {
    brand: { id: brand.id, name: brand.name, color: brand.color },
    from: from.toISOString(),
    to: to.toISOString(),
    threshold,
    statuses: CONTENT_BALANCE_STATUSES,
    total,
    targetSum: live.reduce((sum, r) => sum + (r.targetShare ?? 0), 0),
    rubrics: balanceRows(live, counts, total, threshold),
    archivedRubrics: { count: archived, share: shareOf(archived) },
    withoutRubric: {
      count: without.length,
      share: shareOf(without.length),
      items: without.slice(0, 50).map((i) => ({
        id: i.id, topic: i.topic, status: i.status as ContentItemStatus, publishAt: iso(i.publishAt), account: i.handle,
      })),
    },
  };
}

