import { describe, expect, it } from 'vitest';
import { AMOUNT_HIDDEN, textWithoutAmounts } from '../amounts';
import { documentDate, documentMoney, documentNumber } from './document-format';

/** Intl separates with spaces that do not break. */
const plain = (s: string) => s.replace(/[\u00a0\u202f]/g, ' ');

describe('what a client reads, by the language of the document', () => {
  it('writes money', () => {
    expect(plain(documentMoney('33120.00', 'UAH', 'uk'))).toBe('33 120,00 грн');
    expect(plain(documentMoney(1200.5, 'EUR', 'uk'))).toBe('1 200,50 EUR');
    expect(plain(documentMoney(-33120.5, 'USD', 'uk'))).toBe('-33 120,50 USD');
    expect(plain(documentMoney(33120, 'UAH', 'en'))).toBe('UAH 33,120.00');
    expect(documentMoney('11500', 'EUR', 'en')).toBe('€11,500.00');
    expect(documentMoney(11500, 'USD', 'en')).toBe('$11,500.00');
  });

  it('shows hundredths of a currency that has none, when some are owed', () => {
    expect(documentMoney(1200, 'JPY', 'en')).toBe('¥1,200');
    expect(documentMoney('0.40', 'JPY', 'en')).toBe('¥0.40');
  });

  it('is an amount to whoever hides amounts from a messenger', () => {
    for (const language of ['uk', 'en']) for (const [amount, currency] of [[33120, 'UAH'], [1200.5, 'EUR'], [1219259258.04, 'USD']] as const) {
      expect(textWithoutAmounts(`Сума: ${documentMoney(amount, currency, language)}.`)).toBe(`Сума: ${AMOUNT_HIDDEN}.`);
    }
  });

  it('keeps an amount on one line', () => {
    for (const language of ['uk', 'en']) expect(documentMoney(1234567, 'UAH', language)).not.toContain(' ');
  });

  it('writes a day as that day, in any time zone', () => {
    expect(plain(documentDate('2026-09-28', 'uk'))).toBe('28 вересня 2026 р.');
    expect(documentDate('2026-09-28', 'en')).toBe('28 September 2026');
    expect(documentDate('2026-09-28T23:30:00.000Z', 'en')).toBe('28 September 2026');
    expect(documentDate(null, 'uk')).toBe('');
  });

  it('writes quantities and rates', () => {
    expect(documentNumber('12.50', 'uk')).toBe('12,5');
    expect(documentNumber(12.5, 'en')).toBe('12.5');
    expect(documentNumber('41.523700', 'uk')).toBe('41,5237');
  });

  it('is English for no language or an unknown one, and survives a currency that is none', () => {
    expect(documentMoney(5, 'EUR', null)).toBe('€5.00');
    expect(documentDate('2026-09-28', 'de')).toBe('28 September 2026');
    expect(documentMoney(5, 'EURO', 'uk')).toBe('5.00 EURO');
    expect(documentMoney(null, null, 'en')).toBe('$0.00');
  });
});
