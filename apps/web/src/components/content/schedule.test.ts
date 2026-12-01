import { describe, it, expect } from 'vitest';
import {
  byDay, clocksDiffer, daysBetween, fromZonedInput, moveToDay, moveToHour, stepAnchor, toZonedInput, viewRange, zonedParts, zonedToInstant,
} from './schedule';

describe('zoned time', () => {
  it('reads the wall clock of an instant in a zone', () => {
    // 07:30 UTC in winter is 09:30 in Kyiv (UTC+2).
    expect(zonedParts(new Date('2026-12-01T07:30:00Z'), 'Europe/Kyiv')).toEqual({ y: 2026, m: 12, d: 1, h: 9, mi: 30 });
    expect(zonedParts(new Date('2026-07-01T06:30:00Z'), 'Europe/Kyiv')).toEqual({ y: 2026, m: 7, d: 1, h: 9, mi: 30 });
  });

  it('turns a wall clock back into the instant, on both sides of DST', () => {
    expect(zonedToInstant({ y: 2026, m: 12, d: 1, h: 9, mi: 30 }, 'Europe/Kyiv').toISOString()).toBe('2026-12-01T07:30:00.000Z');
    expect(zonedToInstant({ y: 2026, m: 7, d: 1, h: 9, mi: 30 }, 'Europe/Kyiv').toISOString()).toBe('2026-07-01T06:30:00.000Z');
    expect(zonedToInstant({ y: 2026, m: 3, d: 8, h: 9, mi: 0 }, 'America/New_York').toISOString()).toBe('2026-03-08T13:00:00.000Z');
  });

  it('round-trips a datetime-local value in the publication zone', () => {
    const iso = '2026-12-01T07:30:00.000Z';
    expect(toZonedInput(iso, 'Europe/Kyiv')).toBe('2026-12-01T09:30');
    expect(fromZonedInput('2026-12-01T09:30', 'Europe/Kyiv')).toBe(iso);
    expect(toZonedInput(null, 'UTC')).toBe('');
    expect(fromZonedInput('', 'UTC')).toBeNull();
  });
});

describe('clocksDiffer', () => {
  const iso = '2026-12-03T08:00:00.000Z';

  it('is false for one zone under its old and new name', () => {
    expect(clocksDiffer(iso, 'Europe/Kyiv', 'Europe/Kiev')).toBe(false);
  });

  it('is false for two zones on the same offset at that instant', () => {
    expect(clocksDiffer(iso, 'Europe/Kyiv', 'Europe/Bucharest')).toBe(false);
  });

  it('is true when the clocks read differently', () => {
    expect(clocksDiffer(iso, 'Europe/Kyiv', 'Europe/Warsaw')).toBe(true);
    expect(clocksDiffer(iso, 'Europe/Kyiv', 'America/New_York')).toBe(true);
  });
});

describe('moving on the calendar', () => {
  it('keeps the time of day in the publication zone across a DST change', () => {
    // 09:30 Kyiv on 20 March (UTC+2), moved ten days on, is 09:30 Kyiv on 30 March (UTC+3).
    const from = '2026-03-20T07:30:00.000Z';
    const target = new Date(new Date(from).getFullYear(), new Date(from).getMonth(), new Date(from).getDate() + 10);
    expect(moveToDay(from, 'Europe/Kyiv', target)).toBe('2026-03-30T06:30:00.000Z');
  });

  it('sets the hour in the week view and keeps the minutes', () => {
    const day = new Date(2026, 11, 3);
    const out = new Date(moveToHour(new Date(2026, 11, 1, 9, 45).toISOString(), day, 14));
    expect([out.getDate(), out.getHours(), out.getMinutes()]).toEqual([3, 14, 45]);
    expect(new Date(moveToHour(null, day, 8)).getMinutes()).toBe(0);
  });

  it('counts whole days between local midnights', () => {
    expect(daysBetween(new Date(2026, 2, 28), new Date(2026, 2, 30))).toBe(2);
    expect(daysBetween(new Date(2026, 11, 3), new Date(2026, 11, 1))).toBe(-2);
  });
});

describe('view ranges', () => {
  it('covers a month in whole weeks from the locale week start', () => {
    const { days, from, to } = viewRange('month', new Date(2026, 11, 15), 1);
    expect(days[0]!.getDay()).toBe(1);
    expect(days.length % 7).toBe(0);
    expect(days.some((d) => d.getMonth() === 11 && d.getDate() === 1)).toBe(true);
    expect(days.some((d) => d.getMonth() === 11 && d.getDate() === 31)).toBe(true);
    expect(to.getTime()).toBeGreaterThan(from.getTime());
  });

  it('shows one week in the week and list views', () => {
    const { days } = viewRange('week', new Date(2026, 11, 3), 0);
    expect(days).toHaveLength(7);
    expect(days[0]!.getDay()).toBe(0);
    expect(viewRange('list', new Date(2026, 11, 3), 1).days[0]!.getDay()).toBe(1);
  });

  it('steps a month or a week', () => {
    expect(stepAnchor('month', new Date(2026, 0, 31), 1).getMonth()).toBe(1);
    expect(stepAnchor('week', new Date(2026, 11, 3), -1).getDate()).toBe(26);
  });

  it('groups by local day and leaves undated items out', () => {
    const at = new Date(2026, 11, 3, 10).toISOString();
    const m = byDay([{ id: 'a', publishAt: at }, { id: 'b', publishAt: null }]);
    expect([...m.keys()]).toEqual(['2026-12-03']);
  });
});
