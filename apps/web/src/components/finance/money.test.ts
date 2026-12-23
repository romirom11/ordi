import { describe, it, expect } from 'vitest';
import { sumByCurrency } from './money';

describe('sumByCurrency', () => {
  it('keeps currencies apart and adds cents without drift', () => {
    expect(sumByCurrency([
      { currency: 'USD', amount: '0.10' }, { currency: 'UAH', amount: 4000 }, { currency: 'USD', amount: 0.2 },
      { currency: 'EUR', amount: 0 }, { currency: null, amount: 5 },
    ])).toEqual([{ currency: 'UAH', amount: 4000 }, { currency: 'USD', amount: 0.3 }]);
  });
});
