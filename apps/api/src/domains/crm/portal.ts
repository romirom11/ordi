/**
 * The client portal as its team sees it (PRD §11.8; plan 2026-12-24-005, U6):
 * whether it is on, what the page shows, until when, and the note for the
 * client on a project. The page itself is domains/public/client-page.
 */
import { getDb, schema, eq, and, asc, desc, inArray, isNull } from '@ordi/db';
import { ulid } from 'ulid';
import type { ClientNoteView, ClientPage, ClientPortalChange, ClientPortalView, DocLanguage } from '@ordi/shared';
import type { Actor } from '../../context';
import { env } from '../../env';
import { accessibleProjectIds, assertProject, effectiveProjectRole, isGuest } from '../../core/access';
import { writeActivity } from '../../core/activity';
import { hasPerm } from '../../core/rbac';
import { err } from '../../lib/errors';
import { liveReviewLinks } from '../content/review-links';
import { clientPage, invoiceForClient, portalEnded, portalSettings, projectOnPage, quoteForClient } from '../public/client-page';
import { workCalendar } from '../suggestions/calendar';

const { clientPortals, clientPortalProjects, companies, invoices, projects, quotes } = schema;

type Tx = Parameters<Parameters<ReturnType<typeof getDb>['db']['transaction']>[0]>[0];

const COMPANY = { id: companies.id, name: companies.name, portalToken: companies.portalToken, portalEnabled: companies.portalEnabled };

async function loadPortal(companyId: string) {
  const { db } = getDb();
  const [company] = await db.select(COMPANY).from(companies).where(and(eq(companies.id, companyId), isNull(companies.deletedAt)));
  if (!company) throw err.notFound('Company not found');
  const [row] = await db.select().from(clientPortals).where(eq(clientPortals.companyId, companyId));
  const { today } = await workCalendar(db, new Date());
  return { company, row, today, settings: portalSettings(row) };
}

/** Posts open through links that approve them, which only members of their project hold and no read-only token does (content/review-links). */
const mayApprovePosts = (actor: Actor, projectIds: readonly string[]): boolean => !actor.readOnly
  && projectIds.every((id) => ['admin', 'member'].includes(effectiveProjectRole(actor, { id, visibility: 'workspace' }) ?? ''));

export async function readClientPortal(actor: Actor, companyId: string): Promise<ClientPortalView> {
  const { company, row, today, settings } = await loadPortal(companyId);
  const { db } = getDb();
  const open = new Set(await accessibleProjectIds(actor));
  const [all, onPage] = await Promise.all([
    db.select({ id: projects.id, name: projects.name, key: projects.key, visibility: projects.visibility }).from(projects)
      .where(and(eq(projects.companyId, companyId), isNull(projects.deletedAt))).orderBy(asc(projects.name), asc(projects.id)),
    shownProjects(companyId),
  ]);
  const without = settings.sections.includes('content') && !isGuest(actor) ? (await liveReviewLinks(onPage.filter((id) => open.has(id)))).without : [];
  const otherProjectsShown = onPage.filter((id) => !open.has(id)).length;
  // The address opens the whole page, so it goes to who may open all of that themselves.
  const token = otherProjectsShown || (settings.sections.includes('content') && !mayApprovePosts(actor, onPage)) ? null : company.portalToken;
  return {
    portalToken: token, portalEnabled: company.portalEnabled, url: token && `${env.appUrl}/portal/${token}`,
    state: !company.portalEnabled ? 'off' : portalEnded(settings.endsOn, today) ? 'ended' : 'open',
    ...settings,
    projects: all.filter((p) => open.has(p.id)).map((p) => ({ id: p.id, name: p.name, key: p.key, private: p.visibility !== 'workspace', shown: onPage.includes(p.id) })),
    otherProjectsShown,
    lastOpenedAt: row?.lastOpenedAt?.toISOString() ?? null,
    postsWithoutLink: without.map(({ brand, posts }) => ({ brand, posts })),
  };
}

async function shownProjects(companyId: string): Promise<string[]> {
  const rows = await getDb().db.select({ id: projects.id }).from(clientPortalProjects).innerJoin(projects, projectOnPage)
    .where(eq(clientPortalProjects.companyId, companyId));
  return rows.map((r) => r.id);
}

/** What the client would see now, also while the portal is off. Opens nothing, and leaves out projects this person may not open. */
export async function previewClientPage(actor: Actor, companyId: string): Promise<ClientPage> {
  const { company, settings } = await loadPortal(companyId);
  return clientPage({ id: company.id, name: company.name, settings }, { projectIds: new Set(await accessibleProjectIds(actor)) });
}

const inAYear = (today: string): string => {
  const d = new Date(`${today}T00:00:00Z`);
  d.setUTCFullYear(d.getUTCFullYear() + 1);
  return d.toISOString().slice(0, 10);
};

/** The language the client already gets documents in. */
async function documentLanguage(tx: Tx, companyId: string): Promise<DocLanguage | null> {
  const [i] = await tx.select({ language: invoices.language, day: invoices.issueDate }).from(invoices)
    .where(and(eq(invoices.companyId, companyId), invoiceForClient)).orderBy(desc(invoices.issueDate)).limit(1);
  const [q] = await tx.select({ language: quotes.language, day: quotes.issueDate }).from(quotes)
    .where(and(eq(quotes.companyId, companyId), quoteForClient)).orderBy(desc(quotes.issueDate)).limit(1);
  return ((i && q ? (i.day >= q.day ? i : q) : i ?? q)?.language as DocLanguage | undefined) ?? null;
}

/**
 * Changes what is given and leaves the rest. Switching off keeps the address,
 * so a client whose portal was off for a while finds it where it was; a new
 * address (`newLink`) stops every link handed out so far. A portal on since
 * before these settings keeps having no end date until somebody sets one; any
 * other link gets a year. The token itself never enters the audit diff.
 */
export async function setClientPortal(actor: Actor, companyId: string, change: ClientPortalChange & { newLink?: boolean }): Promise<ClientPortalView> {
  const { db } = getDb();
  const { today } = await workCalendar(db, new Date());
  if (change.endsOn !== undefined && change.endsOn < today) throw err.validation('The last day of the link cannot be in the past', { field: 'endsOn' });
  const open = new Set(await accessibleProjectIds(actor, { fresh: true }));

  await db.transaction(async (tx) => {
    // NO KEY UPDATE: a project moving to this client at the same moment does not wait for it, nor this for the project.
    const [company] = await tx.select(COMPANY).from(companies)
      .where(and(eq(companies.id, companyId), isNull(companies.deletedAt))).for('no key update');
    if (!company) throw err.notFound('Company not found');
    const [row] = await tx.select().from(clientPortals).where(eq(clientPortals.companyId, companyId)).for('update');
    const before = portalSettings(row);

    const newLink = !!change.newLink || !company.portalToken;
    const enabled = change.enabled ?? company.portalEnabled;
    const isNew = !row && !company.portalEnabled;
    let endsOn = change.endsOn ?? before.endsOn;
    if (change.endsOn === undefined) {
      const needsEnd = isNew || (newLink && endsOn === null);
      const startsAgain = (newLink || (enabled && !company.portalEnabled)) && portalEnded(endsOn, today);
      if (needsEnd || startsAgain) endsOn = inAYear(today);
    }
    const after = {
      sections: change.sections ? portalSettings({ sections: change.sections, language: null, endsOn: null }).sections : before.sections,
      language: change.language !== undefined ? change.language : isNew ? await documentLanguage(tx, companyId) : before.language,
      endsOn,
    };

    if (newLink || enabled !== company.portalEnabled) {
      await tx.update(companies).set({ portalEnabled: enabled, ...(newLink ? { portalToken: ulid() } : {}) }).where(eq(companies.id, companyId));
    }
    const projectsChanged = change.projectIds ? await chooseProjects(tx, actor, companyId, change.projectIds, open) : null;
    const added = after.sections.filter((s) => !before.sections.includes(s));
    if (added.some((s) => s !== 'decisions' && s !== 'invoices') || (projectsChanged && after.sections.includes('content'))) {
      const onPage = (await tx.select({ id: projects.id }).from(clientPortalProjects).innerJoin(projects, projectOnPage).where(eq(clientPortalProjects.companyId, companyId))).map((r) => r.id);
      // More of a project is shown by somebody who may see it, and its posts by somebody who may have them approved.
      if (added.length && onPage.some((id) => !open.has(id))) throw err.forbidden('The page shows projects you cannot open, so somebody who can has to show more of them');
      if (after.sections.includes('content') && !mayApprovePosts(actor, onPage)) throw err.forbidden('Showing posts needs member rights on every project the page shows: whoever opens it can approve them');
    }
    const changed = JSON.stringify(after) !== JSON.stringify(before);
    if (changed || newLink) {
      // Nobody has opened the new link yet.
      const values = { ...after, ...(newLink ? { lastOpenedAt: null } : {}) };
      await tx.insert(clientPortals).values({ companyId, ...values }).onConflictDoUpdate({ target: clientPortals.companyId, set: values });
    }

    if (!newLink && !changed && !projectsChanged && enabled === company.portalEnabled) return;
    const logged = (on: boolean, s: typeof before, projectsShown?: number) => ({
      portalEnabled: on, portalSections: s.sections, portalLanguage: s.language, portalEndsOn: s.endsOn, ...(projectsShown === undefined ? {} : { portalProjects: projectsShown }),
    });
    await writeActivity(tx, {
      entityType: 'company', entityId: companyId, action: newLink ? 'portal_token_rotated' : 'portal_updated',
      before: logged(company.portalEnabled, before, projectsChanged?.before), after: logged(enabled, after, projectsChanged?.after),
      actorId: actor.userId, actorType: actor.actorType,
    });
  });
  return readClientPortal(actor, companyId);
}

/** Brings the choice to `wanted`. A project this person may not open is not theirs to add, and stays as it is. */
async function chooseProjects(tx: Tx, actor: Actor, companyId: string, wanted: string[], open: ReadonlySet<string>) {
  const chosen = (await tx.select({ id: clientPortalProjects.projectId }).from(clientPortalProjects).where(eq(clientPortalProjects.companyId, companyId))).map((r) => r.id);
  const add = [...new Set(wanted)].filter((id) => !chosen.includes(id));
  const drop = chosen.filter((id) => open.has(id) && !wanted.includes(id));
  if (!add.length && !drop.length) return null;
  if (add.some((id) => !open.has(id))) throw err.notFound('Project not found');
  if (add.length) {
    // Held, so a project made private at this moment is either seen as such or drops its choice (updateProject).
    const rows = await tx.select({ id: projects.id, name: projects.name, companyId: projects.companyId, visibility: projects.visibility })
      .from(projects).where(and(inArray(projects.id, add), isNull(projects.deletedAt))).orderBy(asc(projects.id)).for('share');
    if (rows.length < add.length) throw err.notFound('Project not found');
    for (const p of rows) {
      if (p.companyId !== companyId) throw err.domain(`${p.name} is not a project of this client`, { code: 'project_of_another_client', projectId: p.id });
      if (p.visibility !== 'workspace') throw err.domain(`${p.name} is private, so it cannot be shown to a client`, { code: 'project_private', projectId: p.id });
    }
    const fresh = { companyId, note: null, noteAt: null };
    for (const id of add) await tx.insert(clientPortalProjects).values({ projectId: id, ...fresh }).onConflictDoUpdate({ target: clientPortalProjects.projectId, set: fresh });
  }
  if (drop.length) await tx.delete(clientPortalProjects).where(and(eq(clientPortalProjects.companyId, companyId), inArray(clientPortalProjects.projectId, drop)));
  for (const [ids, action] of [[add, 'client_page_added'], [drop, 'client_page_removed']] as const) {
    for (const id of ids) await writeActivity(tx, { entityType: 'project', entityId: id, action, actorId: actor.userId, actorType: actor.actorType });
  }
  return { before: chosen.length, after: chosen.length + add.length - drop.length };
}

/* ─────────────────────────── The note for the client ─────────────────────────── */

export async function readClientNote(actor: Actor, projectId: string): Promise<ClientNoteView> {
  const access = await assertProject(actor, projectId, 'viewer');
  // A client who works in ordi as a guest is not told about the team's side of their page.
  if (isGuest(actor)) return { shown: false, note: null, noteShown: false, canWrite: false, settingsOf: null };
  const { db } = getDb();
  const [row] = await db.select({
    note: clientPortalProjects.note, noteAt: clientPortalProjects.noteAt, leadId: projects.leadId, companyId: companies.id,
    set: clientPortals.companyId, sections: clientPortals.sections, language: clientPortals.language, endsOn: clientPortals.endsOn,
  }).from(clientPortalProjects).innerJoin(projects, projectOnPage)
    .innerJoin(companies, and(eq(companies.id, clientPortalProjects.companyId), eq(companies.portalEnabled, true), isNull(companies.deletedAt)))
    .leftJoin(clientPortals, eq(clientPortals.companyId, companies.id))
    .where(eq(clientPortalProjects.projectId, projectId));
  const settings = row && portalSettings(row.set ? { sections: row.sections, language: row.language, endsOn: row.endsOn } : null);
  const shown = !!settings && !portalEnded(settings.endsOn, (await workCalendar(db, new Date())).today)
    && settings.sections.some((s) => s === 'status' || s === 'milestones' || s === 'hours');
  if (!row || !settings || !shown) return { shown: false, note: null, noteShown: false, canWrite: false, settingsOf: null };
  // Its admins, and its lead whatever their role in it, as with the scope.
  const runsIt = effectiveProjectRole(actor, access) === 'admin' || (!!row.leadId && row.leadId === (actor.ownerUserId ?? actor.userId));
  const noteShown = settings.sections.includes('status');
  return {
    shown,
    note: row.note && row.noteAt ? { text: row.note, at: row.noteAt.toISOString() } : null,
    noteShown,
    canWrite: runsIt && !actor.readOnly && noteShown,
    settingsOf: hasPerm(actor, 'crm.read') && hasPerm(actor, 'finance.read') ? row.companyId : null,
  };
}

/** Writes the note the client reads beside the project's status; null or nothing removes it. */
export async function writeClientNote(actor: Actor, projectId: string, note: string | null): Promise<ClientNoteView> {
  const now = await readClientNote(actor, projectId);
  if (!now.shown) throw err.domain('This project is not on a client\'s page now, so there is nobody to read a note', { code: 'not_shown_to_client' });
  if (!now.canWrite) throw err.forbidden('The note for the client is written by the project\'s lead or its admins, while the page shows the project\'s status');
  const text = note || null;
  await getDb().db.transaction(async (tx) => {
    const [before] = await tx.select({ note: clientPortalProjects.note }).from(clientPortalProjects).where(eq(clientPortalProjects.projectId, projectId)).for('update');
    if (!before || before.note === text) return;
    await tx.update(clientPortalProjects).set({ note: text, noteAt: text ? new Date() : null }).where(eq(clientPortalProjects.projectId, projectId));
    await writeActivity(tx, {
      entityType: 'project', entityId: projectId, action: text ? 'client_note_set' : 'client_note_removed',
      before: { clientNote: before.note }, after: { clientNote: text }, actorId: actor.userId, actorType: actor.actorType,
    });
  });
  return readClientNote(actor, projectId);
}
