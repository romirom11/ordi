/** Numbers and dates as a check's sentences need them, in the reader's language. */
import type { Bilingual, DescribeContext, SuggestionLocale } from './check';
import { localDateKey } from '../../lib/timezone';

export const say = (ctx: Pick<DescribeContext, 'locale'>, words: Bilingual): string => words[ctx.locale];

/** "12 000 EUR": the code, since a card may name several currencies and a symbol is shared by some. No cents when there are none. */
export function money(amount: number | string, currency: string, locale: SuggestionLocale): string {
  const n = Number(amount);
  const digits = Number.isInteger(n) ? 0 : 2;
  return `${new Intl.NumberFormat(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(n)} ${currency.toUpperCase()}`;
}

/** The word for `n`: [one, few, many] in Ukrainian, [one, other] in English. */
export function plural(n: number, locale: SuggestionLocale, forms: { en: [string, string]; uk: [string, string, string] }): string {
  const rule = new Intl.PluralRules(locale).select(n);
  if (locale === 'en') return forms.en[rule === 'one' ? 0 : 1];
  return forms.uk[rule === 'one' ? 0 : rule === 'few' ? 1 : 2];
}

/** Whole calendar days from `iso` (an instant, or a day) to the reader's today: 0 is today, -1 tomorrow. */
export function daysSince(iso: string, ctx: Pick<DescribeContext, 'timezone' | 'today'>): number {
  const day = iso.length === 10 ? iso : localDateKey(new Date(iso), ctx.timezone);
  return Math.round((Date.parse(`${ctx.today}T00:00:00Z`) - Date.parse(`${day}T00:00:00Z`)) / 86_400_000);
}

/** "today", "yesterday", "3 days ago", "tomorrow". */
export function ago(iso: string, ctx: DescribeContext): string {
  return new Intl.RelativeTimeFormat(ctx.locale, { numeric: 'auto' }).format(-daysSince(iso, ctx) || 0, 'day');
}

/** "24 December": the day `iso` falls on for the reader. */
export function dayText(iso: string, ctx: Pick<DescribeContext, 'locale' | 'timezone'>): string {
  const day = iso.length === 10 ? iso : localDateKey(new Date(iso), ctx.timezone);
  return new Intl.DateTimeFormat(ctx.locale === 'en' ? 'en-GB' : 'uk', { day: 'numeric', month: 'long', timeZone: 'UTC' }).format(new Date(`${day}T00:00:00Z`));
}

/** `day` moved by n calendar days. */
export function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

/** One line of somebody's text, cut to fit a card. */
export function clip(text: string, max: number): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

/** In the quotation marks of the reader's language. */
export const quote = (text: string, locale: SuggestionLocale): string => (locale === 'uk' ? `«${text}»` : `“${text}”`);

/** "4 days", with the word in its right form. */
export const days = (n: number, locale: SuggestionLocale): string =>
  `${n} ${plural(n, locale, { en: ['day', 'days'], uk: ['день', 'дні', 'днів'] })}`;
