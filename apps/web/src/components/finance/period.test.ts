import { describe, it, expect } from 'vitest';
import { presetRange } from './period';

describe('presetRange', () => {
  const january = new Date(2027, 0, 15);
  it('covers whole months, both ends included', () => {
    expect(presetRange('month', january)).toEqual({ from: '2027-01-01', to: '2027-01-31' });
    expect(presetRange('month', new Date(2028, 1, 10))).toEqual({ from: '2028-02-01', to: '2028-02-29' });
  });
  it('steps back over New Year', () => {
    expect(presetRange('lastMonth', january)).toEqual({ from: '2026-12-01', to: '2026-12-31' });
    expect(presetRange('lastQuarter', january)).toEqual({ from: '2026-10-01', to: '2026-12-31' });
    expect(presetRange('lastYear', january)).toEqual({ from: '2026-01-01', to: '2026-12-31' });
    expect(presetRange('last12', january)).toEqual({ from: '2026-02-01', to: '2027-01-31' });
  });
  it('a quarter is the one the day is in', () => {
    expect(presetRange('quarter', new Date(2026, 7, 31))).toEqual({ from: '2026-07-01', to: '2026-09-30' });
  });
});
