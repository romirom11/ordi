/**
 * Who may reach content (plan 2026-11-30-001, KD3). A brand belongs to a
 * project, and everything under the brand answers to that project: the
 * same 404-for-invisible, 403-for-too-low split as tasks (assertProject).
 *
 * Two narrowings on top of the project role:
 * - A guest (a role without projects.read: a client or contractor who sees
 *   only the projects they were added to) reads a brand's name, colour and
 *   accounts, never the card – positioning, bans, number rules and facts are
 *   the agency's working notes.
 * - A guest, who cannot read the card, cannot write it either: not the
 *   brand, its accounts or its rubrics.
 *
 * An agent works here as a person with the same project role does (KD8,
 * revised 2026-12-01): it creates, edits and deletes brands, accounts and
 * rubrics under the same project-rank checks, and its writes are logged with
 * it as the actor. It reviews the same way too (KD6, revised): approving and
 * returning a publication take the project access a person's review takes.
 */
import { getDb, schema, eq, and, or, asc, isNull, inArray, type SQL } from '@ordi/db';
import { contentItemVisibleToGuest, projectAccessRank } from '@ordi/shared';
import type { Actor } from '../../context';
import { assertProjectRank, effectiveProjectRole, isGuest, userCanOpenProject } from '../../core/access';
import { loadRolePermissions } from '../../core/rbac';
import { err } from '../../lib/errors';
import { moduleEnabled } from '../../core/modules';

export type BrandRow = typeof schema.contentBrands.$inferSelect;
export type ItemRow = typeof schema.contentItems.$inferSelect;
type ProjectRole = 'viewer' | 'member' | 'admin';

export { isGuest };

/**
 * Who writes a brand, its accounts and rubrics, on top of the project role:
 * anyone, person or agent, but a guest, who cannot read the card they would
 * be changing.
 */
export function assertBrandWriter(actor: Actor): void {
  if (isGuest(actor)) {
    throw err.forbidden('A guest of the project cannot change its brands.', 'projects.read');
  }
}

/** The live brand and the actor's right to it at minRole; 404 when they cannot see its project. */
export async function assertBrand(actor: Actor, brandId: string, minRole: ProjectRole = 'viewer'): Promise<BrandRow> {
  const { db } = getDb();
  const [row] = await db
    .select({ brand: schema.contentBrands, visibility: schema.projects.visibility })
    .from(schema.contentBrands)
    .innerJoin(schema.projects, eq(schema.projects.id, schema.contentBrands.projectId))
    .where(and(eq(schema.contentBrands.id, brandId), isNull(schema.contentBrands.deletedAt), isNull(schema.projects.deletedAt)));
  if (!row) throw err.notFound('Brand not found');
  try {
    assertProjectRank(actor, { id: row.brand.projectId, visibility: row.visibility as 'workspace' | 'private' }, minRole);
  } catch (e) {
    // The project's own 404 would name the wrong thing.
    if ((e as { code?: string }).code === 'not_found') throw err.notFound('Brand not found');
    throw e;
  }
  return row.brand;
}

/**
 * Every live brand the actor can see, optionally within one project, in one
 * query: the brand, its project being live, and the actor's right to that
 * project are read together, so a brand moved or a project deleted meanwhile
 * is never listed by an earlier answer. The same rule as
 * accessibleProjectIds: a workspace project opens to projects.read (unless
 * the actor reaches projects only by membership), any project to its
 * members.
 */
export async function visibleBrands(actor: Actor, projectId?: string): Promise<BrandRow[]> {
  const open = openToActor(actor);
  if (!open) return [];
  const { contentBrands, projects } = schema;
  const rows = await getDb().db.select({ brand: contentBrands }).from(contentBrands)
    .innerJoin(projects, eq(projects.id, contentBrands.projectId))
    .where(and(
      isNull(contentBrands.deletedAt), isNull(projects.deletedAt), open,
      projectId ? eq(contentBrands.projectId, projectId) : undefined,
    ))
    .orderBy(asc(contentBrands.position), asc(contentBrands.name));
  return rows.map((r) => r.brand);
}

/** The projects whose brands the actor sees, as a condition on `projects`; undefined when there are none. */
function openToActor(actor: Actor): SQL | undefined {
  const { projects } = schema;
  const memberIds = [...actor.access.projectMemberships.keys()];
  const byMembership = memberIds.length ? inArray(projects.id, memberIds) : undefined;
  return actor.access.permissions.has('projects.read') && !actor.access.membershipOnlyProjects
    ? or(eq(projects.visibility, 'workspace'), byMembership)
    : byMembership;
}

/** A member of the brand's project or above: who reviews its publications and comments on them, a guest of the project too (KD6). */
export const isProjectMember = (role: ProjectRole | null): boolean => role === 'member' || role === 'admin';

/** A visible brand as a count needs it: whose it is and the actor's role there, without its card. */
export interface BrandRole {
  id: string;
  projectId: string;
  role: ProjectRole | null;
}

/** The brands visibleBrands lists, each with the role the actor holds on its project. */
export async function visibleBrandRoles(actor: Actor): Promise<BrandRole[]> {
  const open = openToActor(actor);
  if (!open) return [];
  const { contentBrands, projects } = schema;
  const rows = await getDb().db.select({ id: contentBrands.id, projectId: contentBrands.projectId, visibility: projects.visibility }).from(contentBrands)
    .innerJoin(projects, eq(projects.id, contentBrands.projectId))
    .where(and(isNull(contentBrands.deletedAt), isNull(projects.deletedAt), open));
  return rows.map((r) => ({
    id: r.id, projectId: r.projectId,
    role: effectiveProjectRole(actor, { id: r.projectId, visibility: r.visibility as 'workspace' | 'private' }),
  }));
}

/* ─────────────────────────────── Publications (U2) ─────────────────────────────── */

export interface ItemAccess {
  item: ItemRow;
  brand: BrandRow;
  /** The actor's role on the brand's project. */
  role: ProjectRole;
}

const ITEM_NOT_FOUND = 'Publication not found';

/**
 * A live publication and the actor's right to it (KD3). Every read path –
 * list, card, versions, comments, activity – and every write starts here:
 * - its brand's project decides, 404 for someone who cannot open it;
 * - a guest of that project sees a publication only from review on
 *   (contentItemVisibleToGuest), and is told an idea or a draft is not there;
 * - below minRole on a publication they can see: 403.
 */
export async function assertItem(actor: Actor, itemId: string, minRole: ProjectRole = 'viewer'): Promise<ItemAccess> {
  const { db } = getDb();
  const [row] = await db
    .select({ item: schema.contentItems, brand: schema.contentBrands, visibility: schema.projects.visibility })
    .from(schema.contentItems)
    .innerJoin(schema.contentBrands, eq(schema.contentBrands.id, schema.contentItems.brandId))
    .innerJoin(schema.projects, eq(schema.projects.id, schema.contentBrands.projectId))
    .where(and(
      eq(schema.contentItems.id, itemId), isNull(schema.contentItems.deletedAt),
      isNull(schema.contentBrands.deletedAt), isNull(schema.projects.deletedAt),
    ));
  if (!row) throw err.notFound(ITEM_NOT_FOUND);
  const project = { id: row.brand.projectId, visibility: row.visibility as 'workspace' | 'private' };
  try {
    assertProjectRank(actor, project, 'viewer');
  } catch (e) {
    if ((e as { code?: string }).code === 'not_found') throw err.notFound(ITEM_NOT_FOUND);
    throw e;
  }
  if (isGuest(actor) && !contentItemVisibleToGuest(row.item.status, row.item.pausedFrom)) throw err.notFound(ITEM_NOT_FOUND);
  if (minRole !== 'viewer') assertProjectRank(actor, project, minRole);
  return { item: row.item, brand: row.brand, role: effectiveProjectRole(actor, project) ?? 'viewer' };
}

/**
 * Writing a publication – its text, time, account, status up to review – is
 * for the people and agents who work on the brand's project. A guest reviews
 * (approves, returns, comments) but does not edit.
 */
export function assertItemWriter(actor: Actor): void {
  if (isGuest(actor)) {
    throw err.forbidden('A guest of the project reviews publications but does not edit them.', 'projects.read');
  }
}

/**
 * Whether a given person may see a publication now, by assertItem's rule:
 * checked before telling them about it, so a mention or a return never
 * names a draft to a guest, or anything to someone off the project.
 */
export async function userCanSeeContentItem(userId: string, itemId: string): Promise<boolean> {
  const { db } = getDb();
  const [row] = await db
    .select({ status: schema.contentItems.status, pausedFrom: schema.contentItems.pausedFrom, projectId: schema.contentBrands.projectId })
    .from(schema.contentItems)
    .innerJoin(schema.contentBrands, eq(schema.contentBrands.id, schema.contentItems.brandId))
    .where(and(eq(schema.contentItems.id, itemId), isNull(schema.contentItems.deletedAt), isNull(schema.contentBrands.deletedAt)));
  if (!row || !(await userCanOpenProject(userId, row.projectId))) return false;
  if (contentItemVisibleToGuest(row.status, row.pausedFrom)) return true;
  const [user] = await db.select({ roleId: schema.users.roleId }).from(schema.users).where(eq(schema.users.id, userId));
  return !!user && (await loadRolePermissions(user.roleId)).has('projects.read');
}

/**
 * Whether a given person may write the publications of a project now – mark
 * one published among it – by the rule of assertItem with assertItemWriter:
 * a member of the project, and not a guest. Agents are not people: no.
 */
export async function userWritesContent(userId: string, projectId: string): Promise<boolean> {
  return (await contentWriters([{ userId, projectId }])).has(writerKey(userId, projectId));
}

export const writerKey = (userId: string, projectId: string): string => `${userId}:${projectId}`;

/**
 * userWritesContent for many people and projects at once: of these pairs, the
 * ones (writerKey) where the person may write the project's publications.
 * Four queries however many pairs: the people, the projects, what their roles
 * permit and their memberships of these projects.
 */
export async function contentWriters(pairs: ReadonlyArray<{ userId: string; projectId: string }>): Promise<Set<string>> {
  const writers = new Set<string>();
  if (!pairs.length) return writers;
  const { db } = getDb();
  const userIds = [...new Set(pairs.map((p) => p.userId))];
  const projectIds = [...new Set(pairs.map((p) => p.projectId))];
  const [people, live] = await Promise.all([
    db.select({ id: schema.users.id, isActive: schema.users.isActive, actorType: schema.users.actorType, roleId: schema.users.roleId })
      .from(schema.users).where(inArray(schema.users.id, userIds)),
    db.select({ id: schema.projects.id, visibility: schema.projects.visibility }).from(schema.projects)
      .where(and(inArray(schema.projects.id, projectIds), isNull(schema.projects.deletedAt))),
  ]);
  const persons = people.filter((u) => u.isActive && u.actorType === 'user');
  if (!persons.length || !live.length) return writers;
  const [granted, memberships] = await Promise.all([
    db.select({ roleId: schema.rolePermissions.roleId, permission: schema.rolePermissions.permission }).from(schema.rolePermissions)
      .where(inArray(schema.rolePermissions.roleId, [...new Set(persons.map((u) => u.roleId))])),
    db.select({ userId: schema.projectMembers.userId, projectId: schema.projectMembers.projectId, role: schema.projectMembers.role })
      .from(schema.projectMembers)
      .where(and(inArray(schema.projectMembers.userId, persons.map((u) => u.id)), inArray(schema.projectMembers.projectId, live.map((p) => p.id)))),
  ]);
  const permissionsOf = new Map<string, Set<string>>();
  for (const g of granted) permissionsOf.set(g.roleId, (permissionsOf.get(g.roleId) ?? new Set()).add(g.permission));
  const personById = new Map(persons.map((u) => [u.id, u]));
  const projectById = new Map(live.map((p) => [p.id, p]));
  for (const { userId, projectId } of pairs) {
    const person = personById.get(userId);
    const project = projectById.get(projectId);
    const permissions = person && permissionsOf.get(person.roleId);
    if (!person || !project || !permissions?.has('projects.read')) continue;
    // The person's own access, as buildAccessContext reads it, for these projects.
    const access = {
      permissions, isReadOnlyToken: false, membershipOnlyProjects: false, spaceMemberships: new Map<string, 'editor' | 'viewer'>(),
      projectMemberships: new Map(memberships.filter((m) => m.userId === userId).map((m) => [m.projectId, m.role as ProjectRole])),
    };
    if (projectAccessRank(access, { visibility: project.visibility as 'workspace' | 'private', projectId }) >= 2) writers.add(writerKey(userId, projectId));
  }
  return writers;
}

/* ─────────────────────────────── Ideas (U5) ─────────────────────────────── */

export type IdeaRow = typeof schema.contentIdeas.$inferSelect;

const IDEA_NOT_FOUND = 'Idea not found';

/**
 * The idea bank and the rubric balance are the agency's working material,
 * like the brand card: a guest of the brand's project reads neither.
 */
export function assertNotGuest(actor: Actor, what = 'the idea bank or the rubric balance'): void {
  if (isGuest(actor)) throw err.forbidden(`A guest of the project does not see ${what}.`, 'projects.read');
}

/**
 * A live idea and the actor's right to it, by its brand's project: 404 for
 * someone who cannot open that project, and for a guest of it, who is not
 * told the idea exists; 403 below minRole.
 */
export async function assertIdea(actor: Actor, ideaId: string, minRole: ProjectRole = 'viewer'): Promise<{ idea: IdeaRow; brand: BrandRow; role: ProjectRole }> {
  const { db } = getDb();
  const [row] = await db
    .select({ idea: schema.contentIdeas, brand: schema.contentBrands, visibility: schema.projects.visibility })
    .from(schema.contentIdeas)
    .innerJoin(schema.contentBrands, eq(schema.contentBrands.id, schema.contentIdeas.brandId))
    .innerJoin(schema.projects, eq(schema.projects.id, schema.contentBrands.projectId))
    .where(and(
      eq(schema.contentIdeas.id, ideaId), isNull(schema.contentIdeas.deletedAt),
      isNull(schema.contentBrands.deletedAt), isNull(schema.projects.deletedAt),
    ));
  if (!row || isGuest(actor)) throw err.notFound(IDEA_NOT_FOUND);
  const project = { id: row.brand.projectId, visibility: row.visibility as 'workspace' | 'private' };
  try {
    assertProjectRank(actor, project, 'viewer');
  } catch (e) {
    if ((e as { code?: string }).code === 'not_found') throw err.notFound(IDEA_NOT_FOUND);
    throw e;
  }
  if (minRole !== 'viewer') assertProjectRank(actor, project, minRole);
  return { idea: row.idea, brand: row.brand, role: effectiveProjectRole(actor, project) ?? 'viewer' };
}

/* ─────────────────────────────── Media library (U6) ─────────────────────────────── */

export type AssetRow = typeof schema.contentAssets.$inferSelect;

export interface AssetAccess {
  asset: AssetRow;
  brand: BrandRow;
  role: ProjectRole;
}

const ASSET_NOT_FOUND = 'Asset not found';

/**
 * A live asset of the media library and the actor's right to it. The
 * library answers to its brand's project, and a guest of that project sees
 * none of it: 404, as for a project they cannot open. What a guest does see
 * is the file a publication they can see carries (canReadAssetVersionFile).
 */
export async function assertAsset(actor: Actor, assetId: string, minRole: ProjectRole = 'viewer'): Promise<AssetAccess> {
  const { db } = getDb();
  const [row] = await db
    .select({ asset: schema.contentAssets, brand: schema.contentBrands, visibility: schema.projects.visibility })
    .from(schema.contentAssets)
    .innerJoin(schema.contentBrands, eq(schema.contentBrands.id, schema.contentAssets.brandId))
    .innerJoin(schema.projects, eq(schema.projects.id, schema.contentBrands.projectId))
    .where(and(
      eq(schema.contentAssets.id, assetId), isNull(schema.contentAssets.deletedAt),
      isNull(schema.contentBrands.deletedAt), isNull(schema.projects.deletedAt),
    ));
  if (!row || isGuest(actor)) throw err.notFound(ASSET_NOT_FOUND);
  const project = { id: row.brand.projectId, visibility: row.visibility as 'workspace' | 'private' };
  try {
    assertProjectRank(actor, project, 'viewer');
  } catch (e) {
    if ((e as { code?: string }).code === 'not_found') throw err.notFound(ASSET_NOT_FOUND);
    throw e;
  }
  if (minRole !== 'viewer') assertProjectRank(actor, project, minRole);
  return { asset: row.asset, brand: row.brand, role: effectiveProjectRole(actor, project) ?? 'viewer' };
}

/** The library is the team's: a guest of the project neither reads nor writes it. */
export function assertLibraryReader(actor: Actor): void {
  if (isGuest(actor)) {
    throw err.forbidden('A guest of a project does not see its media library; the files a publication carries show on the publication.', 'projects.read');
  }
}

/**
 * Whether the actor may open the file of this asset version (core/file-access):
 * - someone who reads the brand's project, guests aside, opens every file of
 *   its library;
 * - a guest opens a version only while a publication they can see pins it:
 *   one of that brand's, live, from review on (KD3). A draft's media, and
 *   the rest of the library, stay closed to them.
 * With the Content module turned off, nobody opens one: the file routes are
 * not the module's (core/modules), so the switch is held here.
 */
export async function canReadAssetVersionFile(actor: Actor, versionId: string): Promise<boolean> {
  if (!(await moduleEnabled('content'))) return false;
  const { db } = getDb();
  const [row] = await db
    .select({ projectId: schema.contentBrands.projectId, visibility: schema.projects.visibility, brandId: schema.contentBrands.id })
    .from(schema.contentAssetVersions)
    .innerJoin(schema.contentAssets, eq(schema.contentAssets.id, schema.contentAssetVersions.assetId))
    .innerJoin(schema.contentBrands, eq(schema.contentBrands.id, schema.contentAssets.brandId))
    .innerJoin(schema.projects, eq(schema.projects.id, schema.contentBrands.projectId))
    .where(and(eq(schema.contentAssetVersions.id, versionId), isNull(schema.contentBrands.deletedAt), isNull(schema.projects.deletedAt)));
  if (!row) return false;
  const role = effectiveProjectRole(actor, { id: row.projectId, visibility: row.visibility as 'workspace' | 'private' });
  if (!role) return false;
  if (!isGuest(actor)) return true;
  const pinned = await db
    .select({ status: schema.contentItems.status, pausedFrom: schema.contentItems.pausedFrom })
    .from(schema.contentItemAssets)
    .innerJoin(schema.contentItems, eq(schema.contentItems.id, schema.contentItemAssets.itemId))
    .where(and(
      eq(schema.contentItemAssets.assetVersionId, versionId), isNull(schema.contentItems.deletedAt),
      // Only the asset's own brand's publications: an attach keeps them one brand (item-media.ts).
      eq(schema.contentItems.brandId, row.brandId),
    ));
  return pinned.some((p) => contentItemVisibleToGuest(p.status, p.pausedFrom));
}
