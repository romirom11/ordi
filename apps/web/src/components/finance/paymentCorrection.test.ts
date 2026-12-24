import { expect, it } from 'vitest';
import { paymentCorrection } from './paymentCorrection';

const opened = { amount: '100', received: '4000', date: '2026-10-05', method: 'bank', notes: '' };

it('a correction sends only what was changed', () => {
  expect(paymentCorrection(opened, { ...opened, notes: ' Half in advance ' }, 'USD', 'UAH')).toEqual({ notes: 'Half in advance' });
  expect(paymentCorrection(opened, { ...opened, method: 'card', date: '2026-10-06' }, 'USD', 'UAH')).toEqual({ method: 'card', date: '2026-10-06' });
  expect(paymentCorrection(opened, opened, 'USD', 'UAH')).toEqual({});
});

it('money changed goes in the currency it was typed in', () => {
  expect(paymentCorrection(opened, { ...opened, amount: '50', received: '2000' }, 'USD', 'UAH')).toEqual({ amount: 50, currency: 'USD', received: { amount: 2000, currency: 'UAH' } });
  expect(paymentCorrection(opened, { ...opened, received: '' }, 'USD', 'UAH')).toEqual({ received: null });
  expect(paymentCorrection({ ...opened, received: '' }, { ...opened, received: '', amount: '50' }, 'USD', null)).toEqual({ amount: 50, currency: 'USD' });
});
