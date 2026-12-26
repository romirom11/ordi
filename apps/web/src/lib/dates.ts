/**
 * One place that decides how a date is written and parsed.
 *
 * The choice lives on the user record (profile → preferences) and is mirrored
 * to localStorage so plain functions can format without a hook – the same trick
 * appLocale() uses for language. 'auto' defers to the app language.
 *
 * Dates that mean a calendar day (due dates, invoice dates, leave) are stored
 * and exchanged as 'yyyy-MM-dd' and must never go through `new Date(iso)`
 * unqualified: that parses as UTC midnight and shifts a day in negative
 * offsets. Use parseDay/formatDay for those and keep timestamps separate.
 */
import { DATE_FORMATS, TIME_FORMATS, type DateFormat, type TimeFormat } from '@ordi/shared';

const STORAGE_KEY = 'ordi:dateFormat';
const TIME_STORAGE_KEY = 'ordi:timeFormat';

export { DATE_FORMATS, TIME_FORMATS, type DateFormat, type TimeFormat };

export function rememberDateFormat(format: string): void {
  try { localStorage.setItem(STORAGE_KEY, format); } catch { /* private mode */ }
}

export function currentDateFormat(): DateFormat {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw && (DATE_FORMATS as readonly string[]).includes(raw)) return raw as DateFormat;
  } catch { /* private mode */ }
  return 'auto';
}

export function rememberTimeFormat(format: string): void {
  try { localStorage.setItem(TIME_STORAGE_KEY, format); } catch { /* private mode */ }
}

export function currentTimeFormat(): TimeFormat {
  try {
    const raw = localStorage.getItem(TIME_STORAGE_KEY);
    if (raw && (TIME_FORMATS as readonly string[]).includes(raw)) return raw as TimeFormat;
  } catch { /* private mode */ }
  return 'auto';
}

/** Whether times are written with AM/PM: the person's choice, or their language's habit. */
export function uses12HourClock(format: TimeFormat = currentTimeFormat()): boolean {
  if (format !== 'auto') return format === '12h';
  const cycle = new Intl.DateTimeFormat(appLocale(), { hour: 'numeric' }).resolvedOptions().hourCycle;
  return cycle === 'h11' || cycle === 'h12';
}

/** BCP-47 locale matching the APP language (not the browser). */
export function appLocale(): string | undefined {
  try {
    const l = localStorage.getItem('ordi:locale');
    if (l === 'uk') return 'uk-UA';
    if (l === 'en') return 'en-US';
  } catch { /* private mode */ }
  return undefined;
}

/**
 * The day every week in the app starts on (0 = Sunday, 1 = Monday), whatever
 * the language. Calendars, week views and week totals all read it through
 * startOfWeek, monthGrid and weekdayLabels; none of them works it out itself.
 */
const WEEK_STARTS_ON = 1;

/* ────────────────────────── Day values (yyyy-MM-dd) ────────────────────────── */

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})/;

/** Parse a stored value into a LOCAL date. Accepts 'yyyy-MM-dd' and full ISO. */
export function parseDay(value?: string | Date | null): Date | null {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const m = DAY_RE.exec(value);
  if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Serialize a local date back to 'yyyy-MM-dd' without a timezone round-trip. */
export function toDayValue(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function today(): Date {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

export function isSameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

export function addMonths(date: Date, delta: number): Date {
  const d = new Date(date.getFullYear(), date.getMonth() + delta, 1);
  // Keep the day of month where the target month is long enough for it.
  const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  d.setDate(Math.min(date.getDate(), last));
  return d;
}

export function addDays(date: Date, delta: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + delta);
}

/** Local midnight of the first day of this date's week. */
export function startOfWeek(date: Date): Date {
  return addDays(date, -((date.getDay() - WEEK_STARTS_ON + 7) % 7));
}

/** The 42 cells of a month grid, padded with the neighbouring months. */
export function monthGrid(month: Date): Date[] {
  const start = startOfWeek(new Date(month.getFullYear(), month.getMonth(), 1));
  return Array.from({ length: 42 }, (_, i) => addDays(start, i));
}

export function isWeekend(date: Date): boolean {
  return date.getDay() === 0 || date.getDay() === 6;
}

/* ────────────────────────────── Formatting ────────────────────────────── */

const MONTHS_SHORT = new Map<string, string[]>();
function monthShort(date: Date): string {
  const loc = appLocale() ?? 'en';
  if (!MONTHS_SHORT.has(loc)) {
    const fmt = new Intl.DateTimeFormat(appLocale(), { month: 'short' });
    MONTHS_SHORT.set(loc, Array.from({ length: 12 }, (_, m) => fmt.format(new Date(2021, m, 1))));
  }
  return MONTHS_SHORT.get(loc)![date.getMonth()]!;
}

function applyPattern(date: Date, format: Exclude<DateFormat, 'auto'>): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const dd = pad(date.getDate());
  const MM = pad(date.getMonth() + 1);
  const yyyy = String(date.getFullYear());
  switch (format) {
    case 'dd.MM.yyyy': return `${dd}.${MM}.${yyyy}`;
    case 'dd/MM/yyyy': return `${dd}/${MM}/${yyyy}`;
    case 'MM/dd/yyyy': return `${MM}/${dd}/${yyyy}`;
    case 'yyyy-MM-dd': return `${yyyy}-${MM}-${dd}`;
    case 'd MMM yyyy': return `${date.getDate()} ${monthShort(date)} ${yyyy}`;
  }
}

/**
 * The user-facing rendering of a calendar day.
 *
 * `compact` drops the year when it is the current one – right for dense lists,
 * wrong for a field the user is about to edit. It only applies to 'auto';
 * an explicit pattern is written out in full, because that is what was asked for.
 */
export function formatDay(value?: string | Date | null, opts?: { compact?: boolean }): string {
  const date = parseDay(value);
  if (!date) return '';
  const format = currentDateFormat();
  if (format !== 'auto') return applyPattern(date, format);
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return date.toLocaleDateString(appLocale(), opts?.compact && sameYear
    ? { month: 'short', day: 'numeric' }
    : { month: 'short', day: 'numeric', year: 'numeric' });
}

/**
 * A time of day as the person reads it: "16:00" on a 24-hour clock,
 * "4:00 PM" on a 12-hour one, as their profile says (or their language, when
 * it says 'auto'). Every time the app shows goes through here, so one choice
 * holds everywhere. `seconds` adds them, for logs; `hourOnly` is for an hour
 * grid ("16:00", "4 PM"); `timeZone` reads the clock in another zone than
 * the reader's; `format` overrides the stored choice, for a preview of it.
 */
export function formatClock(value: string | Date, opts?: {
  seconds?: boolean; hourOnly?: boolean; timeZone?: string; format?: TimeFormat;
}): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const twelve = uses12HourClock(opts?.format);
  return date.toLocaleTimeString(appLocale(), {
    hourCycle: twelve ? 'h12' : 'h23',
    hour: twelve ? 'numeric' : '2-digit',
    ...(twelve && opts?.hourOnly ? {} : { minute: '2-digit' }),
    ...(opts?.seconds ? { second: '2-digit' } : {}),
    ...(opts?.timeZone ? { timeZone: opts.timeZone } : {}),
  });
}

/** What the chosen clock looks like, for the picker in the profile. */
export function timeFormatSample(format: TimeFormat): string {
  return formatClock(new Date(2026, 2, 9, 16, 30), { format });
}

/** Day plus clock, for timestamps rather than calendar days. */
export function formatDateTime(value?: string | Date | null): string {
  const date = value instanceof Date ? value : value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return '';
  return `${formatDay(date)}, ${formatClock(date)}`;
}

/** Month heading in the calendar, e.g. "July 2026". */
export function formatMonthTitle(date: Date): string {
  return date.toLocaleDateString(appLocale(), { month: 'long', year: 'numeric' });
}

/** Short weekday names, ordered from the first day of the week. */
export function weekdayLabels(): string[] {
  const fmt = new Intl.DateTimeFormat(appLocale(), { weekday: 'short' });
  // 2021-08-01 was a Sunday, which makes the offset arithmetic obvious.
  return Array.from({ length: 7 }, (_, i) => fmt.format(new Date(2021, 7, 1 + ((WEEK_STARTS_ON + i) % 7))));
}

/** What the chosen format looks like, for the picker in settings. */
export function formatSample(format: DateFormat): string {
  const sample = new Date(2026, 2, 9);
  return format === 'auto'
    ? sample.toLocaleDateString(appLocale(), { month: 'short', day: 'numeric', year: 'numeric' })
    : applyPattern(sample, format);
}

/**
 * Read back what the user typed. Accepts the active pattern first, then the
 * other separators and ISO, so pasting a date from elsewhere still lands.
 */
export function parseTyped(input: string): Date | null {
  const text = input.trim();
  if (!text) return null;

  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text);
  if (iso) return build(Number(iso[1]), Number(iso[2]), Number(iso[3]));

  const parts = /^(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})$/.exec(text);
  if (parts) {
    const a = Number(parts[1]);
    const b = Number(parts[2]);
    let year = Number(parts[3]);
    if (year < 100) year += 2000;
    // Month-first only where that is the active format and the value allows it.
    const monthFirst = currentDateFormat() === 'MM/dd/yyyy' || a > 12;
    return monthFirst && a <= 12 ? build(year, a, b) : build(year, b, a);
  }
  return null;
}

function build(year: number, month: number, day: number): Date | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const d = new Date(year, month - 1, day);
  // Rejects 31 February and friends, which JS would silently roll over.
  return d.getMonth() === month - 1 && d.getDate() === day ? d : null;
}

/**
 * Every IANA zone the runtime knows. The profile used to take a typed string,
 * so a zone had to be spelled the way the database spells it ("Europe/Kyiv",
 * not "Kyiv" or "GMT+3") with nothing to check it against.
 *
 * `Intl.supportedValuesOf` is ES2022; the fallback covers the engines that
 * lack it with the zones an agency is likely to sit in, and the value already
 * stored is always offered whatever the list says.
 */
const FALLBACK_ZONES = [
  'UTC', 'Europe/Kyiv', 'Europe/Warsaw', 'Europe/Berlin', 'Europe/London', 'Europe/Lisbon',
  'Europe/Madrid', 'Europe/Rome', 'Europe/Amsterdam', 'Europe/Prague', 'Europe/Bucharest',
  'America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles', 'America/Toronto',
  'America/Sao_Paulo', 'Asia/Dubai', 'Asia/Jerusalem', 'Asia/Singapore', 'Asia/Tokyo',
  'Australia/Sydney',
];

export const TIME_ZONES: string[] = (() => {
  const supported = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf;
  try {
    const zones = supported?.('timeZone');
    if (zones?.length) return zones;
  } catch { /* older engine */ }
  return FALLBACK_ZONES;
})();

/** "GMT+3" for a zone, so the list reads as offsets and not only as city names. */
export function offsetLabel(timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'shortOffset' }).formatToParts(new Date());
    return parts.find((p) => p.type === 'timeZoneName')?.value ?? '';
  } catch {
    return '';
  }
}

/** The zone the browser is in – offered as the default when nothing is stored. */
export function guessTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/* ────────────────────────── Clock values (HH:mm) ────────────────────────── */

/**
 * A typed time of day as 'HH:mm' on a 24-hour clock, or null when it is not
 * one. Takes what people type in a hurry: "9", "930", "0930", "9:30",
 * "9.30", "21 05", and on either clock an AM/PM mark: "4pm", "4:30 PM",
 * "12 am", "4:30 пп". The browser's own time control is not used for this,
 * because it follows the browser's language rather than the person's choice.
 */
export function readTypedTime(input: string): string | null {
  let s = input.trim().toLowerCase();
  // a, am, a.m. (p likewise) and the Ukrainian дп / пп; the space before is optional.
  const mark = /\s*(?:([ap])\.?(?:m\.?)?|([дп])п)$/.exec(s);
  let meridiem: 'am' | 'pm' | null = null;
  if (mark) {
    const letter = mark[1] ?? mark[2];
    meridiem = letter === 'a' || letter === 'д' ? 'am' : 'pm';
    s = s.slice(0, mark.index);
  }
  let h: number;
  let m: number;
  const sep = /^(\d{1,2})\s*[:.\s]\s*(\d{1,2})$/.exec(s);
  if (sep) {
    h = Number(sep[1]);
    m = Number(sep[2]);
    if (sep[2]!.length === 1) m *= 10;
  } else if (/^\d{1,4}$/.test(s)) {
    if (s.length <= 2) { h = Number(s); m = 0; } else { h = Number(s.slice(0, -2)); m = Number(s.slice(-2)); }
  } else {
    return null;
  }
  if (meridiem) {
    if (h < 1 || h > 12) return null;
    h = (h % 12) + (meridiem === 'pm' ? 12 : 0);
  }
  if (h > 23 || m > 59) return null;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(h)}:${pad(m)}`;
}

/**
 * A stored 'HH:mm' written for a time field, on the person's clock:
 * "16:30" or "4:30 PM". Plain spaces, so what is shown can be typed back.
 */
export function formatTimeValue(value: string): string {
  const read = /^(\d{2}):(\d{2})$/.exec(value);
  if (!read || !uses12HourClock()) return value;
  return formatClock(new Date(2000, 0, 1, Number(read[1]), Number(read[2]))).replace(/\s/g, ' ');
}

/**
 * A whole hour of the day in a list of hours: "16:00" or "4:00 PM". 24 is the
 * end of the day: "24:00", or midnight on a 12-hour clock.
 */
export function formatHour(hour: number): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return uses12HourClock() ? formatTimeValue(`${pad(hour % 24)}:00`) : `${pad(hour)}:00`;
}
