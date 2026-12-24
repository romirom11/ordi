/** What the budget card says, in the app's language. Imported for its strings as well. */
import type { BudgetGap, BudgetPart, ProjectBudgetHours, ProjectBudgetMoney, ProjectBudgetView } from '@ordi/shared';
import { appLocale, parseDay } from '../../../lib/dates';
import { extendDict } from '../../../lib/i18n';
import { fmtBillableHours } from '../../finance/hours';

extendDict({
  en: {
    'budget.title': 'Budget',
    'budget.set': 'Set a budget',
    'budget.edit': 'Edit the budget',
    'budget.details': 'Budget details',
    'budget.ofBudget': '{used} of {budget}',
    'budget.line': '{of}, about {forecast} at the end',
    'budget.lineMonth': '{of}, about {forecast} by the end of the month',
    'budget.used': '{pct}% used',
    'budget.usedForecast': '{pct}% used, about {forecast} at the end',
    'budget.usedForecastMonth': '{pct}% used, about {forecast} by the end of the month',
    'budget.usedUp': 'Used up: {of}',
    'budget.usedUpForecast': 'Used up, about {forecast} at the end',
    'budget.usedUpForecastMonth': 'Used up, about {forecast} by the end of the month',
    'budget.runsOut': 'Runs out about {day}',
    'budget.runsOutEarly': 'Runs out about {day}, {early} before the end',
    'budget.noForecast': 'No forecast yet: {why}',
    'budget.gap.no_end_date': 'set an end date',
    'budget.gap.end_date_passed': 'the end date has passed, move it',
    'budget.gap.too_few_estimates': 'estimate the open tasks',
    'budget.gap.too_little_work': 'too little time is logged to see the pace',
    'budget.gap.no_rate': 'set an hourly rate',
    'budget.or': 'or',
    'budget.notCounted': 'Not counted: {what}',
    'budget.unrated': '{h} without a rate',
    'budget.notBillable': '{h} not billable',
    'budget.money': 'Money',
    'budget.hours': 'Hours',
    'budget.period.total': 'Whole project',
    'budget.period.month': 'Each month',
    'budget.period.mixed': 'Money: {money}, hours: {hours}',
    'budget.expenses': 'Expenses',
    'budget.setFirst': 'As set',
    'budget.usedTotal': 'Used',
    'budget.billable': 'Billable hours',
    'budget.ahead.estimates': 'Left on open tasks, by the estimates',
    'budget.ahead.pace': 'Until the end, at {h} a week',
    'budget.ahead.paceMonth': 'Until the end of the month, at {h} a week',
    'budget.atEnd': 'At the end, about',
    'budget.atMonthEnd': 'At the end of the month, about',
    'budget.setRate': 'Set the rate',
    'budget.section.apart': 'Not counted in the budget',
    'budget.otherCurrency': 'In {currency}',
    'budget.section.cost': 'What it costs us',
    'budget.labor': 'Labor',
    'budget.margin': 'Margin on the hours',
    'budget.amount': 'Amount before tax',
    'budget.periodField': 'Budget for',
    'budget.remove': 'Remove',
    'budget.removeTitle': 'Remove the budget?',
    'budget.removeBody': 'Logged hours and expenses stay.',
    'budget.invalid': 'Enter an amount or hours above 0.',
    'budget.conflict': 'Somebody has just changed the budget. Here it is as it is now.',
  },
  uk: {
    'budget.title': 'Бюджет',
    'budget.set': 'Задати бюджет',
    'budget.edit': 'Змінити бюджет',
    'budget.details': 'Деталі бюджету',
    'budget.ofBudget': '{used} з {budget}',
    'budget.line': '{of}, наприкінці близько {forecast}',
    'budget.lineMonth': '{of}, до кінця місяця близько {forecast}',
    'budget.used': 'Використано {pct}%',
    'budget.usedForecast': 'Використано {pct}%, наприкінці буде близько {forecast}',
    'budget.usedForecastMonth': 'Використано {pct}%, до кінця місяця буде близько {forecast}',
    'budget.usedUp': 'Вичерпано: {of}',
    'budget.usedUpForecast': 'Вичерпано, наприкінці буде близько {forecast}',
    'budget.usedUpForecastMonth': 'Вичерпано, до кінця місяця буде близько {forecast}',
    'budget.runsOut': 'Закінчиться приблизно {day}',
    'budget.runsOutEarly': 'Закінчиться приблизно {day}, за {early} до кінця',
    'budget.noForecast': 'Прогнозу ще немає: {why}',
    'budget.gap.no_end_date': 'вкажіть дату завершення',
    'budget.gap.end_date_passed': 'дата завершення минула, перенесіть її',
    'budget.gap.too_few_estimates': 'оцініть відкриті задачі',
    'budget.gap.too_little_work': 'замало записаного часу, щоб побачити темп',
    'budget.gap.no_rate': 'вкажіть погодинну ставку',
    'budget.or': 'або',
    'budget.notCounted': 'Не враховано: {what}',
    'budget.unrated': '{h} без ставки',
    'budget.notBillable': '{h} неоплачуваних',
    'budget.money': 'Гроші',
    'budget.hours': 'Години',
    'budget.period.total': 'Увесь проєкт',
    'budget.period.month': 'Кожен місяць',
    'budget.period.mixed': 'Гроші: {money}, години: {hours}',
    'budget.expenses': 'Витрати',
    'budget.setFirst': 'Задано',
    'budget.usedTotal': 'Використано',
    'budget.billable': 'Оплачувані години',
    'budget.ahead.estimates': 'Лишилося у відкритих задачах, за оцінками',
    'budget.ahead.pace': 'До завершення, якщо {h} на тиждень',
    'budget.ahead.paceMonth': 'До кінця місяця, якщо {h} на тиждень',
    'budget.atEnd': 'Наприкінці, приблизно',
    'budget.atMonthEnd': 'На кінець місяця, приблизно',
    'budget.setRate': 'Вказати ставку',
    'budget.section.apart': 'Не враховано в бюджеті',
    'budget.otherCurrency': 'У {currency}',
    'budget.section.cost': 'Скільки це коштує нам',
    'budget.labor': 'Праця',
    'budget.margin': 'Маржа на годинах',
    'budget.amount': 'Сума без податку',
    'budget.periodField': 'Бюджет на',
    'budget.remove': 'Прибрати',
    'budget.removeTitle': 'Прибрати бюджет?',
    'budget.removeBody': 'Записані години й витрати залишаться.',
    'budget.invalid': 'Вкажіть суму або години, більші за 0.',
    'budget.conflict': 'Хтось щойно змінив бюджет. Ось яким він є тепер.',
  },
});

export const budgetKey = (projectId: string) => ['project-budget', projectId];

export type Part = ProjectBudgetHours | ProjectBudgetMoney;
type T = (key: string, fallback?: string) => string;

export const isMoney = (p: Part): p is ProjectBudgetMoney => 'currency' in p;

/** The parts somebody set, the one that matters more first. */
export function partsOf(view: ProjectBudgetView): Part[] {
  const RANK = { ok: 0, high: 1, forecast_over: 2, used_up: 3 } as const;
  const weight = (p: Part): number => RANK[p.state] * 100 + Math.max(p.share ?? 0, (p.forecast ?? 0) / (p.budget ?? 1));
  return [view.money, view.hours].filter((p): p is Part => !!p && p.budget !== null).sort((a, b) => weight(b) - weight(a));
}

/** Hours that never part from their unit at the end of a line. */
const hoursOf = (n: number): string => fmtBillableHours(n).replace(/ /g, '\u00a0');

/** No cents: a budget is read at a glance, and a forecast is a guess. */
export function round(n: number, p: Part): string {
  if (!isMoney(p)) return hoursOf(Math.round(n * 10) / 10);
  return new Intl.NumberFormat(appLocale(), { style: 'currency', currency: p.currency, maximumFractionDigits: 0 }).format(n);
}
/** "76 of 100h", "$6,080 of $8,000", "6 080 з 8 000 USD": a unit that follows its number is said once. */
export const ofBudget = (p: Part, t: T): string => fill(t('budget.ofBudget'), { used: round(p.used, p).replace(/\D+$/, ''), budget: round(p.budget!, p) });
/** What is only expected: whole hours, whole money. */
export const about = (n: number, p: Part): string => round(Math.round(n), p);

/** 99.6% is not yet all of it. */
export function percent(p: BudgetPart): number {
  const share = p.share ?? 0;
  return share < 1 ? Math.min(99, Math.round(share * 100)) : Math.round(share * 100);
}

export const fill = (text: string, values: Record<string, string | number>): string => text.replace(/\{(\w+)\}/g, (_, k: string) => String(values[k] ?? ''));

/** "76% used, about 116h at the end" */
export function sentence(p: Part, t: T): string {
  const month = p.period === 'month' ? 'Month' : '';
  const used = p.state === 'used_up';
  // Finished, or every task done: what is used is all there will be.
  if (p.forecast === null || p.hoursAhead === 0) return fill(t(used ? 'budget.usedUp' : 'budget.used'), { pct: percent(p), of: ofBudget(p, t) });
  return fill(t(`budget.${used ? 'usedUp' : 'used'}Forecast${month}`), { pct: percent(p), forecast: about(p.forecast, p) });
}

/** The part beside the main one, in a line: "6 080 of 8 000 USD, about 9 280 USD at the end". */
export function line(p: Part, t: T): string {
  if (p.forecast === null || p.hoursAhead === 0) return ofBudget(p, t);
  return fill(t(p.period === 'month' ? 'budget.lineMonth' : 'budget.line'), { of: ofBudget(p, t), forecast: about(p.forecast, p) });
}

/** "December", for a budget of each month. */
export const monthOf = (p: BudgetPart): string | null =>
  p.month && new Intl.DateTimeFormat(appLocale(), { month: 'long' }).format(parseDay(`${p.month}-01`)!);

const unit = (n: number, of: 'day' | 'week'): string => new Intl.NumberFormat(appLocale(), { style: 'unit', unit: of, unitDisplay: 'long' }).format(n);

/** "Runs out about 14 January, 3 weeks before the end" */
export function runsOut(p: BudgetPart, t: T): string | null {
  if (!p.runsOut) return null;
  const day = parseDay(p.runsOut)!.toLocaleDateString(appLocale(), { day: 'numeric', month: 'long' });
  // A month ends when it ends: there is no need to say how far off that is.
  if (p.daysEarly === null || p.period === 'month') return fill(t('budget.runsOut'), { day });
  return fill(t('budget.runsOutEarly'), { day, early: p.daysEarly < 14 ? unit(p.daysEarly, 'day') : unit(Math.round(p.daysEarly / 7), 'week') });
}

/** What would give it a forecast: "estimate the open tasks, or set an end date". */
export function noForecast(p: BudgetPart, t: T): string | null {
  if (!p.missing.length || p.state === 'used_up') return null;
  const has = (g: BudgetGap) => p.missing.includes(g);
  // With little work so far an end date alone gives nothing; and waiting is no advice next to something to do.
  const why = p.missing.filter((g) => (g === 'no_end_date' ? !(has('too_little_work') && has('too_few_estimates')) : g !== 'too_little_work' || p.missing.length === 1));
  return fill(t('budget.noForecast'), { why: why.map((g) => t(`budget.gap.${g}`)).join(`, ${t('budget.or')} `) });
}

/** Hours without a rate, amounts in other currencies, hours that are not billable: named, in no total, and all of one period, the money's when there is money. */
export function notCounted(view: ProjectBudgetView, t: T): string[] {
  const { money } = view;
  const { notBillable } = money ?? view.hours;
  return [
    ...(money?.unratedHours ? [fill(t('budget.unrated'), { h: hoursOf(money.unratedHours) })] : []),
    ...(money?.otherCurrencies ?? []).map((o) => new Intl.NumberFormat(appLocale(), { style: 'currency', currency: o.currency, maximumFractionDigits: 0 }).format(o.amount)),
    ...(notBillable ? [fill(t('budget.notBillable'), { h: hoursOf(notBillable) })] : []),
  ];
}
