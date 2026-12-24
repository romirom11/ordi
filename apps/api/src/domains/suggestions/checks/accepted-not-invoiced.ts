/**
 * A client said yes to a quote or a change order, and nobody made the invoice
 * (plan 2026-12-24-005, U4). Two working days are left for whoever does it by
 * habit.
 *
 * Silent where something else bills it, as in finance/how-billed.ts: an
 * invoice written by hand since then that names its project and covers it, or
 * for a quote, invoices from time or a retainer. A change order has a price of
 * its own beside those. Where an invoice only may bill it, the card says so.
 *
 * Quotes are open to everybody with finance.read, their projects are not: the
 * card names the client, the document and the money, never the project.
 */
import { sql } from '@ordi/db';
import { invoicePath, quoteLineTitle, quotePath, type Permission, type QuoteKind } from '@ordi/shared';
import { hasLiveInvoice, isLiveInvoice } from '../../finance/live-invoice';
import { workCalendar } from '../calendar';
import { defineCheck } from '../check';
import { peopleWith } from '../holders';
import { SCORE } from '../scores';
import { ago, clip, money, plural, say } from '../words';

const PERMISSIONS: readonly Permission[] = ['finance.read', 'finance.write'];
const WAIT_WORKING_DAYS = 2;
/** Left longer than this, it was left on purpose. */
const MAX_AGE_DAYS = 180;
const MAX_LINES = 4;
const CENT = 0.005;

interface Facts {
  quoteId: string;
  kind: QuoteKind;
  number: string;
  what: string;
  company: string;
  currency: string;
  total: number;
  tax: number;
  acceptedAt: string;
  lines: { description: string; amount: number }[];
  moreLines: number;
  /** What the lines have over the total: a discount. */
  discount: number;
  /** An invoice since then that may already bill it. */
  maybe: { id: string; number: string } | null;
}

interface Row {
  id: string; kind: QuoteKind; number: string; currency: string; total: string; tax_total: string; accepted_at: string | Date; created_by: string | null;
  project_id: string | null; company_id: string; company: string; owner_id: string | null; lead_id: string | null; usual: string | null; billed_otherwise: boolean;
  /** The last invoice made for it that does not count any more. */
  withdrawn: string | null;
  lines: { description: string; amount: string | number }[] | null;
}
interface ByHand { id: string; number: string; company_id: string; project_id: string | null; currency: string; total: string; created_at: string | Date }

/** What an invoice written by hand since the yes says of a quote: it bills it, or it may. */
function billedByHand(quotes: readonly Row[], invoices: readonly ByHand[]): { covered: Set<string>; maybe: Map<string, ByHand> } {
  const covered = new Set<string>();
  const maybe = new Map<string, ByHand>();
  const left = new Map(invoices.map((i) => [i.id, Number(i.total)]));
  // The oldest quote first: one invoice never covers two of them.
  for (const q of [...quotes].sort((a, b) => new Date(a.accepted_at).getTime() - new Date(b.accepted_at).getTime())) {
    const total = Number(q.total);
    const since = invoices.filter((i) => i.company_id === q.company_id && i.currency === q.currency && left.get(i.id)! > CENT
      && new Date(i.created_at) >= new Date(q.accepted_at) && (i.project_id === null || i.project_id === q.project_id));
    const exact = since.find((i) => Math.abs(left.get(i.id)! - total) < CENT);
    const named = q.project_id ? since.filter((i) => i.project_id === q.project_id) : [];
    if (exact || named.reduce((sum, i) => sum + left.get(i.id)!, 0) >= total - CENT) {
      covered.add(q.id);
      let rest = total;
      for (const i of exact ? [exact] : named) {
        const taken = Math.min(rest, left.get(i.id)!);
        left.set(i.id, left.get(i.id)! - taken);
        rest -= taken;
      }
    } else if (since[0]) maybe.set(q.id, named[0] ?? since[0]);
  }
  return { covered, maybe };
}

export const acceptedNotInvoiced = defineCheck<Facts>({
  kind: 'accepted_not_invoiced',
  modules: ['finance'],
  permissions: PERMISSIONS,
  label: { en: 'Accepted, not invoiced', uk: 'Прийнято, рахунку немає' },
  hint: {
    en: 'A client accepted a quote or a change order two working days ago, and there is no invoice for it.',
    uk: 'Клієнт прийняв пропозицію або зміну два робочі дні тому, а рахунку до неї немає.',
  },
  events: { 'invoice.created': (e) => [(e.payload as { quoteId?: string }).quoteId] },

  async find({ db, now, subjectIds }) {
    if (subjectIds && !subjectIds.length) return [];
    const daysAgo = (n: number) => new Date(now.getTime() - n * 86_400_000).toISOString();
    // Every one of the client's, whatever was asked for: an invoice by hand goes to the oldest first.
    const rows = await db.execute(sql`
      select q.id, q.kind, q.number, q.currency, q.total, q.tax_total, q.accepted_at, q.created_by, q.project_id,
        c.id as company_id, c.name as company, c.owner_id, p.lead_id, usual.total as usual,
        (select max(i.id) from invoices i where i.quote_id = q.id and not ${isLiveInvoice}) as withdrawn,
        (select json_agg(json_build_object('description', i.description, 'amount', i.amount) order by i.position) from quote_items i where i.quote_id = q.id) as lines,
        q.kind = 'quote' and (
          exists (select 1 from invoices i where i.company_id = q.company_id and i.source in ('time', 'recurring') and i.deleted_at is null and i.status <> 'canceled' and i.created_at >= q.accepted_at
            and (q.project_id is null or i.project_id = q.project_id or (i.project_id is null and i.source = 'recurring')
              or exists (select 1 from invoice_source_projects sp where sp.invoice_id = i.id and sp.project_id = q.project_id)))
          or exists (select 1 from recurring_invoices r where r.company_id = q.company_id and r.status = 'active' and (q.project_id is null or r.project_id is null or r.project_id = q.project_id))
        ) as billed_otherwise
      from quotes q
      join companies c on c.id = q.company_id and c.deleted_at is null
      left join projects p on p.id = q.project_id
      left join (select o.currency, avg(o.total) as total from invoices o
        where o.deleted_at is null and o.status not in ('draft', 'canceled') and o.issue_date > ${daysAgo(365).slice(0, 10)} group by o.currency) usual on usual.currency = q.currency
      where q.deleted_at is null and q.status = 'accepted' and q.total > 0
        and q.accepted_at <= ${daysAgo(WAIT_WORKING_DAYS)}::timestamptz and q.accepted_at > ${daysAgo(MAX_AGE_DAYS)}::timestamptz
        and not ${hasLiveInvoice('q')}
        ${subjectIds ? sql`and q.company_id in (select s.company_id from quotes s where s.id = any(${sql.param([...subjectIds])}::text[]))` : sql``}
      order by q.id`) as unknown as Row[];
    if (!rows.length) return [];

    const byHand = await db.execute(sql`
      select i.id, i.number, i.company_id, i.project_id, i.currency, i.total, i.created_at from invoices i
      where i.source = 'manual' and i.quote_id is null and i.deleted_at is null and i.status <> 'canceled' and i.total > 0
        and i.company_id = any(${sql.param([...new Set(rows.map((r) => r.company_id))])}::text[]) and i.created_at > ${daysAgo(MAX_AGE_DAYS)}::timestamptz
      order by i.created_at, i.id`) as unknown as ByHand[];
    const { covered, maybe } = billedByHand(rows.filter((r) => !r.billed_otherwise), byHand);
    const { waited } = await workCalendar(db, now);
    const holders = await peopleWith(db, PERMISSIONS);

    return rows.filter((r) => !r.billed_otherwise && !covered.has(r.id) && (!subjectIds || subjectIds.includes(r.id)) && waited(new Date(r.accepted_at), WAIT_WORKING_DAYS)).map((r) => {
      const lines = (r.lines ?? []).map((l) => ({ description: quoteLineTitle(l.description), amount: Number(l.amount) }));
      const shown = lines.length > MAX_LINES ? lines.slice(0, MAX_LINES - 1) : lines;
      const [total, tax, usual] = [Number(r.total), Number(r.tax_total), Number(r.usual ?? 0)];
      const loose = maybe.get(r.id);
      return {
        subjectType: 'quote', subjectId: r.id,
        people: [r.owner_id, r.lead_id, r.created_by, ...holders],
        facts: {
          quoteId: r.id, kind: r.kind, number: r.number, what: clip(lines[0]?.description ?? '', 80), company: r.company, currency: r.currency, total, tax,
          acceptedAt: new Date(r.accepted_at).toISOString(), lines: shown, moreLines: lines.length - shown.length,
          discount: Math.max(0, Math.round((lines.reduce((sum, l) => sum + l.amount, 0) + tax - total) * 100) / 100),
          maybe: loose ? { id: loose.id, number: loose.number } : null,
        },
        // Its invoice canceled or deleted, it is a new question, whatever was answered before.
        fingerprint: r.withdrawn ? `accepted, without ${r.withdrawn}` : 'accepted',
        score: SCORE.acceptedNotInvoiced(usual > 0 ? total / usual : 1),
      };
    });
  },

  describe(f, ctx) {
    const href = quotePath(f.quoteId);
    const amount = (n: number) => money(n, f.currency, ctx.locale);
    const document = f.kind === 'change_order'
      ? say(ctx, { en: `Change order ${f.number}`, uk: `Зміна ${f.number}` }) : say(ctx, { en: `Quote ${f.number}`, uk: `Пропозиція ${f.number}` });
    return {
      title: say(ctx, { en: `Accepted, not invoiced: ${f.company}, ${amount(f.total)}`, uk: `Прийнято, рахунку немає: ${f.company}, ${amount(f.total)}` }),
      href,
      reasons: [
        { text: [document, f.what, say(ctx, { en: `accepted ${ago(f.acceptedAt, ctx)}`, uk: `прийнято ${ago(f.acceptedAt, ctx)}` })].filter(Boolean).join(' · '), href },
        ...(f.maybe ? [{
          text: say(ctx, { en: `Invoice ${f.maybe.number} was made since. Check that it does not bill this already.`, uk: `Відтоді створено рахунок ${f.maybe.number}. Перевірте, чи немає цього в ньому.` }),
          href: invoicePath(f.maybe.id),
        }] : []),
      ],
      actions: [{
        id: 'convert',
        label: say(ctx, { en: 'Create the draft invoice', uk: 'Створити чернетку рахунку' }),
        tool: 'convert_quote_to_invoice',
        args: () => ({ quoteId: f.quoteId }),
        preview: () => ({
          kind: 'lines' as const,
          lines: [
            ...f.lines.map((l) => ({ label: l.description, value: amount(l.amount) })),
            ...(f.moreLines ? [{ label: say(ctx, {
              en: `and ${f.moreLines} more ${plural(f.moreLines, 'en', { en: ['line', 'lines'], uk: ['', '', ''] })}`,
              uk: `і ще ${f.moreLines} ${plural(f.moreLines, 'uk', { en: ['', ''], uk: ['рядок', 'рядки', 'рядків'] })}`,
            }) }] : []),
            ...(f.discount ? [{ label: say(ctx, { en: 'Discount', uk: 'Знижка' }), value: amount(-f.discount) }] : []),
            ...(f.tax ? [{ label: say(ctx, { en: 'Tax', uk: 'Податок' }), value: amount(f.tax) }] : []),
          ],
          total: { label: say(ctx, { en: 'Total', uk: 'Разом' }), value: amount(f.total) },
        }),
        done: (result: { invoiceId?: string }) => ({
          text: say(ctx, { en: `Draft for ${amount(f.total)} created. Nothing was sent.`, uk: `Чернетку на ${amount(f.total)} створено. Клієнту нічого не надіслано.` }),
          href: result?.invoiceId ? invoicePath(result.invoiceId) : undefined,
        }),
      }, {
        id: 'open', label: say(ctx, { en: 'Open it', uk: 'Відкрити' }), href,
      }],
    };
  },
});
