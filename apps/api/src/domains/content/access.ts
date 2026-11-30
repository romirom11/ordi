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
 * - The brand card is written by people. An agent's change to it reaches the
 *   API only as a proposal a person approved, which then runs as that person
 *   (agents/proposals.ts), so an agent actor is refused here outright. A
 *   guest, who cannot read the card, cannot write it either.
 */
import { getDb, schema, eq, and, or, asc, isNull, inArray } from '@ordi/db';
import type { Actor } from '../../context';
import { assertProjectRank } from '../../core/access';
import { err } from '../../lib/errors';

export type BrandRow = typeof schema.contentBrands.$inferSelect;
type ProjectRole = 'viewer' | 'member' | 'admin';

/** A guest: reaches projects only by membership, and the card is not theirs to read. */
export function isGuest(actor: Actor): boolean {
  return !actor.access.permissions.has('projects.read');
}

/**
 * Brand writes are a person's: an agent proposes, a person approves (KD8).
 * A guest writes none of it either: they cannot read the card they would
 * be changing.
 */
export function assertPerson(actor: Actor): void {
  if (actor.actorType !== 'user') {
    throw err.forbidden('A brand, its accounts and rubrics are changed by people only. An agent run that asks before irreversible actions proposes the change with update_brand, and a person approves it in ordi; otherwise tell a person what to change.');
  }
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
  const { contentBrands, projects } = schema;
  const memberIds = [...actor.access.projectMemberships.keys()];
  const byMembership = memberIds.length ? inArray(projects.id, memberIds) : undefined;
  const open = actor.access.permissions.has('projects.read') && !actor.access.membershipOnlyProjects
    ? or(eq(projects.visibility, 'workspace'), byMembership)
    : byMembership;
  if (!open) return [];
  const { db } = getDb();
  const rows = await db.select({ brand: contentBrands }).from(contentBrands)
    .innerJoin(projects, eq(projects.id, contentBrands.projectId))
    .where(and(
      isNull(contentBrands.deletedAt), isNull(projects.deletedAt), open,
      projectId ? eq(contentBrands.projectId, projectId) : undefined,
    ))
    .orderBy(asc(contentBrands.position), asc(contentBrands.name));
  return rows.map((r) => r.brand);
}
