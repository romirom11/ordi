import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { formatClock, formatHour, formatTimeValue, monthGrid, readTypedTime, startOfWeek, weekdayLabels } from './dates';

describe('readTypedTime', () => {
  it('reads a 24-hour clock with or without a separator', () => {
    expect(readTypedTime('09:30')).toBe('09:30');
    expect(readTypedTime('9:30')).toBe('09:30');
    expect(readTypedTime('9.30')).toBe('09:30');
    expect(readTypedTime('21 05')).toBe('21:05');
    expect(readTypedTime('930')).toBe('09:30');
    expect(readTypedTime('2130')).toBe('21:30');
    expect(readTypedTime(' 17 ')).toBe('17:00');
  });

  it('reads one digit after the separator as tens of minutes', () => {
    expect(readTypedTime('9:3')).toBe('09:30');
  });

  it('reads an AM/PM mark, in English or Ukrainian', () => {
    expect(readTypedTime('4pm')).toBe('16:00');
    expect(readTypedTime('4:30 PM')).toBe('16:30');
    expect(readTypedTime('4:30\u202fPM')).toBe('16:30');
    expect(readTypedTime('10:00 a.m.')).toBe('10:00');
    expect(readTypedTime('12 am')).toBe('00:00');
    expect(readTypedTime('12:15 pm')).toBe('12:15');
    expect(readTypedTime('4:30 пп')).toBe('16:30');
    expect(readTypedTime('9 дп')).toBe('09:00');
  });

  it('refuses what is not a time of day', () => {
    for (const bad of ['', '24:00', '12:60', '13:00 PM', '0 am', 'noon', '12345', '1:2:3', 'pm']) {
      expect(readTypedTime(bad), bad).toBeNull();
    }
  });
});

describe('the week', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([['en', 'Mon', 'Sun'], ['uk', 'пн', 'нд']])('starts on Monday in %s', (locale, first, last) => {
    vi.stubGlobal('localStorage', { getItem: (key: string) => (key === 'ordi:locale' ? locale : null) });
    const labels = weekdayLabels();
    expect([labels[0], labels[6]]).toEqual([first, last]);
    // December 2026 starts on a Tuesday; 6 December is a Sunday.
    expect(monthGrid(new Date(2026, 11, 15))[0]).toEqual(new Date(2026, 10, 30));
    expect(startOfWeek(new Date(2026, 11, 6, 18, 30))).toEqual(new Date(2026, 10, 30));
  });
});

describe('formatClock', () => {
  const at = new Date(2026, 11, 4, 16, 5, 9);
  const as = (locale: string, timeFormat?: string) => vi.stubGlobal('localStorage', {
    getItem: (key: string) => (key === 'ordi:locale' ? locale : key === 'ordi:timeFormat' ? timeFormat ?? null : null),
  });
  const plain = (s: string) => s.replace(/\s/g, ' ');
  afterEach(() => vi.unstubAllGlobals());

  it('follows the language when the profile says auto', () => {
    as('en');
    expect(plain(formatClock(at))).toBe('4:05 PM');
    as('uk');
    expect(formatClock(at)).toBe('16:05');
  });

  it('keeps a 24-hour clock in English when the profile asks for it', () => {
    as('en', '24h');
    expect(formatClock(at)).toBe('16:05');
    expect(formatClock(new Date(2026, 11, 4, 0, 30))).toBe('00:30');
    expect(formatClock(at, { seconds: true })).toBe('16:05:09');
  });

  it('keeps a 12-hour clock in Ukrainian when the profile asks for it', () => {
    as('uk', '12h');
    expect(plain(formatClock(at))).toMatch(/^4:05 \S+$/);
  });

  it('writes an hour grid as hours', () => {
    as('en', '12h');
    expect(plain(formatClock(at, { hourOnly: true }))).toBe('4 PM');
    as('en', '24h');
    expect(formatClock(new Date(2026, 11, 4, 16), { hourOnly: true })).toBe('16:00');
  });

  it('reads the clock in another zone when asked', () => {
    as('en', '24h');
    expect(formatClock('2026-12-02T14:00:00Z', { timeZone: 'America/New_York' })).toBe('09:00');
  });

  it('writes nothing for a value that is not a time', () => {
    expect(formatClock('not a date')).toBe('');
  });
});

describe('formatTimeValue', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('writes a field value on the person\'s clock, in a form it reads back', () => {
    vi.stubGlobal('localStorage', { getItem: (key: string) => (key === 'ordi:locale' ? 'en' : key === 'ordi:timeFormat' ? '12h' : null) });
    expect(formatTimeValue('16:30')).toBe('4:30 PM');
    expect(readTypedTime(formatTimeValue('00:15'))).toBe('00:15');
    vi.stubGlobal('localStorage', { getItem: (key: string) => (key === 'ordi:locale' ? 'en' : key === 'ordi:timeFormat' ? '24h' : null) });
    expect(formatTimeValue('16:30')).toBe('16:30');
  });
});

describe('formatHour', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('writes the hours of a list on the person\'s clock, the end of the day too', () => {
    const as = (format: string) => vi.stubGlobal('localStorage', { getItem: (key: string) => (key === 'ordi:locale' ? 'en' : key === 'ordi:timeFormat' ? format : null) });
    as('24h');
    expect([0, 9, 17, 24].map(formatHour)).toEqual(['00:00', '09:00', '17:00', '24:00']);
    as('12h');
    expect([0, 9, 17, 24].map(formatHour)).toEqual(['12:00 AM', '9:00 AM', '5:00 PM', '12:00 AM']);
  });
});

describe('date and time fields', () => {
  it('are never the browser\'s own, which ignore the formats in the profile', () => {
    const src = join(__dirname, '..');
    const native = /\btype=\{?["'](time|date|datetime-local)["']/;
    const found = readdirSync(src, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.tsx') && native.test(readFileSync(join(src, file), 'utf8')));
    expect(found, 'use DateField, TimeField or DateTimeField from components/DatePicker').toEqual([]);
  });
});
