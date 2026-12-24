/**
 * What was agreed (plan 2026-12-24-005, U3, R15, KD4): lines included, lines
 * not included, and how many rounds of revisions. A quote's is part of what
 * the client accepts, so quotes.ts writes it with the quote. A project's is
 * the team's to keep up to date; everybody in the project reads it.
 */
import { getDb, schema, eq, and, asc, desc, isNull, notInArray, type Database } from '@ordi/db';
import { ulid } from 'ulid';
import { scopeFromQuoteLines, type ProjectScopePatch, type ScopeInput, type ScopeLineKind } from '@ordi/shared';
import type { Actor } from '../../context';
import { assertProject, effectiveProjectRole, isGuest } from '../../core/access';
import { writeActivity } from '../../core/activity';
import { moduleEnabled } from '../../core/modules';
import { err } from '../../lib/errors';
import { agentActor } from '../agents/run-service';
import { turnRefusal } from '../assistant/settings';
import { countToDecide, recordWaitingIntake, revisionsUsed } from './requests';

const { scopes, scopeLines, quotes, quoteItems, projects, users } = schema;

export type Tx = Pick<Database, 'select' | 'insert' | 'update' | 'delete' | 'execute'>;
type Reader = Pick<Database, 'select'>;
type Owner = { projectId: string } | { quoteId: string };

export interface ScopeLine { id: string; kind: ScopeLineKind; text: string }
export interface Scope { id: string; lines: ScopeLine[]; revisions: number | null; autoCheck: boolean; version: number }

const ownedBy = (owner: Owner) => ('projectId' in owner ? eq(scopes.projectId, owner.projectId) : eq(scopes.quoteId, owner.quoteId));

export async function readScope(db: Reader, owner: Owner): Promise<Scope | null> {
  const [row] = await db.select().from(scopes).where(ownedBy(owner));
  if (!row) return null;
  const lines = await db.select({ id: scopeLines.id, kind: scopeLines.kind, text: scopeLines.text }).from(scopeLines)
    .where(eq(scopeLines.scopeId, row.id)).orderBy(asc(scopeLines.position), asc(scopeLines.id));
  return { id: row.id, lines: lines as ScopeLine[], revisions: row.revisions, autoCheck: row.autoCheck, version: row.version };
}

/** What a quote's page, PDF and form show of it. */
export async function quoteScope(quoteId: string, db: Reader = getDb().db): Promise<{ lines: ScopeLine[]; revisions: number | null } | null> {
  const scope = await readScope(db, { quoteId });
  return scope && { lines: scope.lines, revisions: scope.revisions };
}

const isEmpty = (s: ScopeInput): boolean => !s.lines.length && s.revisions === null;

/** Brings the scope to what is given, in the caller's transaction. An empty one is no scope. */
export async function saveScope(tx: Tx, owner: Owner, input: ScopeInput, by: string, autoCheck?: boolean): Promise<void> {
  if (isEmpty(input)) {
    await tx.delete(scopes).where(ownedBy(owner));
    return;
  }
  await tx.insert(scopes).values({ id: ulid(), ...owner, createdBy: by }).onConflictDoNothing();
  const [scope] = await tx.select({ id: scopes.id }).from(scopes).where(ownedBy(owner)).for('update');
  await tx.update(scopes).set({ revisions: input.revisions, ...(autoCheck === undefined ? {} : { autoCheck }) }).where(eq(scopes.id, scope!.id));

  // A line keeps its id through an edit: requests point at it.
  const known = new Set((await tx.select({ id: scopeLines.id }).from(scopeLines).where(eq(scopeLines.scopeId, scope!.id))).map((l) => l.id));
  const kept = new Set<string>();
  const rows = input.lines.map((l, i) => {
    const id = l.id && known.has(l.id) && !kept.has(l.id) ? l.id : ulid();
    kept.add(id);
    return { id, scopeId: scope!.id, kind: l.kind, text: l.text, position: (i + 1) * 1000 };
  });
  await tx.delete(scopeLines).where(and(eq(scopeLines.scopeId, scope!.id), kept.size ? notInArray(scopeLines.id, [...kept]) : undefined));
  for (const { id, ...line } of rows) {
    if (known.has(id)) await tx.update(scopeLines).set(line).where(eq(scopeLines.id, id));
    else await tx.insert(scopeLines).values({ id, ...line });
  }
}

/** The project's own copy of what its quote promised (createProject). */
export async function copyQuoteScope(tx: Tx, quoteId: string, projectId: string, by: string): Promise<void> {
  const scope = await quoteScope(quoteId, tx);
  if (scope) await saveScope(tx, { projectId }, { revisions: scope.revisions, lines: scope.lines.map(({ kind, text }) => ({ kind, text })) }, by);
}

/** Before any request of the project is locked, as decideRequest does. */
export async function lockProjectScope(tx: Tx, projectId: string): Promise<{ id: string } | null> {
  const [scope] = await tx.select({ id: scopes.id }).from(scopes).where(eq(scopes.projectId, projectId)).for('update');
  return scope ?? null;
}

/** One more line at the end, with the scope locked. */
export async function addIncludedLine(tx: Tx, scopeId: string, text: string): Promise<void> {
  const [last] = await tx.select({ position: scopeLines.position }).from(scopeLines).where(eq(scopeLines.scopeId, scopeId)).orderBy(desc(scopeLines.position)).limit(1);
  await tx.insert(scopeLines).values({ id: ulid(), scopeId, kind: 'included', text, position: (last?.position ?? 0) + 1000 });
  // Its version moves, for somebody who has the scope open.
  await tx.update(scopes).set({ updatedAt: new Date() }).where(eq(scopes.id, scopeId));
}

/* ─────────────────────────── A project's ─────────────────────────── */

async function projectOf(actor: Actor, projectId: string) {
  const access = await assertProject(actor, projectId, 'viewer');
  const [project] = await getDb().db.select({ leadId: projects.leadId, leadName: users.name }).from(projects)
    .leftJoin(users, eq(users.id, projects.leadId)).where(eq(projects.id, projectId));
  const lead = project?.leadId ? { id: project.leadId, name: project.leadName ?? '' } : null;
  // Its admins, and its lead whatever their role in it. A personal agent stands where its owner does.
  const canEdit = !isGuest(actor) && !actor.readOnly
    && (effectiveProjectRole(actor, access) === 'admin' || (!!lead && lead.id === (actor.ownerUserId ?? actor.userId)));
  return { lead, canEdit };
}

/** The project's lead, if they may have requests compared on their own turns. */
export async function comparingLead(projectId: string): Promise<Actor | null> {
  const [project] = await getDb().db.select({ leadId: projects.leadId, visibility: projects.visibility }).from(projects)
    .innerJoin(users, and(eq(users.id, projects.leadId), eq(users.isActive, true), eq(users.actorType, 'user')))
    .where(and(eq(projects.id, projectId), isNull(projects.deletedAt)));
  if (!project?.leadId) return null;
  const lead = await agentActor(project.leadId);
  const may = lead.access.permissions.has('assistant.use') && !isGuest(lead)
    && !!effectiveProjectRole(lead, { id: projectId, visibility: project.visibility as 'workspace' | 'private' });
  return may ? lead : null;
}

/** Why nothing is compared by itself now, though it is switched on; null when it is. */
async function autoWaits(projectId: string, hasLead: boolean): Promise<'assistant_off' | 'no_lead' | 'lead_cannot' | null> {
  const lead = await comparingLead(projectId);
  const refused = await turnRefusal(lead?.userId ?? '');
  if (refused?.reason === 'assistant_off' || refused?.reason === 'no_credential') return 'assistant_off';
  if (!hasLead) return 'no_lead';
  return lead && !refused ? null : 'lead_cannot';
}

/** What the scope may start from: the scope of the quote the project delivers, else that quote's lines. */
async function fromQuote(actor: Actor, projectId: string): Promise<{ number: string; scope: ScopeInput } | null> {
  if (!actor.access.permissions.has('finance.read') || !(await moduleEnabled('finance'))) return null;
  const { db } = getDb();
  const [quote] = await db.select({ id: quotes.id, number: quotes.number }).from(quotes)
    .where(and(eq(quotes.projectId, projectId), eq(quotes.kind, 'quote'), eq(quotes.status, 'accepted'), isNull(quotes.deletedAt))).orderBy(desc(quotes.acceptedAt), desc(quotes.id)).limit(1);
  if (!quote) return null;
  const own = await quoteScope(quote.id);
  if (own) return { number: quote.number, scope: { revisions: own.revisions, lines: own.lines.map(({ kind, text }) => ({ kind, text })) } };
  const items = await db.select({ description: quoteItems.description, quantity: quoteItems.quantity }).from(quoteItems)
    .where(eq(quoteItems.quoteId, quote.id)).orderBy(asc(quoteItems.position));
  const lines = scopeFromQuoteLines(items.map((i) => ({ description: i.description, quantity: Number(i.quantity) })));
  return lines.length ? { number: quote.number, scope: { revisions: null, lines } } : null;
}

/** A guest reads what was agreed and nothing of what the team makes of it. */
export async function projectScope(actor: Actor, projectId: string) {
  const { lead, canEdit } = await projectOf(actor, projectId);
  const { db } = getDb();
  const scope = await readScope(db, { projectId });
  if (isGuest(actor)) return { scope: scope && { lines: scope.lines, revisions: scope.revisions }, canEdit: false };
  return {
    scope: scope && { lines: scope.lines, revisions: scope.revisions, autoCheck: scope.autoCheck, version: scope.version, revisionsUsed: await revisionsUsed(db, projectId) },
    canEdit,
    /** Whose monthly limit a comparison that starts by itself uses. */
    lead,
    /** Whether the reader's own turn could compare now. */
    canCompare: actor.actorType === 'user' && actor.tokenScopes === null && actor.access.permissions.has('assistant.use') && !(await turnRefusal(actor.userId)),
    /** Requests that wait for a person. */
    toDecide: await countToDecide(projectId),
    ...(canEdit && scope ? { autoWaits: await autoWaits(projectId, !!lead) } : {}),
    ...(canEdit && !scope ? { fromQuote: await fromQuote(actor, projectId) } : {}),
  };
}

export async function updateProjectScope(actor: Actor, projectId: string, patch: ProjectScopePatch) {
  const { canEdit } = await projectOf(actor, projectId);
  if (!canEdit) throw err.forbidden('Only the project\'s lead and its admins change the scope', 'projects.write');
  const { db } = getDb();
  await db.transaction(async (tx) => {
    await tx.select({ id: scopes.id }).from(scopes).where(eq(scopes.projectId, projectId)).for('update');
    const before = await readScope(tx, { projectId });
    if (patch.version !== undefined && patch.version !== before?.version) throw err.conflict('The scope was changed by someone else', before);
    const next: ScopeInput = {
      lines: patch.lines ?? before?.lines ?? [],
      revisions: patch.revisions !== undefined ? patch.revisions : before?.revisions ?? null,
    };
    await saveScope(tx, { projectId }, next, actor.userId, patch.autoCheck);
    if (!before && !isEmpty(next)) await recordWaitingIntake(tx, projectId);
    await writeActivity(tx, { entityType: 'project', entityId: projectId, action: 'updated', after: { fields: ['scope'] }, actorId: actor.userId, actorType: actor.actorType });
  });
  return projectScope(actor, projectId);
}
