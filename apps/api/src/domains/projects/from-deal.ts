/**
 * The project of a won deal before it exists (plan 2026-12-24-005, U1): what
 * the "Set up the project" dialog is filled with and what an agent reads
 * first (get_project_draft). It writes nothing; createProject does, with
 * whatever the person left of it.
 *
 * Each piece is there only for a reader who may see it where it lives: notes
 * and the client's name with crm.read, quotes with finance.read. Without
 * them the draft does not say that something is missing.
 */
import { getDb, schema, eq, and, asc, isNull } from '@ordi/db';
import {
  assembleProjectBrief, buildProjectBriefRules, buildProjectBriefTask, dayIn, docToText, freeProjectKey, parseProjectBrief, quoteLineTitle,
} from '@ordi/shared';
import type { Actor } from '../../context';
import { moduleEnabled } from '../../core/modules';
import { err } from '../../lib/errors';
import { startTextTurn, stopTextTurn, textTurn, type TextTurnView } from '../assistant/service';
import { quotesForProject } from '../finance/quotes';
import { clientProjectTypeId, projectKeysInUse } from './new-project';
import { projectOfDeal } from './service';

/** A quote's id chooses it, null takes none, undefined leaves the choice to the draft. */
type QuoteChoice = string | null | undefined;

async function loadDeal(actor: Actor, id: string) {
  if (!actor.access.permissions.has('deals.read')) throw err.forbidden('Missing permission deals.read', 'deals.read');
  const { db } = getDb();
  const [deal] = await db.select().from(schema.deals).where(and(eq(schema.deals.id, id), isNull(schema.deals.deletedAt)));
  if (!deal) throw err.notFound('Deal not found');
  return deal;
}

async function dealNotes(dealId: string) {
  const { db } = getDb();
  const rows = await db.select({ body: schema.notes.body, at: schema.notes.createdAt, author: schema.users.name }).from(schema.notes)
    .leftJoin(schema.users, eq(schema.users.id, schema.notes.createdBy))
    .where(and(eq(schema.notes.dealId, dealId), isNull(schema.notes.deletedAt))).orderBy(asc(schema.notes.createdAt), asc(schema.notes.id));
  return rows.map((n) => ({ at: n.at.toISOString(), author: n.author, text: docToText(n.body) }));
}

export async function projectDraft(actor: Actor, dealId: string, choice: QuoteChoice) {
  const deal = await loadDeal(actor, dealId);
  const existing = await projectOfDeal(actor, deal.projectId);
  // The dialog and the agent go to it instead; null when it is closed to them.
  if (existing) return { dealId, existing };

  const { db } = getDb();
  const may = actor.access.permissions;
  const crm = may.has('crm.read');
  const finance = may.has('finance.read') && await moduleEnabled('finance');
  const [[company], [owner], typeId, taken, templates, notes, quotes] = await Promise.all([
    db.select({ name: schema.companies.name }).from(schema.companies).where(eq(schema.companies.id, deal.companyId)),
    deal.ownerId
      ? db.select({ id: schema.users.id }).from(schema.users).where(and(eq(schema.users.id, deal.ownerId), eq(schema.users.isActive, true), eq(schema.users.actorType, 'user')))
      : [],
    clientProjectTypeId(db),
    projectKeysInUse(db),
    db.select({ id: schema.projectTemplates.id, name: schema.projectTemplates.name }).from(schema.projectTemplates).orderBy(asc(schema.projectTemplates.name)),
    crm ? dealNotes(dealId) : [],
    finance ? quotesForProject(deal) : [],
  ]);

  // Never chosen silently when there are several.
  const quote = choice ? quotes.find((q) => q.id === choice) : choice === null || quotes.length !== 1 ? undefined : quotes[0];
  if (choice && !quote) throw err.domain('This quote cannot be used for the deal\'s project: it is not accepted, is of another client, or already has a project', { code: 'quote_taken', field: 'quoteId' });

  /** What the client agreed to pay, before tax. */
  const net = (q: { total: string; taxTotal: string }): number => Math.round((Number(q.total) - Number(q.taxTotal)) * 100) / 100;
  const budget = quote && net(quote) > 0 ? { amount: net(quote), currency: quote.currency, source: 'quote' as const }
    : deal.amount && Number(deal.amount) > 0 ? { amount: Number(deal.amount), currency: deal.currency, source: 'deal' as const } : null;

  return {
    dealId,
    existing: null,
    companyId: deal.companyId,
    companyName: crm ? company?.name ?? null : null,
    name: deal.title,
    key: freeProjectKey([...(crm && company ? [company.name] : []), deal.title], taken),
    projectTypeId: typeId,
    templates,
    leadId: owner?.id ?? null,
    startDate: dayIn(actor.timezone),
    targetDate: null as string | null,
    budget,
    ...(finance ? {
      quoteId: quote?.id ?? null,
      quotes: quotes.map((q) => ({
        id: q.id, number: q.number, acceptedAt: q.acceptedAt, currency: q.currency, amount: net(q), forDeal: q.dealId === dealId,
        lines: q.items.map((i) => ({ title: quoteLineTitle(i.description), description: i.description, quantity: Number(i.quantity) })).filter((l) => l.title),
      })),
    } : {}),
    brief: assembleProjectBrief({
      quote: quote ? {
        number: quote.number, acceptedAt: quote.acceptedAt?.toISOString() ?? null, notes: quote.notes, terms: quote.terms,
        lines: quote.items.map((i) => ({ description: i.description, quantity: Number(i.quantity) })),
      } : null,
      notes,
    }, { locale: actor.locale === 'uk' ? 'uk' : 'en', timeZone: actor.timezone }),
  };
}

export interface BriefTurnView {
  id: string;
  status: TextTurnView['status'];
  /** The brief as Markdown once ready. */
  text: string;
  error: string | null;
}

function view(t: TextTurnView): BriefTurnView {
  const text = t.status === 'ready' ? parseProjectBrief(t.text) : '';
  return t.status === 'ready' && !text ? { id: t.id, status: 'failed', text, error: 'The answer was empty' } : { ...t, text };
}

/** The brief rewritten by the person's assistant from the same material, with what they changed in it. The answer is theirs to take or leave. */
export async function writeBrief(actor: Actor, dealId: string, input: { quoteId?: string | null; text?: string }): Promise<BriefTurnView> {
  if (actor.actorType !== 'user') throw err.forbidden('An agent writes the brief itself: read its material with get_project_draft.', 'assistant.use');
  const draft = await projectDraft(actor, dealId, input.quoteId);
  if (draft.existing) throw err.domain('This deal already has a project', { code: 'deal_has_project', projectId: draft.existing.project?.id ?? null });
  if (!draft.brief && !input.text?.trim()) throw err.validation('There is nothing to write the brief from', { field: 'text' });
  return view(await startTextTurn(actor, {
    prompt: buildProjectBriefTask({ project: draft.name, material: draft.brief, ownVersion: input.text }),
    systemAppend: buildProjectBriefRules(), title: `Brief: ${draft.name}`,
  }));
}

export const briefTurn = async (actor: Actor, id: string): Promise<BriefTurnView> => view(await textTurn(actor, id));
export const stopBriefTurn = async (actor: Actor, id: string): Promise<BriefTurnView> => view(await stopTextTurn(actor, id));
