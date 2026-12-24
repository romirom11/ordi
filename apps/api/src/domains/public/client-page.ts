/**
 * The client's page (PRD §11.8; plan 2026-12-24-005, U6): what waits for the
 * client, how their projects go, their documents.
 *
 * Whoever holds the link reads this answer, so it is put together from named
 * columns only: no `select()` of a whole row and no spread, here or in what
 * this file calls (KTD8). A new field is added to ClientPage first, and the
 * test that lists every key of the answer has to agree. Nothing is decided
 * here: every line opens its document's own page, with that page's rules.
 */
import { getDb, schema, eq, and, asc, desc, inArray, isNotNull, isNull, lt, ne, or, sql } from '@ordi/db';
import {
  CLIENT_PORTAL_DEFAULT_SECTIONS, CLIENT_PORTAL_SECTIONS, computePaidState, dayIn, quoteLineTitle, zonedInstant,
  type ClientPage, type ClientPageDay, type ClientPageProject, type ClientPortalSection, type DocLanguage,
} from '@ordi/shared';
import { err } from '../../lib/errors';
import { liveReviewLinks } from '../content/review-links';
import { questionsTo } from '../finance/decision-codes';
import { creditedByInvoice } from '../finance/service';
import { workCalendar } from '../suggestions/calendar';

const {
  activityLog, clientPortals, clientPortalProjects, companies, intakeSettings, invoices, milestones, payments, projects, quoteItems, quotes, taskStatuses, tasks, timeEntries,
  workspaceSettings,
} = schema;

/**
 * The invoices and quotes a client may open by link. A draft has a token from
 * its first minute but is not theirs to see yet: to the client it does not
 * exist, and neither does an invoice canceled before it was ever sent.
 */
export const invoiceForClient = and(
  isNull(invoices.deletedAt), ne(invoices.status, 'draft'), or(ne(invoices.status, 'canceled'), isNotNull(invoices.sentAt)),
)!;
export const quoteForClient = and(isNull(quotes.deletedAt), ne(quotes.status, 'draft'))!;

/** A chosen project is on the page only while it is this client's, open to the workspace and not deleted. */
export const projectOnPage = and(
  eq(projects.id, clientPortalProjects.projectId), eq(projects.companyId, clientPortalProjects.companyId),
  eq(projects.visibility, 'workspace'), isNull(projects.deletedAt),
)!;

export interface PortalSettings { sections: ClientPortalSection[]; language: DocLanguage | null; endsOn: string | null }

/** With no row of its own a portal is one from before these settings. */
export function portalSettings(row: Pick<typeof clientPortals.$inferSelect, 'sections' | 'language' | 'endsOn'> | null | undefined): PortalSettings {
  const chosen = row ? row.sections as string[] : CLIENT_PORTAL_DEFAULT_SECTIONS;
  return {
    sections: CLIENT_PORTAL_SECTIONS.filter((s) => (chosen as readonly string[]).includes(s)),
    language: (row?.language as DocLanguage | null | undefined) ?? null, endsOn: row?.endsOn ?? null,
  };
}

export const portalEnded = (endsOn: string | null, today: string): boolean => endsOn !== null && endsOn < today;

export interface PortalCompany { id: string; name: string; settings: PortalSettings }

/** Whose page a link opens. Unknown, replaced, switched off and ended are one answer. */
export async function companyOfPortal(token: string): Promise<PortalCompany> {
  const { db } = getDb();
  const [row] = await db.select({
    id: companies.id, name: companies.name, enabled: companies.portalEnabled,
    set: clientPortals.companyId, sections: clientPortals.sections, language: clientPortals.language, endsOn: clientPortals.endsOn,
  }).from(companies).leftJoin(clientPortals, eq(clientPortals.companyId, companies.id))
    .where(and(eq(companies.portalToken, token), isNull(companies.deletedAt)));
  if (!row?.enabled) throw err.notFound();
  const settings = portalSettings(row.set ? { sections: row.sections, language: row.language, endsOn: row.endsOn } : null);
  if (portalEnded(settings.endsOn, (await workCalendar(db, new Date())).today)) throw err.notFound();
  return { id: row.id, name: row.name, settings };
}

/** For the team: the client looked. Not on every refetch of an open page. */
export async function portalOpened(companyId: string): Promise<void> {
  const now = new Date();
  await getDb().db.insert(clientPortals).values({ companyId, sections: [...CLIENT_PORTAL_DEFAULT_SECTIONS], lastOpenedAt: now })
    .onConflictDoUpdate({
      target: clientPortals.companyId, set: { lastOpenedAt: now },
      setWhere: or(isNull(clientPortals.lastOpenedAt), lt(clientPortals.lastOpenedAt, new Date(now.getTime() - 60_000))),
    });
}

/** What a preview is: the same page for a person of the team, with nothing to open and only the projects they may open. */
export interface PreviewFor { projectIds: ReadonlySet<string> }

export async function clientPage(company: PortalCompany, preview?: PreviewFor): Promise<ClientPage> {
  const { db } = getDb();
  const { sections, language } = company.settings;
  const on = (s: ClientPortalSection) => sections.includes(s);
  const link = (path: string) => (preview ? null : path);
  const now = new Date();
  const calendar = await workCalendar(db, now);
  const { today } = calendar;

  const [ws] = await db.select({ name: workspaceSettings.name, logo: workspaceSettings.logo, legalDetails: workspaceSettings.legalDetails })
    .from(workspaceSettings).where(eq(workspaceSettings.id, 'workspace'));

  const quoteRows = on('decisions') ? await db.select({
    id: quotes.id, kind: quotes.kind, number: quotes.number, status: quotes.status, total: quotes.total, currency: quotes.currency,
    issueDate: quotes.issueDate, validUntil: quotes.validUntil, acceptedAt: quotes.acceptedAt, projectId: quotes.projectId, token: quotes.publicToken,
  }).from(quotes).where(and(eq(quotes.companyId, company.id), quoteForClient)).orderBy(desc(quotes.issueDate), desc(quotes.id)) : [];
  // By the stored status, as the quote's own page and its answer go: past its last day it waits until the nightly job marks it.
  const waiting = quoteRows.filter((q) => ['sent', 'viewed'].includes(q.status));
  const about = await firstLines(waiting.map((q) => q.id));
  const declined = await declinedAt(quoteRows.filter((q) => q.status === 'declined').map((q) => q.id));
  const answered = (q: (typeof quoteRows)[number]) => (q.status === 'accepted' ? q.acceptedAt : declined.get(q.id)) ?? null;

  const invoiceRows = on('invoices') ? await db.select({
    id: invoices.id, number: invoices.number, status: invoices.status, total: invoices.total, amountPaid: invoices.amountPaid,
    currency: invoices.currency, issueDate: invoices.issueDate, dueDate: invoices.dueDate, token: invoices.publicToken,
  }).from(invoices).where(and(eq(invoices.companyId, company.id), invoiceForClient)).orderBy(desc(invoices.issueDate), desc(invoices.id)) : [];
  const credited = await creditedByInvoice(invoiceRows.map((i) => i.id));
  const owed = (i: (typeof invoiceRows)[number]) => (['paid', 'canceled'].includes(i.status) ? 0
    : computePaidState({ total: Number(i.total), payments: [Number(i.amountPaid)], creditNotes: [credited.get(i.id) ?? 0] }).outstanding);

  const settled = invoiceRows.filter((i) => owed(i) <= 0);
  const paidOn = await lastPayments(settled.filter((i) => i.status !== 'canceled').map((i) => i.id));

  const chosen = await db.select({
    id: projects.id, name: projects.name, status: projects.status, startDate: projects.startDate, targetDate: projects.targetDate,
    note: clientPortalProjects.note, noteAt: clientPortalProjects.noteAt,
  }).from(clientPortalProjects).innerJoin(projects, projectOnPage)
    .where(eq(clientPortalProjects.companyId, company.id)).orderBy(asc(projects.name), asc(projects.id));
  const shown = preview ? chosen.filter((p) => preview.projectIds.has(p.id)) : chosen;
  // Those the page has a block for: a project is named beside a change order only when the client reads of it anyway.
  const blocks = on('status') || on('milestones') || on('hours') ? shown : [];

  return {
    language,
    company: company.name,
    workspace: { name: ws?.name ?? 'ordi', logo: ws?.logo ?? null },
    // Everything the client answers with a code on its own page: quotes and change orders.
    decisions: waiting.map((q) => ({
      kind: kindOf(q), number: q.number, about: about.get(q.id) || null,
      project: (q.kind === 'change_order' && blocks.find((p) => p.id === q.projectId)?.name) || null,
      total: Number(q.total), currency: q.currency, validUntil: dayBy(q.validUntil, today), link: link(`/q/${q.token}`),
    })),
    posts: on('content') ? (await liveReviewLinks(shown.map((p) => p.id))).links.map((l) => ({ brand: l.brand, count: l.waiting, link: link(`/r/${l.token}${language ? `?lang=${language}` : ''}`) })) : [],
    toPay: invoiceRows.filter((i) => owed(i) > 0).map((i) => ({
      number: i.number, amount: owed(i), currency: i.currency, dueDate: i.dueDate,
      overdue: !!i.dueDate && i.dueDate < today, link: link(`/i/${i.token}`),
    })).sort((a, b) => (a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999')),
    projects: await projectBlocks(blocks, on, today, zonedInstant(`${today.slice(0, 7)}-01`, '00:00', calendar.timeZone), link),
    documents: [
      ...quoteRows.filter((q) => !waiting.includes(q)).map((q) => ({
        kind: kindOf(q), number: q.number, status: q.status, total: Number(q.total), currency: q.currency,
        ...dated(answered(q) && dayIn(calendar.timeZone, answered(q)!), 'answer', q.issueDate), link: link(`/q/${q.token}`),
      })),
      ...settled.map((i) => ({
        kind: 'invoice' as const, number: i.number, status: i.status === 'canceled' ? 'canceled' : 'paid',
        total: Number(i.total), currency: i.currency, ...dated(paidOn.get(i.id), 'payment', i.issueDate), link: link(`/i/${i.token}`),
      })),
    ].sort((a, b) => b.date.localeCompare(a.date)),
    questionsTo: await questionsTo(quoteRows[0]?.id ?? null, (ws?.legalDetails as { email?: string | null } | null)?.email),
  };
}

const dated = <T extends 'answer' | 'payment'>(day: string | null | undefined, of: T, issued: string): { date: string; dateOf: T | 'issue' } =>
  (day ? { date: day, dateOf: of } : { date: issued, dateOf: 'issue' });

/** What each quote is about, in the words of its first item. */
async function firstLines(ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const rows = await getDb().db.selectDistinctOn([quoteItems.quoteId], { quoteId: quoteItems.quoteId, description: quoteItems.description })
    .from(quoteItems).where(inArray(quoteItems.quoteId, ids)).orderBy(quoteItems.quoteId, asc(quoteItems.position), asc(quoteItems.id));
  return new Map(rows.map((r) => [r.quoteId, quoteLineTitle(r.description)]));
}

/** The quote keeps no day of its own for a refusal; its activity does. */
async function declinedAt(ids: string[]): Promise<Map<string, Date>> {
  if (!ids.length) return new Map();
  const rows = await getDb().db.select({ id: activityLog.entityId, at: activityLog.createdAt }).from(activityLog)
    .where(and(eq(activityLog.entityType, 'quote'), inArray(activityLog.entityId, ids), eq(activityLog.action, 'declined'))).orderBy(asc(activityLog.createdAt));
  return new Map(rows.map((r) => [r.id, r.at]));
}

async function lastPayments(ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const rows = await getDb().db.select({ id: payments.invoiceId, day: sql<string>`max(${payments.date})` }).from(payments)
    .where(inArray(payments.invoiceId, ids)).groupBy(payments.invoiceId);
  return new Map(rows.map((r) => [r.id, r.day]));
}

interface ProjectRow { id: string; name: string; status: string; startDate: string | null; targetDate: string | null; note: string | null; noteAt: Date | null }

const FINISHED = ['completed', 'archived'];

async function projectBlocks(
  rows: ProjectRow[], on: (s: ClientPortalSection) => boolean, today: string, monthStart: Date, link: (path: string) => string | null,
): Promise<ClientPageProject[]> {
  if (!rows.length) return [];
  const { db } = getDb();
  const ids = rows.map((p) => p.id);
  // Everything told of the stages, in the sentence about the project too, is there with their section only.
  // Done is ticked, or every task of it finished: the tick is easy to forget, and work that is over must not read as late.
  const stages = on('milestones') ? await db.select({
    projectId: milestones.projectId, name: milestones.name, day: milestones.targetDate,
    done: sql<boolean>`milestones.done or coalesce((select bool_and(s.category = 'done') from ${tasks} t join ${taskStatuses} s on s.id = t.status_id
      where t.milestone_id = milestones.id and t.deleted_at is null and s.category <> 'canceled'), false)`,
  }).from(milestones).where(inArray(milestones.projectId, ids)).orderBy(asc(milestones.position), asc(milestones.createdAt)) : [];
  const hours = on('hours') ? await db.select({
    projectId: timeEntries.projectId,
    total: sql<number>`sum(${timeEntries.durationSeconds}) / 3600.0`.mapWith(Number),
    month: sql<number>`coalesce(sum(${timeEntries.durationSeconds}) filter (where ${timeEntries.startedAt} >= ${monthStart.toISOString()}::timestamptz), 0) / 3600.0`.mapWith(Number),
  }).from(timeEntries).where(and(inArray(timeEntries.projectId, ids), eq(timeEntries.billable, true))).groupBy(timeEntries.projectId) : [];
  const forms = await db.select({ projectId: intakeSettings.projectId, token: intakeSettings.formToken }).from(intakeSettings)
    .where(and(inArray(intakeSettings.projectId, ids), eq(intakeSettings.formEnabled, true)));

  return [...rows].sort((a, b) => Number(FINISHED.includes(a.status)) - Number(FINISHED.includes(b.status))).map((p) => {
    const own = stages.filter((s) => s.projectId === p.id);
    const time = hours.find((h) => h.projectId === p.id);
    const form = forms.find((f) => f.projectId === p.id);
    return {
      name: p.name,
      status: on('status') ? statusOf(p, own, today) : null,
      stages: on('milestones') ? own.map((s) => ({ name: s.name, day: s.day, done: s.done })) : null,
      hours: on('hours') ? { month: round1(time?.month ?? 0), total: round1(time?.total ?? 0) } : null,
      requestLink: form && !FINISHED.includes(p.status) ? link(`/intake/${form.token}`) : null,
    };
  });
}

const kindOf = (q: { kind: string }) => (q.kind === 'change_order' ? 'change_order' as const : 'quote' as const);

const round1 = (n: number): number => Math.round(n * 10) / 10;

const dayBy = (day: string | null, today: string): ClientPageDay | null => (day ? { day, past: day < today } : null);

function statusOf(p: ProjectRow, stages: { name: string; day: string | null; done: boolean }[], today: string): ClientPageProject['status'] {
  const state = p.status === 'paused' ? 'paused' : p.status === 'completed' ? 'finished' : p.status === 'archived' ? 'closed'
    : p.startDate && p.startDate > today ? 'starting' : 'active';
  // What comes next has a date only while the work goes on.
  const goesOn = state === 'active' || state === 'starting';
  const next = goesOn ? stages.find((s) => !s.done) : undefined;
  return {
    state,
    startsOn: state === 'starting' ? p.startDate : null,
    stages: stages.length && state !== 'closed' ? { done: stages.filter((s) => s.done).length, total: stages.length } : null,
    next: next ? { name: next.name, by: dayBy(next.day, today) } : null,
    finish: goesOn ? dayBy(p.targetDate, today) : null,
    note: p.note && p.noteAt ? { text: p.note, at: p.noteAt.toISOString() } : null,
  };
}
