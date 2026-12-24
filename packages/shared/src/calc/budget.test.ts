import { describe, expect, it } from 'vitest';
import { budgetPart, pacePerDay, workLeft, workingDaysIn, type BudgetPartInput, type BudgetTask, type BudgetWork } from './budget';

const WEEK = [1, 2, 3, 4, 5];
const NOTHING_LEFT = { hours: 0, open: 0, estimated: 0 };

/** Thursday 24 December 2026: 20 working days behind it with 80 hours, nothing logged today. */
const work = (over: Partial<BudgetWork> = {}): BudgetWork => ({
  today: '2026-12-24', workingDays: WEEK, targetDate: null, finished: false, estimatesInHours: true, hasTasks: true,
  left: { hours: 0, open: 4, estimated: 0 }, firstDay: '2026-10-01', recentHours: 76, workedToday: false, ...over,
});
const hours = (budget: number | null, used: number, over: Partial<BudgetPartInput> = {}): BudgetPartInput =>
  ({ period: 'total', budget, used, perHour: { estimates: 1, pace: 1 }, ...over });
const task = (id: string, over: Partial<BudgetTask> = {}): BudgetTask => ({ id, parentId: null, open: true, estimate: null, logged: 0, ...over });

describe('working days', () => {
  it('counts both ends, across weeks and for any week', () => {
    expect(workingDaysIn('2026-12-21', '2026-12-25', WEEK)).toBe(5);
    expect(workingDaysIn('2026-12-19', '2026-12-20', WEEK)).toBe(0);
    expect(workingDaysIn('2026-12-01', '2026-12-31', WEEK)).toBe(23);
    expect(workingDaysIn('2026-12-20', '2026-12-26', [7, 1, 2, 3, 4])).toBe(5);
    expect(workingDaysIn('2026-12-25', '2026-12-24', WEEK)).toBe(0);
  });
});

describe('what is left on open tasks', () => {
  it('is the estimate minus the time logged, never below 0, and nothing of a closed one', () => {
    expect(workLeft([
      task('a', { estimate: 10, logged: 4 }), task('b', { estimate: 3, logged: 8 }), task('c'), task('d', { open: false, estimate: 50 }),
    ])).toEqual({ hours: 6, open: 3, estimated: 2 });
  });

  it('counts a task and its subtasks once', () => {
    const parent = task('p', { estimate: 20, logged: 2 });
    // The parent speaks for subtasks nobody estimated, and their time is time on it, that of a closed one too.
    expect(workLeft([parent, task('a', { parentId: 'p', logged: 3 }), task('b', { parentId: 'p', open: false, logged: 5 })]))
      .toEqual({ hours: 10, open: 1, estimated: 1 });
    expect(workLeft([parent, task('a', { parentId: 'p', estimate: 8 }), task('b', { parentId: 'p', estimate: 6 })]).hours).toBe(18);
    // Their own estimates come to more: they know better.
    expect(workLeft([parent, task('a', { parentId: 'p', estimate: 15 }), task('b', { parentId: 'p', estimate: 15 })]).hours).toBe(30);
    // No estimate of its own: a folder. With nothing open in it, a task like any other.
    expect(workLeft([task('p'), task('a', { parentId: 'p', estimate: 5 }), task('b', { parentId: 'p' })])).toEqual({ hours: 5, open: 2, estimated: 1 });
    expect(workLeft([task('p'), task('a', { parentId: 'p', open: false, estimate: 5 })])).toEqual({ hours: 0, open: 1, estimated: 0 });
    // Open work under a closed parent is still ahead, and so is a subtask whose parent is gone.
    expect(workLeft([task('p', { open: false, estimate: 9 }), task('a', { parentId: 'p', estimate: 4 }), task('b', { parentId: 'gone', estimate: 1 })]).hours).toBe(5);
  });
});

describe('the forecast by estimates', () => {
  const left = { hours: 40, open: 10, estimated: 7 };

  it('AE2: 76 of 100 hours and 40 left is about 116', () => {
    expect(budgetPart(hours(100, 76), work({ left }))).toMatchObject({ used: 76, share: 0.76, forecast: 116, basis: 'estimates', hoursAhead: 40, missing: [], state: 'forecast_over' });
  });

  it('needs an estimate on 70% of the open tasks, in hours', () => {
    const few = budgetPart(hours(100, 76), work({ left: { ...left, estimated: 6 }, targetDate: '2027-01-29' }));
    expect(few.basis).toBe('pace');
    expect(budgetPart(hours(100, 76), work({ left, estimatesInHours: false, targetDate: '2027-01-29' })).basis).toBe('pace');
  });

  it('is what is used once every task is done, or the project is over', () => {
    expect(budgetPart(hours(100, 80), work({ left: NOTHING_LEFT, estimatesInHours: false }))).toMatchObject({ forecast: 80, basis: 'estimates', state: 'high' });
    expect(budgetPart(hours(100, 80), work({ left, finished: true }))).toMatchObject({ forecast: 80, runsOut: null });
    // No tasks at all is not "everything is done".
    expect(budgetPart(hours(100, 0), work({ left: NOTHING_LEFT, hasTasks: false, recentHours: 0, firstDay: null })).forecast).toBeNull();
  });

  it('turns hours into money at the rate of the work so far', () => {
    const money = budgetPart(hours(8000, 6000, { perHour: { estimates: 75, pace: 90 } }), work({ left }));
    expect(money).toMatchObject({ forecast: 9000, state: 'forecast_over' });
    expect(budgetPart(hours(8000, 6000, { perHour: { estimates: null, pace: null } }), work({ left }))).toMatchObject({ forecast: null, missing: ['no_rate'], state: 'high' });
  });
});

describe('the forecast by pace', () => {
  it('goes from the last four weeks to the end date, by working days', () => {
    // 27 November to 23 December has 19 working days: 4 h each. 26 more of them until 29 January.
    const part = budgetPart(hours(200, 90), work({ targetDate: '2027-01-29' }));
    expect(pacePerDay(work())).toBe(4);
    expect(part).toMatchObject({ basis: 'pace', hoursAhead: 108, forecast: 198, state: 'ok', runsOut: null });
  });

  it('a day with hours on it is worked, one without is still ahead', () => {
    const today = work({ targetDate: '2026-12-25', recentHours: 80, workedToday: true });
    expect(budgetPart(hours(200, 90), today).hoursAhead).toBe(4);
    expect(budgetPart(hours(200, 90), work({ targetDate: '2026-12-25' })).hoursAhead).toBe(8);
  });

  it('says the day it runs out, and how long before the end', () => {
    // 10 h left at 4 a day: the third working day from today, 28 December.
    expect(budgetPart(hours(100, 90), work({ targetDate: '2027-01-29' }))).toMatchObject({ state: 'forecast_over', runsOut: '2026-12-28', daysEarly: 32 });
    // With no end date there is no forecast, but the day is known.
    expect(budgetPart(hours(100, 60), work())).toMatchObject({ forecast: null, missing: ['too_few_estimates', 'no_end_date'], runsOut: '2027-01-06', daysEarly: null, state: 'ok' });
    // Years ahead is no news.
    expect(budgetPart(hours(5000, 60), work()).runsOut).toBeNull();
    // Estimates that fit are the better word.
    expect(budgetPart(hours(100, 60), work({ left: { hours: 10, open: 1, estimated: 1 }, targetDate: '2027-03-31' }))).toMatchObject({ state: 'ok', runsOut: null });
  });

  it('a monthly budget looks at its month only, whatever the open tasks say', () => {
    // 24, 25, 28, 29, 30, 31 December.
    const part = budgetPart(hours(80, 60, { period: 'month' }), work({ left: { hours: 300, open: 10, estimated: 10 } }));
    expect(part).toMatchObject({ month: '2026-12', basis: 'pace', forecast: 84, state: 'forecast_over', runsOut: '2026-12-30', daysEarly: 1 });
  });

  it('is not made from too little', () => {
    const target = { targetDate: '2027-01-29' };
    expect(budgetPart(hours(100, 7), work({ ...target, recentHours: 7 })).missing).toEqual(['too_few_estimates', 'too_little_work']);
    // Friday 18 to Wednesday 23 December: four working days.
    expect(budgetPart(hours(100, 30), work({ ...target, firstDay: '2026-12-18', recentHours: 30 })).missing).toContain('too_little_work');
    expect(budgetPart(hours(100, 30), work({ ...target, firstDay: '2026-12-17', recentHours: 30 })).hoursAhead).toBe(162);
    expect(budgetPart(hours(100, 30), work({ targetDate: '2026-12-20' })).missing).toEqual(['too_few_estimates', 'end_date_passed']);
    expect(budgetPart(hours(100, 30), work({ estimatesInHours: false })).missing).toEqual(['no_end_date']);
  });
});

describe('the levels', () => {
  const calm = work({ left: NOTHING_LEFT });
  it('names the highest one reached', () => {
    const state = (used: number, w = calm) => budgetPart(hours(100, used), w).state;
    expect([state(74.9), state(75), state(99.9), state(100), state(140)]).toEqual(['ok', 'high', 'high', 'used_up', 'used_up']);
    // A guess half a percent over is on budget.
    expect(state(60, work({ left: { hours: 40.4, open: 1, estimated: 1 } }))).toBe('ok');
    expect(state(60, work({ left: { hours: 41, open: 1, estimated: 1 } }))).toBe('forecast_over');
  });
  it('without a budget says only what is used', () => {
    expect(budgetPart(hours(null, 12.345), work())).toEqual({
      period: 'total', month: null, budget: null, used: 12.35, share: null, forecast: null, basis: null, hoursAhead: null, missing: [], runsOut: null, daysEarly: null, state: 'ok',
    });
  });
});
