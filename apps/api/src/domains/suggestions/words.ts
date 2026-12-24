/** Numbers and dates as a check's sentences need them, in the reader's language. */
import type { Bilingual, DescribeContext, SuggestionLocale } from './check';
import { localDateKey } from '../../lib/timezone';

export const say = (ctx: Pick<DescribeContext, 'locale'>, words: Bilingual): string => words[ctx.locale];

/** "12 000 EUR": the code, since a card may name several currencies and a symbol is shared by some. No cents when there are none. */
export function money(amount: number | string, currency: string, locale: SuggestionLocale): string {
  const n = Number(amount);
  const digits = Number.isInteger(n) ? 0 : 2;
  return `${new Intl.NumberFormat(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(n)} ${currency}`;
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
