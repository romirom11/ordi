import { describe, it, expect } from 'vitest';
import { niceMax } from './monthChart';

describe('niceMax', () => {
  it('rounds up to a number whose half is round too', () => {
    expect([950, 1000, 1001, 4300, 61_000, 0.4].map(niceMax)).toEqual([1000, 1000, 2000, 6000, 80_000, 0.4]);
  });
  it('has no scale for a period without money', () => {
    expect([0, -5, -Infinity].map(niceMax)).toEqual([0, 0, 0]);
  });
});
