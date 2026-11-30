import { describe, it, expect } from 'vitest';
import { barScale, barWidth, dayValue, periodRange, signed } from './balance';

describe('periodRange', () => {
  // Thursday 10 December 2026, mid-afternoon, in the reader's zone.
  const today = new Date(2026, 11, 10, 15, 30);

  it('takes this week from the workspace\'s first weekday, seven whole days', () => {
    const monday = periodRange('week', today, 1)!;
    expect(new Date(monday.from)).toEqual(new Date(2026, 11, 7));
    expect(new Date(monday.to)).toEqual(new Date(2026, 11, 14));
    const sunday = periodRange('week', today, 0)!;
    expect(new Date(sunday.from)).toEqual(new Date(2026, 11, 6));
  });

  it('takes this month from its first day to the next month\'s', () => {
    const r = periodRange('month', today, 1)!;
    expect(new Date(r.from)).toEqual(new Date(2026, 11, 1));
    expect(new Date(r.to)).toEqual(new Date(2027, 0, 1));
  });

  it('counts a custom range\'s last day whole, and has none until both ends make a range', () => {
    const r = periodRange('custom', today, 1, { from: '2026-12-01', to: '2026-12-15' })!;
    expect(new Date(r.from)).toEqual(new Date(2026, 11, 1));
    expect(new Date(r.to)).toEqual(new Date(2026, 11, 16));
    expect(periodRange('custom', today, 1, { from: '2026-12-15', to: '2026-12-01' })).toBeNull();
    expect(periodRange('custom', today, 1, { from: '', to: '2026-12-01' })).toBeNull();
    expect(periodRange('custom', today, 1)).toBeNull();
  });

  it('writes a day as a date field does', () => {
    expect(dayValue(new Date(2026, 0, 5))).toBe('2026-01-05');
  });
});

describe('bars', () => {
  it('draws against the largest target or share, rounded up to a ten', () => {
    expect(barScale([{ targetShare: 35, share: 50 }, { targetShare: 30, share: 20 }])).toBe(50);
    expect(barScale([{ targetShare: 41, share: null }])).toBe(50);
    expect(barScale([{ targetShare: null, share: null }])).toBe(10);
    expect(barScale([{ targetShare: 100, share: 100 }])).toBe(100);
  });

  it('gives a bar its share of the track, and nothing to nothing', () => {
    expect(barWidth(25, 50)).toBe(50);
    expect(barWidth(null, 50)).toBe(0);
    expect(barWidth(0, 50)).toBe(0);
    expect(barWidth(80, 50)).toBe(100);
  });

  it('signs a drift, with a true minus', () => {
    expect(signed(15)).toBe('+15');
    expect(signed(-10.5)).toBe('−10.5');
    expect(signed(0)).toBe('0');
  });
});
