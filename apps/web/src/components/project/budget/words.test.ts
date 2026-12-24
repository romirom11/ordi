/** What the budget card says, from the numbers of the API to a sentence. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BudgetPart, ProjectBudgetView } from '@ordi/shared';
import { translate } from '../../../lib/i18n';
import { line, noForecast, notCounted, ofBudget, partsOf, percent, runsOut, sentence, type Part } from './words';

const speak = (locale: string) => vi.stubGlobal('localStorage', { getItem: () => locale });
/** Numbers keep to their units with spaces that do not break. */
const said = (s: string | null) => s?.replace(/\s/g, ' ');

const part = (over: Partial<BudgetPart> = {}): BudgetPart => ({
  period: 'total', month: null, budget: 100, used: 76, share: 0.76, forecast: 116, basis: 'estimates', hoursAhead: 40,
  missing: [], runsOut: null, daysEarly: null, state: 'forecast_over', ...over,
});
const hours = (over: Partial<BudgetPart> = {}): Part => ({ ...part(over), set: 100, changes: [], notBillable: 0 });
const money = (over: Partial<BudgetPart> = {}) => ({
  ...part({ budget: 8000, used: 6080, forecast: 9280, ...over }),
  currency: 'USD', set: 8000, changes: [], otherChanges: [], work: 6080, expenses: 0, rates: [], ratePerHour: 80, unratedHours: 0, notBillable: 0, otherCurrencies: [],
});

beforeEach(() => speak('en'));

describe('the budget in words', () => {
  it('says how much is used and what it comes to', () => {
    expect(sentence(hours(), translate)).toBe('76% used, about 116h at the end');
    expect(line(money(), translate)).toBe('$6,080 of $8,000, about $9,280 at the end');
    expect(sentence(hours({ state: 'used_up', used: 120, share: 1.2, forecast: 120, hoursAhead: 0 }), translate)).toBe('Used up: 120 of 100h');
    speak('uk');
    expect(said(sentence(hours(), translate))).toBe('Використано 76%, наприкінці буде близько 116 год');
    expect(said(ofBudget(money(), translate))).toBe('6 080 з 8 000 USD');
  });

  it('is not all used at 99.6%, nor 75% at 75.99%', () => {
    expect([0.996, 0.7599, 1, 1.153].map((share) => percent(part({ share })))).toEqual([99, 76, 100, 115]);
  });

  it('says the day it runs out, by days when near and by weeks when not', () => {
    expect(runsOut(part({ runsOut: '2027-01-05', daysEarly: 9 }), translate)).toBe('Runs out about January 5, 9 days before the end');
    expect(runsOut(part({ runsOut: '2027-01-05', daysEarly: 44 }), translate)).toBe('Runs out about January 5, 6 weeks before the end');
    expect(runsOut(part({ period: 'month', runsOut: '2026-12-30', daysEarly: 1 }), translate)).toBe('Runs out about December 30');
  });

  it('says what would give it a forecast', () => {
    const lacks = (...missing: BudgetPart['missing']) => noForecast(part({ missing, forecast: null, state: 'ok' }), translate);
    expect(lacks('too_few_estimates', 'no_end_date')).toBe('No forecast yet: estimate the open tasks, or set an end date');
    expect(lacks('too_few_estimates', 'no_end_date', 'too_little_work')).toBe('No forecast yet: estimate the open tasks');
    expect(lacks('too_little_work')).toBe('No forecast yet: too little time is logged to see the pace');
  });

  it('puts the part that is worse first, and names what is in no total', () => {
    const view = {
      projectId: 'p', rev: 'r', hours: { ...part({ state: 'ok', share: 0.4, forecast: 60 }), set: 100, changes: [], notBillable: 90 }, outlook: { openTasks: 0, estimatedTasks: 0, hoursLeft: 0, hoursPerWeek: null },
      money: { ...money(), unratedHours: 4, notBillable: 5, otherCurrencies: [{ currency: 'EUR', amount: 560 }] },
    } as ProjectBudgetView;
    expect(partsOf(view).map((p) => p.budget)).toEqual([8000, 100]);
    // All of the money's period; without money, of the hours'.
    expect(notCounted(view, translate)).toEqual(['4h without a rate', '€560', '5h not billable']);
    expect(notCounted({ ...view, money: null }, translate)).toEqual(['90h not billable']);
  });
});
