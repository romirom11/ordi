/**
 * A project's budget is going (plan 2026-12-24-005, U2, R12, R13): three
 * quarters used, a forecast above it, or nothing left. The numbers are those
 * of the budget card (projects/budget.ts).
 *
 * - Once: a level is said once for a budget. What names the budget is its
 *   values as the reader sees them, so raising it starts over, whoever or
 *   whatever raised it.
 * - A card for each level and month: what grew reaches a person who has seen,
 *   put off or half filled in the one before, and that one closes by itself.
 * - Whose: the project's lead, else the client's owner, else whoever may write
 *   finance. Who may not see money gets a card about the hours that says
 *   nothing of it. When it is the money that is worse, that card goes to the
 *   next who may see it, beside the lead's.
 * - Payroll counts only for finance.read_costs. A card for anyone else is
 *   about the money without it, and when payroll makes it worse, the next who
 *   may see costs gets one of their own.
 */
import { sql } from '@ordi/db';
import {
  projectAccessRank, projectBudgetPath, projectPath,
  type AccessContext, type BudgetPart, type BudgetState, type ProjectBudgetHours, type ProjectBudgetMoney, type SuggestionReason,
} from '@ordi/shared';
import { hasPayroll, payrollExpenses } from '../../finance/payroll';
import { loadBudgets, revOf, type ProjectBudget } from '../../projects/budget';
import { peopleAccess, projectVisibilities } from '../access';
import { defineCheck, type ActionField, type DescribeContext, type FieldValues, type Match, type SuggestionAction, type SuggestionLocale } from '../check';
import { peopleWith } from '../holders';
import { SCORE } from '../scores';
import { dayText, days, money, plural, say } from '../words';

/** With no hours or expenses for this long nothing is running out: what is over then is over. */
const RECENT_DAYS = 28;

const RANK: Record<BudgetState, number> = { ok: 0, high: 1, forecast_over: 2, used_up: 3 };

/** What a card says of one part, rounded as it is said. */
interface PartFacts {
  /** Null: hours. */
  currency: string | null;
  state: BudgetState;
  month: string | null;
  budget: number;
  /** What accepted change orders add to it: raising it changes only the rest. */
  fromChanges: number;
  used: number;
  percent: number;
  forecast: number | null;
  basis: BudgetPart['basis'];
  runsOut: string | null;
  daysEarly: number | null;
}

interface Facts {
  projectId: string;
  name: string;
  state: BudgetState;
  /** Those that reached a level, the worse first. */
  parts: PartFacts[];
  hoursLeft: number;
  openTasks: number;
  hoursPerWeek: number | null;
  targetDate: string | null;
  /** Hours the money does not count. */
  unratedHours: number;
  /** The workspace has payroll and this reader's money is counted without it. */
  payrollLeftOut?: boolean;
  /** The budget these numbers are of, as this reader sees it: raising another one is refused. */
  rev: string;
  /** A project admin may raise it. */
  canRaise: boolean;
}

interface Row {
  id: string; name: string; lead_id: string | null; owner_id: string | null; target_date: string | null;
  /** Something of the last weeks besides payroll: without it the project is over for who does not see payroll. */
  running: boolean;
}

export const budgetRunningOut = defineCheck<Facts>({
  kind: 'budget_running_out',
  modules: ['time'],
  // Not a guest's, though one may lead the project: a budget is the team's own.
  permissions: ['projects.read'],
  label: { en: 'Project budget running out', uk: 'Закінчується бюджет проєкту' },
  hint: {
    en: 'Three quarters of a budget are used, or it will not be enough.',
    uk: 'Використано три чверті бюджету, або його не вистачить.',
  },
  events: { 'time.entry_created': (e) => [(e.payload as { projectId?: string }).projectId] },

  async find({ db, now, subjectIds }) {
    if (subjectIds && !subjectIds.length) return [];
    const recent = new Date(now.getTime() - RECENT_DAYS * 86_400_000).toISOString();
    const projects = await db.execute(sql`
      select p.id, p.name, p.lead_id, c.owner_id, p.target_date,
        (exists (select 1 from time_entries te where te.project_id = p.id and te.started_at > ${recent}::timestamptz)
          or exists (select 1 from expenses e where e.project_id = p.id and e.deleted_at is null and e.date > ${recent.slice(0, 10)}
            and not exists (select 1 from ${payrollExpenses} pay where pay.id = e.id))) as running
      from project_budgets pb
      join projects p on p.id = pb.project_id and p.deleted_at is null and p.status = 'active'
      left join companies c on c.id = p.company_id
      where (c.id is null or (c.deleted_at is null and c.status not in ('paused', 'archived')))
        ${subjectIds ? sql`and p.id = any(${sql.param([...subjectIds])}::text[])` : sql``}
        and (exists (select 1 from time_entries te where te.project_id = p.id and te.started_at > ${recent}::timestamptz)
          or exists (select 1 from expenses e where e.project_id = p.id and e.deleted_at is null and e.date > ${recent.slice(0, 10)}))
      order by p.id`) as unknown as Row[];
    const budgets = new Map((await loadBudgets(db, now, projects.map((p) => p.id))).map((b) => [b.projectId, b]));
    const due = projects.filter((p) => {
      const b = budgets.get(p.id)!;
      return RANK[b.hours.state] > 0 || [b.money, b.moneyWithoutPayroll].some((m) => m && RANK[m.state] > 0);
    });
    if (!due.length) return [];

    const holders = await peopleWith(db, ['finance.read', 'finance.write']);
    const access = await peopleAccess(db, [...due.flatMap((p) => [p.lead_id, p.owner_id]), ...holders]);
    const visibilities = await projectVisibilities(db, due.map((p) => p.id));
    const payroll = await hasPayroll('expense', db);
    return due.flatMap((p) => {
      const rank = (id: string): number => projectAccessRank(access.get(id)!, { visibility: visibilities.get(p.id)!, projectId: p.id });
      const people = [...new Set([p.lead_id, p.owner_id, ...holders])].filter((id): id is string => !!id && !!access.get(id)?.permissions.has('projects.read') && rank(id) > 0);
      return ofProject(p, budgets.get(p.id)!, people, access, rank, payroll);
    });
  },

  describe(f, ctx) {
    return {
      title: titleOf(f, ctx),
      href: projectPath(f.projectId),
      reasons: [...f.parts.map((p) => ({ text: partText(p, ctx) })), ...restsOn(f, ctx)],
      actions: [
        // First what it is made of: asking the client is as good an answer as raising it.
        { id: 'open_budget', label: say(ctx, { en: 'Open the budget', uk: 'Відкрити бюджет' }), href: projectBudgetPath(f.projectId) },
        ...raise(f, ctx),
      ],
    };
  },
});

/* ─────────────────────────── One project ─────────────────────────── */

const isMoney = (p: ProjectBudgetHours | ProjectBudgetMoney): p is ProjectBudgetMoney => 'currency' in p;
/** How much of it, by the forecast when that is what the level is about. */
const shareOf = (p: BudgetPart): number => (p.state === 'forecast_over' ? p.forecast! / p.budget! : p.share ?? 0);

/** What a person may see of a budget: the hours, the money without payroll, all of it. */
type Sight = 0 | 1 | 2;

function ofProject(p: Row, b: ProjectBudget, people: string[], access: ReadonlyMap<string, AccessContext>, rank: (id: string) => number, payroll: boolean): Match<Facts>[] {
  const sightOf = (id: string): Sight => {
    const { permissions } = access.get(id)!;
    return !permissions.has('finance.read') ? 0 : permissions.has('finance.read_costs') ? 2 : 1;
  };
  const partsFor = (sight: Sight): (ProjectBudgetHours | ProjectBudgetMoney)[] => {
    if (sight < 2 && !p.running) return [];
    const money = sight === 2 ? b.money : sight === 1 ? b.moneyWithoutPayroll : null;
    return [...(money ? [money] : []), ...(b.hours.budget === null ? [] : [b.hours])];
  };
  const cardFor = (id: string, sight: Sight, parts: (ProjectBudgetHours | ProjectBudgetMoney)[]): Match<Facts> => {
    const worst = [...parts].sort((x, y) => RANK[y.state] - RANK[x.state] || shareOf(y) - shareOf(x));
    const top = worst[0]!;
    const own = parts.find(isMoney);
    // Payroll is in its numbers, or is all there is to it.
    const withPay = sight === 2 && (!p.running || own?.used !== b.moneyWithoutPayroll?.used);
    return {
      // Somebody else's card may say other things: it is another card.
      subjectType: 'project', subjectId: p.id, subjectKey: [p.id, id, top.state, ...(top.month ? [top.month] : [])].join(':'), projectId: p.id, people: [id],
      permissions: [...(own ? ['finance.read' as const] : []), ...(withPay ? ['finance.read_costs' as const] : [])],
      facts: {
        projectId: p.id, name: p.name, state: top.state, parts: worst.filter((x) => RANK[x.state] > 0).map(factsOf),
        hoursLeft: Math.round(b.outlook.hoursLeft), openTasks: b.outlook.openTasks, hoursPerWeek: b.outlook.hoursPerWeek && Math.round(b.outlook.hoursPerWeek),
        targetDate: p.target_date?.slice(0, 10) || null,
        unratedHours: own ? Math.round(own.unratedHours) : 0, rev: revOf(own ? b.set : { ...b.set, money: null })!, canRaise: rank(id) >= 3,
        ...(own && sight === 1 && payroll ? { payrollLeftOut: true } : {}),
      },
      fingerprint: JSON.stringify([top.state, top.month, ...parts.map((x) => [isMoney(x) ? x.currency : 'h', x.budget])]),
      score: scoreOf(top),
    };
  };

  // The first person hears of it; one who sees more than they do gets a card of their own only when that is worse.
  const out: Match<Facts>[] = [];
  let seen = -1;
  let told = 0;
  for (const id of people) {
    const sight = sightOf(id);
    if (sight <= seen) continue;
    seen = sight;
    const parts = partsFor(sight);
    const level = Math.max(0, ...parts.map((x) => RANK[x.state]));
    if (level > told) out.push(cardFor(id, sight, parts));
    told = Math.max(told, level);
  }
  return out;
}

function scoreOf(p: BudgetPart): number {
  if (p.state === 'used_up') return SCORE.budgetUsedUp(shareOf(p));
  return p.state === 'forecast_over' ? SCORE.budgetForecastOver(shareOf(p)) : SCORE.budgetHigh(p.forecast !== null);
}

function factsOf(p: ProjectBudgetHours | ProjectBudgetMoney): PartFacts {
  const share = p.share!;
  return {
    currency: isMoney(p) ? p.currency : null, state: p.state, month: p.month, budget: p.budget!, fromChanges: Math.round((p.budget! - p.set!) * 100) / 100, used: Math.round(p.used),
    // 99.6% is not yet all of it.
    percent: share < 1 ? Math.min(99, Math.round(share * 100)) : Math.round(share * 100),
    forecast: p.forecast === null ? null : Math.round(p.forecast), basis: p.basis, runsOut: p.runsOut, daysEarly: p.daysEarly,
  };
}

/* ─────────────────────────── The words ─────────────────────────── */

const number = (n: number, ctx: DescribeContext): string => new Intl.NumberFormat(ctx.locale, { maximumFractionDigits: 2 }).format(n);
const hoursText = (n: number, ctx: DescribeContext): string => `${number(n, ctx)} ${say(ctx, { en: 'h', uk: 'год' })}`;
const amountText = (n: number, p: PartFacts, ctx: DescribeContext): string => (p.currency ? money(n, p.currency, ctx.locale) : hoursText(n, ctx));

function titleOf(f: Facts, ctx: DescribeContext): string {
  if (f.state === 'used_up') return say(ctx, { en: `Budget used up: ${f.name}`, uk: `Бюджет вичерпано: ${f.name}` });
  if (f.state === 'forecast_over') return say(ctx, { en: `The budget will not be enough: ${f.name}`, uk: `Бюджету не вистачить: ${f.name}` });
  const { percent } = f.parts[0]!;
  return say(ctx, { en: `${percent}% of the budget used: ${f.name}`, uk: `Використано ${percent}% бюджету: ${f.name}` });
}

/** "5 days", "8 weeks": a guess this far ahead is not one of days. */
const span = (n: number, locale: SuggestionLocale): string => (n < 14 ? days(n, locale)
  : new Intl.NumberFormat(locale, { style: 'unit', unit: 'week', unitDisplay: 'long' }).format(Math.round(n / 7)));

const monthText = (month: string, ctx: DescribeContext): string =>
  new Intl.DateTimeFormat(ctx.locale === 'en' ? 'en-GB' : 'uk', { month: 'long', timeZone: 'UTC' }).format(new Date(`${month}-01T00:00:00Z`));

/** "76 of 100 h used, about 116 h at the end. Runs out about 14 January, 15 days before the end" */
function partText(p: PartFacts, ctx: DescribeContext): string {
  const used = number(p.used, ctx);
  const budget = amountText(p.budget, p, ctx);
  const month = p.month && monthText(p.month, ctx);
  const forecast = p.state === 'forecast_over' ? amountText(p.forecast!, p, ctx) : null;
  const first = say(ctx, {
    en: `${used} of ${budget} used${month ? ` in ${month}` : ''}${forecast ? `, about ${forecast} ${month ? 'by the end of the month' : 'at the end'}` : ''}`,
    uk: `Використано ${used} з ${budget}${month ? ` за ${month}` : ''}${forecast ? `, ${month ? 'до кінця місяця' : 'наприкінці'} буде близько ${forecast}` : ''}`,
  });
  if (!p.runsOut) return first;
  const early = p.daysEarly && !month ? say(ctx, { en: `, ${span(p.daysEarly, 'en')} before the end`, uk: `, за ${span(p.daysEarly, 'uk')} до кінця` }) : '';
  const day = dayText(p.runsOut, ctx);
  return `${first}. ${say(ctx, { en: `Runs out about ${day}${early}`, uk: `Закінчиться приблизно ${day}${early}` })}`;
}

/** Where the forecast comes from, and what the money leaves out. */
function restsOn(f: Facts, ctx: DescribeContext): SuggestionReason[] {
  const top = f.parts[0]!;
  const out: SuggestionReason[] = [];
  if (top.state === 'forecast_over' && top.basis === 'estimates') {
    const tasks = plural(f.openTasks, ctx.locale, { en: ['open task', 'open tasks'], uk: ['відкритій задачі', 'відкритих задачах', 'відкритих задачах'] });
    out.push({ text: say(ctx, {
      en: `By the estimates: ${hoursText(f.hoursLeft, ctx)} left on ${f.openTasks} ${tasks}`,
      uk: `За оцінками: лишилося ${hoursText(f.hoursLeft, ctx)} у ${f.openTasks} ${tasks}`,
    }) });
  } else if (top.state === 'forecast_over' && f.hoursPerWeek) {
    const until = !top.month && f.targetDate ? say(ctx, { en: `, until ${dayText(f.targetDate, ctx)}`, uk: `, до ${dayText(f.targetDate, ctx)}` }) : '';
    out.push({ text: say(ctx, {
      en: `At the pace of the last four weeks: ${hoursText(f.hoursPerWeek, ctx)} a week${until}`,
      uk: `За темпом останніх чотирьох тижнів: ${hoursText(f.hoursPerWeek, ctx)} на тиждень${until}`,
    }) });
  }
  if (f.unratedHours) {
    out.push({
      text: say(ctx, { en: `Not counted: ${hoursText(f.unratedHours, ctx)} without a rate`, uk: `Не враховано: ${hoursText(f.unratedHours, ctx)} без ставки` }),
      href: `${projectPath(f.projectId)}?section=settings`,
    });
  }
  // Said of every project alike: it does not tell that this one has any.
  if (f.payrollLeftOut) out.push({ text: say(ctx, { en: 'Payroll is not counted here: you have no access to costs', uk: 'Зарплати тут не враховано: у вас немає доступу до собівартості' }) });
  return out;
}

/* ─────────────────────────── Raising it ─────────────────────────── */

/** What it comes to by the forecast, else by what is used already: up to a round number, never below what is set. */
function proposed(p: PartFacts): number {
  const target = Math.max(p.forecast ?? 0, p.used, p.budget);
  const step = p.currency ? 10 ** Math.max(1, Math.floor(Math.log10(target)) - 1) : 5;
  return Math.ceil(target / step) * step;
}

const typed = (value: string | undefined): number => Number((value ?? '').replace(/\s/g, '').replace(',', '.'));

/** Only for a part that will not be enough: three quarters used is no reason to give more. */
function raise(f: Facts, ctx: DescribeContext): SuggestionAction[] {
  const short = f.parts.filter((p) => RANK[p.state] >= RANK.forecast_over);
  if (!f.canRaise || !short.length) return [];
  const amount = short.find((p) => p.currency);
  const hours = short.find((p) => !p.currency);
  const field = (key: string, p: PartFacts, unit: Record<'en' | 'uk', string>): ActionField => ({
    key, kind: 'text', value: String(proposed(p)),
    label: say(ctx, { en: `New budget, ${unit.en} (now ${amountText(p.budget, p, ctx)})`, uk: `Новий бюджет, ${unit.uk} (зараз ${amountText(p.budget, p, ctx)})` }),
  });
  const next = (v: FieldValues) => ({
    ...(amount ? { amount: typed(v.amount), currency: amount.currency! } : {}),
    ...(hours ? { hours: typed(v.hours) } : {}),
  });
  /** The person writes the whole budget; ordi keeps what the change orders add beside it. */
  const own = (n: number, p: PartFacts) => Math.round((n - p.fromChanges) * 100) / 100;
  return [{
    id: 'raise',
    label: say(ctx, { en: 'Raise the budget', uk: 'Збільшити бюджет' }),
    submitLabel: say(ctx, { en: 'Save the budget', uk: 'Зберегти бюджет' }),
    tool: 'set_project_budget',
    editFirst: true,
    fields: [
      ...(amount ? [field('amount', amount, { en: amount.currency!, uk: amount.currency! })] : []),
      ...(hours ? [field('hours', hours, { en: 'hours', uk: 'години' })] : []),
    ],
    args: (v) => {
      const set = next(v);
      return { project: f.projectId, ...set, ...(amount ? { amount: own(set.amount!, amount) } : {}), ...(hours ? { hours: own(set.hours!, hours) } : {}), rev: f.rev };
    },
    done: (_result, v) => {
      const set = next(v);
      const text = [...(set.amount ? [money(set.amount, amount!.currency!, ctx.locale)] : []), ...(set.hours ? [hoursText(set.hours, ctx)] : [])].join(', ');
      return { text: say(ctx, { en: `The budget is now ${text}.`, uk: `Тепер бюджет: ${text}.` }), href: projectBudgetPath(f.projectId) };
    },
  }];
}
