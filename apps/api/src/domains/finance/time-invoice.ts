/**
 * What an invoice from time bills (PRD §10.3). The preview and the invoice
 * itself both come from `unbilledTime` and `timeInvoices`, so what a person
 * was shown is what gets made.
 */
import { createHash } from 'node:crypto';
import { getDb, schema, eq, sql } from '@ordi/db';
import { computeDocumentTotals, lineAmount, type TimeInvoiceSelection } from '@ordi/shared';
import type { Actor } from '../../context';
import { err } from '../../lib/errors';
import { accessibleProjectIds, effectiveProjectRole } from '../../core/access';
import { hasPerm } from '../../core/rbac';
import { entryCurrency, hasNoRate, isUnbilled } from '../time/billing';
import type { DbOrTx } from './ledger.service';

export interface UnbilledRow {
  id: string; company_id: string; task_id: string; project_id: string; user_id: string; duration_seconds: number;
  hourly_rate: string; has_no_rate: boolean; currency: string; task_title: string; user_name: string; day: string;
  project_name: string; project_key: string; project_visibility: 'workspace' | 'private';
}

export interface TimeInvoice {
  currency: string;
  lines: { item: { description: string; quantity: number; unitPrice: number; taxRateId: null; source: 'time' }; entryIds: string[] }[];
  totals: { subtotal: number; taxTotal: number; total: number };
  hours: number;
  projectIds: string[];
}

const round2 = (n: number) => Math.round(n * 100) / 100;
export const isRated = (r: UnbilledRow) => !r.has_no_rate;
export const hoursOf = (rows: UnbilledRow[]) => round2(rows.reduce((sum, r) => sum + Number(r.duration_seconds), 0) / 3600);

/**
 * The projects a selection may bill: those the actor can open. One it cannot
 * answers like one that does not exist, so its name never gets out.
 */
export async function billableProjects(actor: Actor, selected?: string[]): Promise<string[]> {
  const reachable = await accessibleProjectIds(actor);
  if (!selected) return reachable;
  const known = new Set(reachable);
  if (selected.some((id) => !known.has(id))) throw err.notFound('Project not found');
  return selected;
}

function inPeriod(sel: Pick<TimeInvoiceSelection, 'from' | 'to'>) {
  return sql.join([
    sql`true`,
    ...(sel.from ? [sql`te.started_at >= ${sel.from}`] : []),
    ...(sel.to ? [sql`te.started_at <= ${`${sel.to}T23:59:59.999Z`}`] : []),
  ], sql` and `);
}

/** Whose hours, and from when. Without `companyIds`, every client's. */
type TimeOf = Pick<TimeInvoiceSelection, 'from' | 'to'> & { companyIds?: readonly string[] };

/**
 * The clients' unbilled hours in these projects; null is every project, for a
 * caller that holds them to somebody's access itself. `lock` is for billing
 * them: a request billing the same ones waits, then finds them taken.
 */
export async function unbilledTime(db: Pick<DbOrTx, 'execute'>, sel: TimeOf, projectIds: readonly string[] | null, lock = false): Promise<UnbilledRow[]> {
  if (projectIds?.length === 0 || sel.companyIds?.length === 0) return [];
  return await db.execute(sql`
    select te.id, p.company_id, te.task_id, te.project_id, te.user_id, te.duration_seconds, te.hourly_rate, ${hasNoRate} as has_no_rate, ${entryCurrency} as currency,
           to_char(te.started_at at time zone 'UTC', 'YYYY-MM-DD') as day,
           t.title as task_title, u.name as user_name,
           p.name as project_name, p.key as project_key, p.visibility as project_visibility
    from time_entries te
    join tasks t on t.id = te.task_id
    join users u on u.id = te.user_id
    join projects p on p.id = te.project_id
    where ${isUnbilled} and ${inPeriod(sel)}
      ${sel.companyIds ? sql`and p.company_id = any(${sql.param([...sel.companyIds])}::text[])` : sql``}
      ${projectIds ? sql`and te.project_id = any(${sql.param([...projectIds])}::text[])` : sql``}
    order by te.started_at, te.id
    ${lock ? sql`for update of te` : sql``}`) as unknown as UnbilledRow[];
}

/** The invoice lines hours make, each with the entries it bills: grouped as asked, and by rate, so a line keeps one unit price. */
function timeLines(rows: UnbilledRow[], sel: Pick<TimeInvoiceSelection, 'grouping' | 'from' | 'to'>): TimeInvoice['lines'] {
  const groups = new Map<string, { description: string; seconds: number; rate: number; entryIds: string[] }>();
  // An open end of the period reads as the first or last day there is time on.
  const [from, to] = [sel.from ?? rows[0]?.day, sel.to ?? rows.at(-1)?.day];
  for (const r of rows) {
    const rate = Number(r.hourly_rate);
    const [dimKey, description] = sel.grouping === 'user' ? [`u:${r.user_id}`, `${r.user_name} – time`]
      : sel.grouping === 'single' ? ['single', `Billable time ${from} – ${to}`]
      : [`t:${r.task_id}`, r.task_title];
    const key = `${dimKey}|${rate}`;
    const g = groups.get(key) ?? { description, seconds: 0, rate, entryIds: [] };
    g.seconds += Number(r.duration_seconds); g.entryIds.push(r.id);
    groups.set(key, g);
  }
  return [...groups.values()].map((g) => ({
    item: { description: g.description, quantity: round2(g.seconds / 3600), unitPrice: g.rate, taxRateId: null, source: 'time' },
    entryIds: g.entryIds,
  }));
}

/**
 * The invoices these hours can make: one per currency of their rates, each
 * exactly as it would be created. Hours with no rate are on none of them
 * unless `includeUnrated` asks for them, at a price of 0, on whichever is made.
 */
export function timeInvoices(rows: UnbilledRow[], sel: TimeInvoiceSelection, fallback: string): TimeInvoice[] {
  const currencies = [...new Set(rows.filter(isRated).map((r) => r.currency))].sort();
  if (!currencies.length && sel.includeUnrated && rows.length) currencies.push(sel.currency ?? fallback);
  return currencies.filter((c) => !sel.currency || c === sel.currency).map((currency) => {
    const billed = rows.filter((r) => (isRated(r) ? r.currency === currency : sel.includeUnrated));
    const lines = timeLines(billed, sel);
    const { subtotal, taxTotal, total } = computeDocumentTotals({
      items: lines.map((l) => ({ quantity: l.item.quantity, unitPrice: l.item.unitPrice, taxRatePercent: 0 })),
      discountType: 'none', discountValue: 0, discountBeforeTax: true,
    });
    return {
      currency, lines, totals: { subtotal, taxTotal, total },
      hours: round2(lines.reduce((sum, l) => sum + l.item.quantity, 0)),
      projectIds: [...new Set(billed.map((r) => r.project_id))],
    };
  });
}

/**
 * Stands for the lines a person was shown: a total stays the same when hours
 * move to another task at the same rate, and this does not.
 */
export const linesRev = (i: Pick<TimeInvoice, 'currency' | 'lines'>): string =>
  createHash('sha256').update(JSON.stringify([i.currency, i.lines.map(({ item }) => [item.description, item.quantity, item.unitPrice])])).digest('hex').slice(0, 16);

/** The one invoice to make of these hours, or a refusal that says what is missing. */
export function pickTimeInvoice(rows: UnbilledRow[], sel: TimeInvoiceSelection, fallback: string): TimeInvoice {
  if (!rows.length) throw err.domain('No unbilled billable time entries in this period');
  const invoices = timeInvoices(rows, sel, fallback);
  if (invoices.length > 1) {
    const amounts = Object.fromEntries(invoices.map((i) => [i.currency, i.totals.total]));
    throw err.domain(`These hours are billed in ${invoices.map((i) => i.currency).join(' and ')}. Choose one currency: each gets an invoice of its own`, { code: 'several_currencies', amounts });
  }
  const [invoice] = invoices;
  if (!invoice) {
    if (!rows.some(isRated)) {
      const hours = hoursOf(rows);
      throw err.domain(`These hours (${hours}) have no hourly rate. Set a rate for the project and apply it to them, or send includeUnrated to bill them at 0`, { code: 'no_rate', hours });
    }
    throw err.domain(`No unbilled billable time in ${sel.currency} in this period`);
  }
  return invoice;
}

/** Hours of the selection that have no rate, and so are left off unless asked for. */
export function unratedTime(rows: UnbilledRow[]): { hours: number; entries: number } {
  const unrated = rows.filter((r) => !isRated(r));
  return { hours: hoursOf(unrated), entries: unrated.length };
}

/**
 * What POST /invoices/from-time would make of the same selection, plus the
 * client's projects with unbilled hours in the period to choose from. With no
 * `projectIds` it previews all of them.
 */
export async function previewTimeInvoice(actor: Actor, sel: Omit<TimeInvoiceSelection, 'projectIds'> & { projectIds?: string[] }) {
  const { db } = getDb();
  const [company] = await db.select({ currency: schema.companies.defaultCurrency }).from(schema.companies).where(eq(schema.companies.id, sel.companyId));
  if (!company) throw err.notFound('Company not found');
  const fallback = company.currency;
  const selected = sel.projectIds && new Set(await billableProjects(actor, sel.projectIds));
  const reachable = await billableProjects(actor);
  const selection: TimeInvoiceSelection = { ...sel, projectIds: sel.projectIds ?? reachable };
  const all = await unbilledTime(db, { ...selection, companyIds: [sel.companyId] }, reachable);
  const rows = selected ? all.filter((r) => selected.has(r.project_id)) : all;

  // The dashboard and the client page count these hours too: say why they are not on the list.
  const [total] = await db.execute(sql`
    select coalesce(sum(te.duration_seconds), 0)::int as secs from time_entries te
    join projects p on p.id = te.project_id
    where ${isUnbilled} and p.company_id = ${sel.companyId} and ${inPeriod(sel)}`) as unknown as { secs: number }[];
  const seen = all.reduce((sum, r) => sum + Number(r.duration_seconds), 0);

  const byProject = new Map<string, UnbilledRow[]>();
  for (const r of all) {
    const own = byProject.get(r.project_id);
    if (own) own.push(r); else byProject.set(r.project_id, [r]);
  }
  const mayEditRates = !actor.readOnly && (hasPerm(actor, 'time.manage') || hasPerm(actor, 'finance.settings'));
  const projects = [...byProject].map(([projectId, own]) => ({
    projectId, projectName: own[0]!.project_name, projectKey: own[0]!.project_key,
    hours: hoursOf(own), unratedHours: unratedTime(own).hours,
    amounts: timeInvoices(own, { ...selection, currency: undefined, includeUnrated: false }, fallback).map((i) => ({ currency: i.currency, amount: i.totals.total })),
    canSetRate: mayEditRates && effectiveProjectRole(actor, { id: projectId, visibility: own[0]!.project_visibility }) === 'admin',
  })).sort((a, b) => a.projectName.localeCompare(b.projectName));

  return {
    projects,
    /** Unbilled hours of this client in projects the caller cannot open. */
    hiddenHours: round2((Number(total?.secs ?? 0) - seen) / 3600),
    /** One per currency; creating needs `currency` when there are several. */
    invoices: timeInvoices(rows, selection, fallback).map((i) => ({
      currency: i.currency, hours: i.hours,
      lines: i.lines.map(({ item }) => ({ description: item.description, quantity: item.quantity, unitPrice: item.unitPrice, amount: lineAmount(item) })),
      ...i.totals,
      /** Send it back as expectedRev: the invoice is refused when its lines are no longer these. */
      rev: linesRev(i),
    })),
    /** Hours with no rate in the selection; on the invoice at 0 only with includeUnrated. */
    unrated: { ...unratedTime(rows), included: !!sel.includeUnrated },
  };
}
