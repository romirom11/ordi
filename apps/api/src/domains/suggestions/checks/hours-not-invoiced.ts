/**
 * Billable hours nobody invoiced (plan 2026-12-24-003, AE5, AE6): one
 * suggestion per client and currency, with the draft it would make.
 *
 * - When: the month is over; or, for a client who is billed during the month,
 *   the oldest hour is two weeks old.
 * - Which hours: finance/how-billed.ts leaves out what a retainer, an agreed
 *   price or an invoice written by hand pays for.
 * - The numbers: finance/time-invoice.ts, the code the invoice itself is made
 *   by, for exactly the selection the action sends. Nothing is worked out here.
 * - Whose: it shows and bills only projects its person can open, so the person
 *   is chosen here and is part of the subject's key: somebody else's card is
 *   another card, never the same one with other projects in it.
 */
import { sql } from '@ordi/db';
import { companyPath, invoicePath, lineAmount, projectAccessRank, projectPath, type AccessContext, type Permission, type TimeInvoiceSelection } from '@ordi/shared';
import { howBilled, type HowBilled, type LooseInvoice } from '../../finance/how-billed';
import { hoursOf, isRated, linesRev, timeInvoices, unbilledTime, type UnbilledRow } from '../../finance/time-invoice';
import { peopleAccess } from '../access';
import { defineCheck, type DescribeContext, type Match } from '../check';
import { peopleWith } from '../holders';
import { addDays, dayText, money, plural, say } from '../words';

/** What its person has to hold, all of it. */
const PERMISSIONS: readonly Permission[] = ['finance.read', 'finance.write'];
/** Less than this is a leftover, not work somebody forgot to bill. Counted in hours, which mean the same in every currency. */
const MIN_HOURS = 1;
/** Hours this old are due for a client who is billed during the month. */
const DUE_DAYS = 14;
/** Finished months it looks back. What was left longer was left on purpose. */
const MAX_MONTHS = 6;
/** Lines of the draft shown on the card; a longer one says how many more there are. */
const MAX_LINES = 4;
const PROJECT_NAMES = 3;

type Named = { id: string; name: string };

interface Period { from: string; to: string }

interface BillFacts extends Period {
  companyId: string;
  company: string;
  projects: Named[];
  hours: number;
  /** Hours with no rate that are left out, and the project most of them are in. */
  unrated: { hours: number; project: Named } | null;
  /** Hours of the same client in projects this person cannot open. */
  hiddenHours: number;
  bill: {
    currency: string;
    total: number;
    /** Of all its lines, those the card has no room for among them. */
    rev: string;
    lines: { description: string; hours: number; rate: number; amount: number }[];
    moreLines: number;
    /** Projects whose hours are owed for other dates than the rest: this invoice cannot take them as well. */
    apart: (Named & { hours: number })[];
    loose: LooseInvoice | null;
  } | null;
  /** With no rate at all there is nothing to bill: whether this person can set one. */
  canSetRate: boolean;
}

interface Holder { id: string; access: AccessContext }

const monthStart = (day: string): string => `${day.slice(0, 7)}-01`;
const hoursIn = (rows: readonly UnbilledRow[]): number => hoursOf([...rows]);
const daysBetween = (from: string, to: string): number => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);

function monthsBefore(day: string, n: number): string {
  const d = new Date(`${monthStart(day)}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() - n);
  return d.toISOString().slice(0, 10);
}

function grouped(rows: readonly UnbilledRow[], keyOf: (r: UnbilledRow) => string): Map<string, UnbilledRow[]> {
  const groups = new Map<string, UnbilledRow[]>();
  for (const r of rows) {
    const key = keyOf(r);
    const own = groups.get(key);
    if (own) own.push(r); else groups.set(key, [r]);
  }
  return groups;
}

/** The projects of these rows with their hours, the most first. */
function byProject(rows: readonly UnbilledRow[]): { id: string; name: string; rows: UnbilledRow[]; hours: number }[] {
  return [...grouped(rows, (r) => r.project_id)].map(([id, own]) => ({ id, name: own[0]!.project_name, rows: own, hours: hoursIn(own) }))
    .sort((a, b) => b.hours - a.hours || (a.id < b.id ? -1 : 1));
}

/**
 * One period and its projects, such that every unbilled hour in them is owed:
 * an invoice takes a period for all of its projects, and a project a retainer
 * paid for until October must not bring its September along. The project with
 * the most hours sets the period; one that does not fit in it is left apart.
 */
export function commonPeriod(rows: readonly UnbilledRow[], isOwed: (r: UnbilledRow) => boolean, to: string): Period & { projectIds: string[]; apart: (Named & { hours: number })[] } {
  // Days somebody else pays for, by project and in order.
  const paid = new Map([...grouped(rows.filter((r) => !isOwed(r)), (r) => r.project_id)].map(([id, own]) => [id, [...new Set(own.map((r) => r.day))].sort()]));
  let period: Period | null = null;
  const projectIds: string[] = [];
  const apart: (Named & { hours: number })[] = [];
  for (const p of byProject(rows.filter(isOwed))) {
    const days = p.rows.map((r) => r.day).sort();
    const others = paid.get(p.id) ?? [];
    const start = monthStart(days[0]!);
    const own: Period = {
      from: others.some((d) => d >= start && d <= days[0]!) ? days[0]! : start,
      to: others.some((d) => d >= days.at(-1)!) ? days.at(-1)! : to,
    };
    const next: Period = period ? { from: own.from < period.from ? own.from : period.from, to: own.to > period.to ? own.to : period.to } : own;
    if ([...projectIds, p.id].some((id) => paid.get(id)?.some((day) => day >= next.from && day <= next.to))) apart.push({ id: p.id, name: p.name, hours: p.hours });
    else { period = next; projectIds.push(p.id); }
  }
  return { ...(period ?? { from: to, to }), projectIds, apart };
}

/** Three days of one person's work: from here on it is a large amount, in any currency. */
const LARGE_HOURS = 24;

/**
 * Hours are the size here: 12 000 UAH is not more than 5 000 EUR. A large
 * amount, 90 to 100, stands above everything else ordi notices; a small one,
 * 62 to 79, below a client who is waiting. Each month they grow older adds to it.
 */
function billScore(hours: number, ageDays: number): number {
  const months = Math.min(3, Math.floor(ageDays / 30));
  return hours >= LARGE_HOURS ? 90 + Math.min(10, (hours - LARGE_HOURS) / 8 + months) : 62 + (14 * hours) / LARGE_HOURS + months;
}

export const hoursNotInvoiced = defineCheck<BillFacts>({
  kind: 'hours_not_invoiced',
  modules: ['finance', 'time'],
  permissions: PERMISSIONS,
  label: { en: 'Hours with no invoice', uk: 'Години без рахунку' },
  hint: {
    en: 'A month is over, and billable hours are on no invoice.',
    uk: 'Місяць завершився, а оплачувані години не потрапили в жоден рахунок.',
  },
  events: { 'invoice.created': (e) => [(e.payload as { companyId?: string }).companyId] },

  async find({ db, now, subjectIds }) {
    const today = now.toISOString().slice(0, 10);
    const closed = addDays(monthStart(today), -1);
    const lastSunday = addDays(today, -(new Date(`${today}T00:00:00Z`).getUTCDay() || 7));
    const week = lastSunday > closed ? lastSunday : closed;
    const all = await unbilledTime(db, { from: monthsBefore(closed, MAX_MONTHS - 1), to: week, companyIds: subjectIds }, null);
    if (!all.length) return [];

    const companyIds = [...new Set(all.map((r) => r.company_id))];
    const how = await howBilled(db, [...new Set(all.map((r) => r.project_id))], companyIds);
    const clients = await db.execute(sql`
      select id, name, owner_id, default_currency from companies
      where deleted_at is null and id = any(${sql.param(companyIds)}::text[])`) as unknown as { id: string; name: string; owner_id: string | null; default_currency: string }[];
    const leads = new Map((await db.execute(sql`
      select id, lead_id from projects where lead_id is not null and id = any(${sql.param([...new Set(all.map((r) => r.project_id))])}::text[])`) as unknown as { id: string; lead_id: string }[])
      .map((p) => [p.id, p.lead_id]));
    const holders = await peopleWith(db, PERMISSIONS);
    const access = await peopleAccess(db, holders);

    const rowsOf = grouped(all, (r) => r.company_id);

    return clients.flatMap((c) => {
      const rows = rowsOf.get(c.id)!;
      const owed = rows.filter((r) => !how.paidOtherwise(r));
      const people = [...new Set([c.owner_id, ...byProject(owed).map((p) => leads.get(p.id)), ...holders])]
        .flatMap((id): Holder[] => (id && access.has(id) ? [{ id, access: access.get(id)! }] : []));
      return ofClient({ client: c, rows, owed: new Set(owed), how, people, week, closed, today });
    });
  },

  projectsOf: (f) => [...f.projects, ...(f.unrated ? [f.unrated.project] : []), ...(f.bill?.apart ?? [])].map((p) => p.id),

  describe(f, ctx) {
    return f.bill ? describeBill(f, f.bill, ctx) : describeNoRate(f, ctx);
  },
});

/* ─────────────────────────── One client ─────────────────────────── */

interface ClientHours {
  client: { id: string; name: string; default_currency: string };
  rows: UnbilledRow[];
  /** Those of them nothing else pays for. */
  owed: ReadonlySet<UnbilledRow>;
  how: HowBilled;
  /** In order of preference. */
  people: Holder[];
  /** The last day of the last finished month, and of the last finished week. */
  closed: string;
  week: string;
  today: string;
}

const rankOn = (h: Holder, r: UnbilledRow): number => projectAccessRank(h.access, { visibility: r.project_visibility, projectId: r.project_id });

function ofClient({ client: c, rows, owed, how, people, week, closed, today }: ClientHours): Match<BillFacts>[] {
  const isOwed = (r: UnbilledRow) => owed.has(r);
  const unratedOwed = rows.filter((r) => !isRated(r) && r.day <= closed && isOwed(r));
  const out: Match<BillFacts>[] = [];

  const matchOf = (h: Holder, key: string, facts: BillFacts, news: string, score: number): Match<BillFacts> => ({
    subjectType: 'company', subjectId: c.id, subjectKey: `${c.id}:${key}:${h.id}`, people: [h.id], facts, fingerprint: news, score,
  });

  const unratedShown = new Set<UnbilledRow>();
  for (const currency of [...new Set(rows.filter(isRated).map((r) => r.currency))].sort()) {
    // How this currency is billed: an invoice in another says nothing of it.
    const during = how.duringMonth(c.id, currency);
    const ofCurrency = rows.filter((r) => isRated(r) && r.currency === currency);
    const oldest = ofCurrency.find(isOwed)?.day;
    const to = oldest && during && daysBetween(oldest, today) >= DUE_DAYS ? week : closed;
    const inCurrency = ofCurrency.filter((r) => r.day <= to);
    // The first who can open enough of the work for an invoice worth making.
    for (const h of people) {
      const open = inCurrency.filter((r) => rankOn(h, r) > 0);
      if (!open.some(isOwed)) continue;
      const { from, to: until, projectIds, apart } = commonPeriod(open, isOwed, to);
      const taken = new Set(projectIds);
      const picked = open.filter((r) => taken.has(r.project_id) && r.day >= from && r.day <= until);
      const selection: TimeInvoiceSelection = { companyId: c.id, from, to: until, projectIds, grouping: 'task', currency };
      const [invoice] = timeInvoices(picked, selection, c.default_currency);
      // Hours at a rate of 0 are free on purpose: they go along on a draft and are no reason to make one.
      const priced = invoice?.lines.reduce((sum, l) => sum + (l.item.unitPrice > 0 ? l.item.quantity : 0), 0) ?? 0;
      if (!invoice || priced < MIN_HOURS) continue;

      const unrated = unratedOwed.filter((r) => rankOn(h, r) > 0 && !unratedShown.has(r));
      unrated.forEach((r) => unratedShown.add(r));
      const [most] = byProject(unrated);
      const lines = invoice.lines.map(({ item }) => ({ description: item.description, hours: item.quantity, rate: item.unitPrice, amount: lineAmount(item) }));
      const shown = lines.length > MAX_LINES ? lines.slice(0, MAX_LINES - 1) : lines;
      out.push(matchOf(h, currency, {
        companyId: c.id, company: c.name, from, to: until, hours: invoice.hours,
        projects: byProject(picked).map(({ id, name }) => ({ id, name })),
        unrated: most ? { hours: hoursIn(unrated), project: { id: most.id, name: most.name } } : null,
        hiddenHours: hoursIn(inCurrency.filter((r) => isOwed(r) && rankOn(h, r) === 0)),
        bill: {
          currency, total: invoice.totals.total, rev: linesRev(invoice), lines: shown, moreLines: lines.length - shown.length,
          apart, loose: how.looseInvoice(c.id, [...new Set(picked.map((r) => r.day))]),
        },
        canSetRate: false,
      },
      // Silent until the next month closes, however many hours are added. A client billed during
      // the month is due again once an invoice has been made, so that one is part of the news.
      during ? `bill:${closed}:${how.lastTimeInvoice(c.id, currency)}` : `bill:${closed}`,
      billScore(priced, daysBetween(picked[0]!.day, today))));
      break;
    }
  }
  if (out.length) return out;

  // Nothing can be billed yet: what is missing is the rate.
  for (const h of people) {
    const open = unratedOwed.filter((r) => rankOn(h, r) > 0);
    if (hoursIn(open) < MIN_HOURS) continue;
    const maySet = h.access.permissions.has('time.manage') || h.access.permissions.has('finance.settings');
    // First the projects this person can set a rate on.
    const projects = byProject(open).map((p) => ({ ...p, settable: maySet && rankOn(h, p.rows[0]!) >= 3 }))
      .sort((a, b) => Number(b.settable) - Number(a.settable));
    return [matchOf(h, 'no-rate', {
      companyId: c.id, company: c.name, from: monthStart(open[0]!.day), to: closed, hours: hoursIn(open),
      projects: projects.map(({ id, name }) => ({ id, name })), unrated: null,
      hiddenHours: hoursIn(unratedOwed.filter((r) => rankOn(h, r) === 0)), bill: null, canSetRate: projects[0]!.settable,
    }, `rate:${closed}`, 58 + Math.min(4, hoursIn(open) / 10))];
  }
  return [];
}

/* ─────────────────────────── The words ─────────────────────────── */

const number = (n: number, ctx: DescribeContext): string => new Intl.NumberFormat(ctx.locale, { maximumFractionDigits: 2 }).format(n);

/** "18 hours", "17,5 години": a fraction takes the singular genitive in Ukrainian, which no plural rule gives. */
function hoursText(n: number, ctx: DescribeContext, accusative = false): string {
  const word = ctx.locale === 'uk' && !Number.isInteger(n) ? 'години'
    : plural(n, ctx.locale, { en: ['hour', 'hours'], uk: [accusative ? 'годину' : 'година', 'години', 'годин'] });
  return `${number(n, ctx)} ${word}`;
}

/** "6.5h", "6,5 год": as the Bill hours dialog writes them. */
const hoursShort = (n: number, ctx: DescribeContext): string =>
  new Intl.NumberFormat(ctx.locale, { style: 'unit', unit: 'hour', unitDisplay: ctx.locale === 'uk' ? 'short' : 'narrow', maximumFractionDigits: 2 }).format(n);

/** "November", "September–November 2025", "1–20 December": it opens a line, so "Листопад" too. */
function periodText(p: Period, ctx: DescribeContext): string {
  const wholeMonths = p.from.endsWith('-01') && addDays(p.to, 1).endsWith('-01');
  const thisYear = p.from.slice(0, 4) === ctx.today.slice(0, 4);
  const year = thisYear ? {} : { year: 'numeric' } as const;
  const format = new Intl.DateTimeFormat(ctx.locale === 'en' ? 'en-GB' : 'uk', { ...(wholeMonths ? {} : { day: 'numeric' }), month: 'long', ...year, timeZone: 'UTC' });
  const text = format.formatRange(new Date(`${p.from}T00:00:00Z`), new Date(`${p.to}T00:00:00Z`)).replace(/(\d)\s–\s(\d)/, '$1–$2');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function projectsText(projects: readonly Named[], ctx: DescribeContext): string {
  const shown = projects.length > PROJECT_NAMES + 1 ? projects.slice(0, PROJECT_NAMES) : projects;
  const rest = projects.length - shown.length;
  return shown.map((p) => p.name).join(', ') + (rest ? say(ctx, { en: ` and ${rest} more`, uk: ` і ще ${rest}` }) : '');
}

const ratesPath = (projectId: string): string => `${projectPath(projectId)}?section=settings`;

function hiddenReason(f: BillFacts, ctx: DescribeContext) {
  if (!f.hiddenHours) return [];
  const h = hoursText(f.hiddenHours, ctx);
  return [{ text: say(ctx, { en: `${h} more in projects you cannot open.`, uk: `Ще ${h} в проєктах, до яких у вас немає доступу.` }) }];
}

function describeBill(f: BillFacts, bill: NonNullable<BillFacts['bill']>, ctx: DescribeContext) {
  const total = money(bill.total, bill.currency, ctx.locale);
  const query = new URLSearchParams({ billHours: f.companyId, from: f.from, to: f.to, projects: f.projects.map((p) => p.id).join(','), currency: bill.currency });
  const more = bill.moreLines;
  return {
    title: say(ctx, {
      en: `${hoursText(f.hours, ctx)} not invoiced: ${f.company}`,
      uk: `${hoursText(f.hours, ctx, true)} не виставлено: ${f.company}`,
    }),
    href: companyPath(f.companyId),
    reasons: [
      { text: `${periodText(f, ctx)} · ${projectsText(f.projects, ctx)} · ${total}` },
      ...(bill.loose ? [{
        text: say(ctx, {
          en: `Invoice ${bill.loose.number} of ${dayText(bill.loose.issueDate, ctx)} names no project. Check that these hours are not on it.`,
          uk: `У рахунку ${bill.loose.number} від ${dayText(bill.loose.issueDate, ctx)} не вказано проєкт. Перевірте, чи немає в ньому цих годин.`,
        }),
        href: invoicePath(bill.loose.id),
      }] : []),
      ...(f.unrated ? [{
        text: say(ctx, {
          en: `Left out, with no rate: ${hoursText(f.unrated.hours, ctx)}. Set the rate in ${f.unrated.project.name}.`,
          uk: `Не враховано без ставки: ${hoursText(f.unrated.hours, ctx)}. Вкажіть її в проєкті ${f.unrated.project.name}.`,
        }),
        href: ratesPath(f.unrated.project.id),
      }] : []),
      ...bill.apart.slice(0, 1).map((p) => ({
        text: say(ctx, {
          en: `${p.name}, ${hoursText(p.hours, ctx)}: needs an invoice of its own, part of this period is billed another way.`,
          uk: `${p.name}, ${hoursText(p.hours, ctx)}: потрібен окремий рахунок, частину цього періоду оплачують інакше.`,
        }),
      })),
      ...hiddenReason(f, ctx),
    ],
    actions: [{
      id: 'create_draft',
      label: say(ctx, { en: 'Create the draft', uk: 'Створити чернетку' }),
      tool: 'create_invoice_from_time' as const,
      args: () => ({
        companyId: f.companyId, from: f.from, to: f.to, projectIds: f.projects.map((p) => p.id), grouping: 'task', currency: bill.currency,
        expectedTotal: bill.total, expectedHours: f.hours, expectedRev: bill.rev,
      }),
      preview: () => ({
        kind: 'lines' as const,
        lines: [
          ...bill.lines.map((l) => ({
            label: l.description, detail: `${hoursShort(l.hours, ctx)} × ${money(l.rate, bill.currency, ctx.locale)}`, value: money(l.amount, bill.currency, ctx.locale),
          })),
          ...(more ? [{
            label: say(ctx, {
              en: `and ${more} more ${plural(more, 'en', { en: ['line', 'lines'], uk: ['', '', ''] })}`,
              uk: `і ще ${more} ${plural(more, 'uk', { en: ['', ''], uk: ['рядок', 'рядки', 'рядків'] })}`,
            }),
          }] : []),
        ],
        total: { label: `${say(ctx, { en: 'Total', uk: 'Разом' })} · ${hoursShort(f.hours, ctx)}`, value: total },
      }),
      done: (result: { id?: string }) => ({
        text: say(ctx, { en: `Draft for ${total} created.`, uk: `Чернетку на ${total} створено.` }),
        href: result?.id ? invoicePath(result.id) : undefined,
      }),
    }, {
      id: 'edit_first',
      label: say(ctx, { en: 'Edit first', uk: 'Спершу змінити' }),
      href: `/finance?${query}`,
    }],
  };
}

function describeNoRate(f: BillFacts, ctx: DescribeContext) {
  const [first] = f.projects;
  return {
    title: say(ctx, {
      en: `${hoursText(f.hours, ctx)} without a rate: ${f.company}`,
      uk: `${hoursText(f.hours, ctx)} без ставки: ${f.company}`,
    }),
    href: companyPath(f.companyId),
    reasons: [
      { text: `${periodText(f, ctx)} · ${projectsText(f.projects, ctx)}` },
      {
        text: f.canSetRate
          ? say(ctx, { en: 'They cannot be invoiced yet. Set the hourly rate and apply it to them.', uk: 'Виставити їх поки не можна. Вкажіть погодинну ставку й застосуйте її до цих годин.' })
          : say(ctx, { en: 'They cannot be invoiced yet. A project admin can set the hourly rate.', uk: 'Виставити їх поки не можна. Погодинну ставку може вказати адмін проєкту.' }),
      },
      ...hiddenReason(f, ctx),
    ],
    actions: [f.canSetRate
      ? { id: 'set_rate', label: say(ctx, { en: 'Set the rate', uk: 'Вказати ставку' }), href: ratesPath(first!.id) }
      : { id: 'open_project', label: say(ctx, { en: 'Open the project', uk: 'Відкрити проєкт' }), href: projectPath(first!.id) }],
  };
}
