/**
 * Amounts, dates and numbers of what a client reads: invoices, quotes and
 * change orders on their pages, in their PDFs and in the emails about them.
 * Written by the document's own language ('uk', anything else is English),
 * not by the reader's phone or the sender's settings.
 */
const isUk = (language: string | null | undefined): boolean => language === 'uk';

const formats = new Map<string, Intl.NumberFormat>();

/** "33 120,00 грн" / "UAH 33,120.00". */
export function documentMoney(amount: number | string | null | undefined, currency: string | null | undefined, language: string | null | undefined): string {
  const uk = isUk(language);
  const code = currency || 'USD';
  const value = Number(amount ?? 0);
  // Yen have no hundredths, but a tax may leave some: they are owed, so they are shown.
  const cents = Math.round(value * 100) % 100 !== 0;
  const key = `${uk}:${code}:${cents}`;
  try {
    if (!formats.has(key)) formats.set(key, new Intl.NumberFormat(uk ? 'uk-UA' : 'en-US', { style: 'currency', currency: code, currencyDisplay: uk ? 'code' : 'symbol', ...(cents ? { minimumFractionDigits: 2 } : {}) }));
    // Browsers write "грн" and Node "₴", by the version of their locale data: the word is said here.
    return formats.get(key)!.formatToParts(value).map((p) => (uk && p.type === 'currency' && p.value === 'UAH' ? 'грн' : p.value)).join('');
  } catch {
    return `${value.toFixed(2)} ${code}`;
  }
}

/** A calendar day: "28 вересня 2026 р." / "28 September 2026". The Ukrainian one ends in a full stop of its own. */
export function documentDate(day: string | null | undefined, language: string | null | undefined): string {
  const [ymd] = /^\d{4}-\d{2}-\d{2}/.exec(day ?? '') ?? [];
  if (!ymd) return day ?? '';
  return new Intl.DateTimeFormat(isUk(language) ? 'uk-UA' : 'en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${ymd}T00:00:00Z`));
}

/** A quantity, hours, a percentage or an exchange rate, as it was typed: "12,5" / "12.5". */
export function documentNumber(value: number | string | null | undefined, language: string | null | undefined): string {
  return new Intl.NumberFormat(isUk(language) ? 'uk-UA' : 'en-US', { maximumFractionDigits: 6 }).format(Number(value ?? 0));
}
