/**
 * A change order before it exists and beside its project (plan 2026-12-24-005,
 * U4): what the dialog is filled with, the text AI writes for it on request,
 * and the project's list of them. Nothing here writes a quote.
 */
import { getDb, schema, eq, and, desc, inArray, isNull } from '@ordi/db';
import {
  CHANGE_ORDER_TEXT_SCHEMA, buildChangeOrderTextRules, buildChangeOrderTextTask, parseChangeOrderText, quoteLineTitle,
  type ChangeOrderDraft, type ChangeOrderText, type ChangeOrderView, type ChangeTextInput, type ProjectChangeOrders, type QuoteStatus,
} from '@ordi/shared';
import type { Actor } from '../../context';
import { moduleEnabled } from '../../core/modules';
import { generateToken } from '../../lib/crypto';
import { err } from '../../lib/errors';
import { startTextTurn, stopTextTurn, textTurn, type TextTurnView } from '../assistant/service';
import { assertTeam, loadRequest, type RequestRow } from '../scope/requests';
import { changeTasks, notApplied } from './change-orders';
import { liveInvoicesOf } from './live-invoice';
import { assertClientProject } from './service';

const { companies, projectBudgets, projectRates, projects, quoteItems, quotes, tasks, taxRates } = schema;

/** What the client pays before tax: what the project's budget counts. */
export const beforeTax = (q: { total: string; taxTotal: string }): number => Math.round((Number(q.total) - Number(q.taxTotal)) * 100) / 100;

async function requestOf(actor: Actor, projectId: string, requestId: string | null | undefined): Promise<RequestRow | null> {
  if (!requestId) return null;
  const request = await loadRequest(actor, requestId);
  if (request.projectId !== projectId) throw err.notFound('Request not found');
  return request;
}

/** A project that can have one: open to the actor, of a type that bills a client, and with a client. */
async function clientProject(actor: Actor, projectId: string) {
  await assertTeam(actor, projectId, 'member');
  await assertClientProject(projectId);
  const { db } = getDb();
  const [row] = await db.select({ project: projects, company: companies }).from(projects).leftJoin(companies, eq(companies.id, projects.companyId)).where(eq(projects.id, projectId));
  if (!row?.company) throw err.domain('This project has no client. Set one in the project first', { code: 'no_client' });
  return { project: row.project, company: row.company };
}

export async function changeDraft(actor: Actor, projectId: string, requestId?: string | null): Promise<ChangeOrderDraft> {
  const { project, company } = await clientProject(actor, projectId);
  const request = await requestOf(actor, projectId, requestId);
  const { db } = getDb();
  const [[budget], [rate], [agreed], [own]] = await Promise.all([
    db.select({ currency: projectBudgets.currency }).from(projectBudgets).where(eq(projectBudgets.projectId, projectId)),
    db.select({ rate: projectRates.hourlyRate, currency: projectRates.currency }).from(projectRates)
      .where(and(eq(projectRates.projectId, projectId), isNull(projectRates.userId))).orderBy(desc(projectRates.createdAt)).limit(1),
    db.select({ id: quotes.id, currency: quotes.currency, language: quotes.language }).from(quotes)
      .where(and(eq(quotes.projectId, projectId), eq(quotes.kind, 'quote'), eq(quotes.status, 'accepted'), isNull(quotes.deletedAt))).orderBy(desc(quotes.acceptedAt), desc(quotes.id)).limit(1),
    request?.taskId && ['task', 'intake'].includes(request.source)
      ? db.select({ id: tasks.id, number: tasks.number, title: tasks.title, estimate: tasks.estimate }).from(tasks).where(and(eq(tasks.id, request.taskId), eq(tasks.projectId, projectId), isNull(tasks.deletedAt)))
      : [],
  ]);
  const taxed = agreed
    ? await db.select({ rateId: quoteItems.taxRateId }).from(quoteItems).innerJoin(taxRates, eq(taxRates.id, quoteItems.taxRateId)).where(eq(quoteItems.quoteId, agreed.id)) : [];
  const hourly = rate && Number(rate.rate) > 0 ? { rate: Number(rate.rate), currency: rate.currency } : null;
  const currency = budget?.currency ?? agreed?.currency ?? hourly?.currency ?? company.defaultCurrency;

  const inHours = ((project.settings as { estimateUnit?: string } | null)?.estimateUnit ?? 'hours') === 'hours';
  const said = request ? [request.title.trim(), request.text.trim()].filter(Boolean) : [];
  const title = own?.title ?? quoteLineTitle(said[0] ?? '');
  return {
    project: { id: project.id, name: project.name, targetDate: project.targetDate?.slice(0, 10) ?? null },
    company: { id: company.id, name: company.name, billingEmail: company.billingEmail },
    request: request && { id: request.id, version: request.version, title: request.title, text: request.text, requester: request.requester, task: own ? { id: own.id, ref: `${project.key}-${own.number}` } : null },
    // Only what it is called: their own question is not an answer to send back to them.
    description: own?.title ?? quoteLineTitle(request?.title ?? ''),
    tasks: title ? [{ title, hours: inHours && own?.estimate ? Number(own.estimate) : null }] : [],
    currency,
    rate: hourly?.currency === currency ? hourly.rate : null,
    otherRate: hourly && hourly.currency !== currency ? hourly : null,
    taxRateId: taxed[0]?.rateId ?? null,
    language: agreed?.language === 'uk' || (!agreed && actor.locale === 'uk') ? 'uk' : 'en',
  };
}

/* ─────────────────────────── The text, by AI ─────────────────────────── */

export interface ChangeTextView { id: string; status: TextTurnView['status']; text: ChangeOrderText | null; error: string | null }

function view(t: TextTurnView): ChangeTextView {
  const text = t.status === 'ready' ? parseChangeOrderText(t.text) : null;
  return t.status === 'ready' && !text ? { id: t.id, status: 'failed', text, error: 'The answer was not readable' } : { ...t, text };
}

/** A turn without tools: it reads the request and what the person wrote so far, and its answer only fills the form. */
export async function writeChangeText(actor: Actor, input: ChangeTextInput): Promise<ChangeTextView> {
  if (actor.actorType !== 'user') throw err.forbidden('An agent writes the text itself: read the request with list_client_requests.', 'assistant.use');
  const { project } = await clientProject(actor, input.projectId);
  const request = await requestOf(actor, input.projectId, input.requestId);
  if (!request && !input.text.trim()) throw err.validation('There is nothing to describe yet: write what will be done in a few words', { field: 'text' });
  const mark = generateToken(24).replace(/[^A-Za-z0-9]/g, '').padEnd(16, '0');
  return view(await startTextTurn(actor, {
    prompt: buildChangeOrderTextTask({
      projectName: project.name, mark, ownVersion: input.text,
      request: request && { title: request.title, text: request.text },
      scopeLine: request?.lineText ? { kind: request.lineKind as 'included' | 'excluded', text: request.lineText } : null,
    }),
    systemAppend: buildChangeOrderTextRules({ language: input.language }), answerSchema: CHANGE_ORDER_TEXT_SCHEMA, title: `Change order: ${project.name}`,
  }));
}

export const changeText = async (actor: Actor, id: string): Promise<ChangeTextView> => view(await textTurn(actor, id));
export const stopChangeText = async (actor: Actor, id: string): Promise<ChangeTextView> => view(await stopTextTurn(actor, id));

/* ─────────────────────────── A project's ─────────────────────────── */

/** Everybody of the team sees what was offered and how it stands; the money is for finance.read. Guests get "not found". */
export async function projectChangeOrders(actor: Actor, projectId: string): Promise<ProjectChangeOrders> {
  await assertTeam(actor, projectId);
  if (!(await moduleEnabled('finance'))) return { data: [] };
  const { db } = getDb();
  const rows = await db.select({ q: quotes, project: { status: projects.status, deletedAt: projects.deletedAt, companyId: projects.companyId } }).from(quotes).innerJoin(projects, eq(projects.id, quotes.projectId))
    .where(and(eq(quotes.projectId, projectId), eq(quotes.kind, 'change_order'), isNull(quotes.deletedAt))).orderBy(desc(quotes.id));
  const ids = rows.map(({ q }) => q.id);
  if (!ids.length) return { data: [], ...(actor.access.permissions.has('finance.read') ? { sums: [] } : {}) };
  const [items, made, brought] = await Promise.all([
    db.select({ quoteId: quoteItems.quoteId, description: quoteItems.description }).from(quoteItems).where(inArray(quoteItems.quoteId, ids)).orderBy(quoteItems.position),
    liveInvoicesOf(ids, db),
    changeTasks(ids),
  ]);
  const seesMoney = actor.access.permissions.has('finance.read');
  const data = rows.map(({ q, project }): ChangeOrderView => {
    const invoice = made.find((i) => i.quoteId === q.id);
    return {
      id: q.id, number: q.number, title: quoteLineTitle(items.find((i) => i.quoteId === q.id)?.description ?? ''), status: q.status as QuoteStatus,
      hours: q.hours === null ? null : Number(q.hours), deadlineDays: q.deadlineDays, acceptedAt: q.acceptedAt?.toISOString() ?? null, createdAt: q.createdAt.toISOString(),
      requestId: q.requestId, invoiced: !!invoice, notApplied: notApplied(q, project),
      tasks: brought.filter((t) => t.quoteId === q.id && t.projectId === projectId).map(({ id, ref, title }) => ({ id, ref, title })),
      ...(seesMoney ? { money: { amount: beforeTax(q), currency: q.currency, invoice: invoice ? { id: invoice.id, number: invoice.number } : null } } : {}),
    };
  });
  return { data, ...(seesMoney ? { sums: sumsOf(data) } : {}) };
}

/** `accepted` is all that was agreed; `invoiced` is the part of it that has an invoice. */
function sumsOf(rows: readonly ChangeOrderView[]): NonNullable<ProjectChangeOrders['sums']> {
  const currencies = [...new Set(rows.map((r) => r.money!.currency))].sort();
  return currencies.map((currency) => {
    const sum = (of: (r: ChangeOrderView) => boolean): number =>
      Math.round(rows.filter((r) => r.money!.currency === currency && of(r)).reduce((n, r) => n + r.money!.amount, 0) * 100) / 100;
    return {
      currency, waiting: sum((r) => r.status === 'sent' || r.status === 'viewed'), accepted: sum((r) => r.status === 'accepted'), invoiced: sum((r) => r.status === 'accepted' && r.invoiced),
    };
  }).filter((s) => s.waiting || s.accepted);
}
