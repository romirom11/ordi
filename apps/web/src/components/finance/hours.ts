import { appLocale } from '../../lib/dates';

const formats = new Map<string, Intl.NumberFormat>();

/** Hours as an invoice counts them: "12.5h", "12,5 год". */
export function fmtBillableHours(hours: number): string {
  const locale = appLocale();
  const key = locale ?? '';
  // The narrow Ukrainian unit is "г", which reads as grams.
  const unitDisplay = key.startsWith('uk') ? 'short' : 'narrow';
  if (!formats.has(key)) formats.set(key, new Intl.NumberFormat(locale, { style: 'unit', unit: 'hour', unitDisplay, maximumFractionDigits: 2 }));
  return formats.get(key)!.format(hours);
}
