/** Taking amounts of money out of what a messenger turn reads (plan 2026-12-24-006, KD7). */
import { describe, expect, it } from 'vitest';
import { AMOUNT_HIDDEN, isMoneyKey, resultTextWithoutAmounts, textWithoutAmounts, withoutAmounts } from './amounts';

describe('fields', () => {
  it('drops what a name says is money, however deep, and keeps the rest', () => {
    const { value, removed } = withoutAmounts({
      id: 'd1', title: 'Website for 5000', amount: '12000.00', currency: 'EUR', hoursLogged: 12,
      items: [{ unitPrice: 10, quantity: 2 }], receivables: { total: 5, overdue: 3, oldestDueDate: null }, budget: null,
    });
    expect(value).toEqual({ id: 'd1', title: 'Website for 5000', currency: 'EUR', hoursLogged: 12, items: [{ quantity: 2 }], receivables: { oldestDueDate: null } });
    expect(removed).toBeGreaterThan(3);
  });

  it('reads a total as money beside a currency only', () => {
    expect(withoutAmounts({ total: 7, tasks: 3 }).value).toEqual({ total: 7, tasks: 3 });
    expect(withoutAmounts({ total: 7, currency: 'EUR' }).value).toEqual({ currency: 'EUR' });
  });

  it('drops a custom field that holds a number, or whose text or name is an amount', () => {
    expect(withoutAmounts({ customFields: { size: 5000, budget: 'about 5k', segment: 'b2b', deal: '5 000 EUR', vip: true } }).value)
      .toEqual({ customFields: { segment: 'b2b', vip: true } });
  });

  it('keeps a budget of hours, and drops the one of money beside it', () => {
    expect(withoutAmounts({ hours: { budget: 120, used: 30, share: 0.25 }, money: { budget: 5000, used: 10, currency: 'EUR' }, budget: 5000 }).value)
      .toEqual({ hours: { budget: 120, used: 30, share: 0.25 }, money: { currency: 'EUR' } });
    expect(withoutAmounts({ hours: { rate: 90, budget: 120 } }).value).toEqual({ hours: { budget: 120 } });
  });

  it('drops the value of a form\'s field that is named for money', () => {
    expect(withoutAmounts({ fields: [{ key: 'budget', value: '12000' }, { key: 'name', value: 'Site 2' }] }).value).toEqual({ fields: [{ key: 'budget' }, { key: 'name', value: 'Site 2' }] });
  });

  it('knows the names', () => {
    for (const k of ['amount', 'hourlyRate', 'cost_rate', 'unitPrice', 'monthlyBudgetUsd', 'exchangeRate', 'salaryRange']) expect(isMoneyKey(k), k).toBe(true);
    for (const k of ['title', 'estimate', 'completionRate', 'position', 'operate', 'accountId']) expect(isMoneyKey(k), k).toBe(false);
  });
});

describe('sentences', () => {
  it('hides the amount and leaves other figures', () => {
    for (const [text, clean] of [
      ['Acme · 12 000 EUR · won yesterday', `Acme · ${AMOUNT_HIDDEN} · won yesterday`],
      ['Pay $1,200.50 by 12 May', `Pay ${AMOUNT_HIDDEN} by 12 May`],
      ['Рахунок на 300 грн прострочено 5 днів', `Рахунок на ${AMOUNT_HIDDEN} прострочено 5 днів`],
      ['12 000 of 20 000 EUR used in May', `${AMOUNT_HIDDEN} of ${AMOUNT_HIDDEN} used in May`],
      ['Використано 12 000 з 20 000 грн', `Використано ${AMOUNT_HIDDEN} з ${AMOUNT_HIDDEN}`],
      ['WEB-12 is 3 days late, 2 of 5 done', 'WEB-12 is 3 days late, 2 of 5 done'],
      ['HTTP 404 on /page', 'HTTP 404 on /page'],
    ]) expect(textWithoutAmounts(text!)).toBe(clean);
  });
});

describe('a result as text', () => {
  it('is read as JSON, or as a sentence when it is one', () => {
    expect(resultTextWithoutAmounts('{"id":"d","amount":5}')).toEqual({ text: '{"id":"d"}', removed: 1 });
    expect(resultTextWithoutAmounts('It costs 5 EUR').text).toBe(`It costs ${AMOUNT_HIDDEN}`);
    // Typed by a person, it stays; written by ordi, it goes.
    expect(resultTextWithoutAmounts('{"body":"for 5 EUR"}').text).toBe('{"body":"for 5 EUR"}');
    expect(resultTextWithoutAmounts('{"body":"for 5 EUR"}', { sentences: true }).text).toContain(AMOUNT_HIDDEN);
  });

  it('lets nothing of a JSON cut short through', () => {
    expect(resultTextWithoutAmounts('{"title":"Deal","amount":73310,"te')).toEqual({ text: AMOUNT_HIDDEN, removed: 1 });
  });
});
