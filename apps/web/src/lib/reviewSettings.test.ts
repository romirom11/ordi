/** Two admins editing a project's code review settings at once: nobody's change is lost without a word. */
import { describe, expect, it } from 'vitest';
import type { CodeReviewSettings } from './reviews';
import { basisNow, basisOf, draftState, planSave } from './reviewSettings';

const at = (version: number, over: Partial<CodeReviewSettings> = {}): CodeReviewSettings => ({
  projectId: 'p', agent: { id: 'a', name: 'Rev' }, reviewEnabled: false, ciEnabled: false, maxChangedLines: 3000, monthlyBudgetUsd: 25, maxRunUsd: 2, instructions: 'Old',
  version, month: { spentUsd: 0, reservedUsd: 0 }, blockers: [], agents: [], canEdit: true, ...over,
});

describe('saving the settings', () => {
  it('refuses to go over instructions somebody else changed, however fresh the page is', () => {
    const basis = basisOf(at(3), ['instructions'], 0);
    expect(planSave({ instructions: 'Mine' }, basis, [], at(4, { instructions: 'Theirs' }))).toEqual({ changedElsewhere: ['instructions'] });
  });

  it('goes through when only other fields changed elsewhere, over the version they left', () => {
    const basis = basisOf(at(3), ['instructions'], 0);
    expect(planSave({ instructions: 'Mine' }, basis, [], at(7, { maxRunUsd: 1, reviewEnabled: true }))).toEqual({ version: 7 });
  });

  it('has nothing to ask when somebody else saved the very same', () => {
    expect(planSave({ maxRunUsd: 1 }, basisOf(at(3), ['maxRunUsd'], 0), [], at(4, { maxRunUsd: 1 }))).toEqual({ version: 4 });
  });

  it('is no conflict with what this page saved itself since the edit began', () => {
    // 25 to 40 is still on its way when 50 is typed.
    const basis = basisOf(at(3), ['monthlyBudgetUsd'], 0);
    const own = [{ monthlyBudgetUsd: 40 }];
    expect(planSave({ monthlyBudgetUsd: 50 }, basis, own, at(4, { monthlyBudgetUsd: 40 }))).toEqual({ version: 4 });
    expect(planSave({ monthlyBudgetUsd: 50 }, basis, own, at(5, { monthlyBudgetUsd: 30 }))).toEqual({ changedElsewhere: ['monthlyBudgetUsd'] });
  });

  it('an own save from before the edit excuses nothing', () => {
    const basis = basisOf(at(5, { monthlyBudgetUsd: 30 }), ['monthlyBudgetUsd'], 1);
    expect(basisNow(basis, [{ monthlyBudgetUsd: 40 }])).toEqual({ monthlyBudgetUsd: 30 });
    expect(planSave({ monthlyBudgetUsd: 50 }, basis, [{ monthlyBudgetUsd: 40 }], at(6, { monthlyBudgetUsd: 40 }))).toEqual({ changedElsewhere: ['monthlyBudgetUsd'] });
  });

  it('review is not switched on for another agent than the one on screen', () => {
    const basis = basisOf(at(3), ['reviewEnabled', 'agentUserId'], 0);
    expect(planSave({ reviewEnabled: true }, basis, [], at(4, { agent: { id: 'b', name: 'Other' } }))).toEqual({ changedElsewhere: ['agentUserId'] });
    expect(planSave({ agentUserId: null, reviewEnabled: false }, basis, [], at(4, { agent: null }))).toEqual({ version: 4 });
  });

  it('nor are failed builds explained by another agent than the one on screen, while a change to reviews alone is no conflict', () => {
    const basis = basisOf(at(3), ['ciEnabled', 'agentUserId'], 0);
    expect(planSave({ ciEnabled: true }, basis, [], at(4, { agent: { id: 'b', name: 'Other' } }))).toEqual({ changedElsewhere: ['agentUserId'] });
    expect(planSave({ ciEnabled: true }, basis, [], at(4, { reviewEnabled: true }))).toEqual({ version: 4 });
    expect(planSave({ ciEnabled: true }, basis, [], at(4, { ciEnabled: true }))).toEqual({ version: 4 });
  });
});

describe('an open edit', () => {
  const basis = basisOf(at(3), ['instructions'], 0);
  const state = (mine: string | null, now: CodeReviewSettings, own = [] as { instructions?: string }[]) => draftState('instructions', mine, basis, own, now);

  it('can be saved, or asks its editor to choose', () => {
    expect(state('Mine', at(3))).toBe('dirty');
    expect(state('Mine', at(9, { maxRunUsd: 1 }))).toBe('dirty');
    expect(state('Mine', at(4, { instructions: 'Theirs' }))).toBe('changed');
    expect(state('Mine', at(4, { instructions: '' }))).toBe('changed');
  });

  it('holds nothing when it says what is saved, or what it started from', () => {
    expect(state('Old', at(3))).toBe('clean');
    expect(state('Old', at(4, { instructions: 'Theirs' }))).toBe('clean');
    expect(state('Theirs', at(4, { instructions: 'Theirs' }))).toBe('clean');
  });

  it('typed on while its own save went through is only dirty', () => {
    expect(state('Mine, longer', at(4, { instructions: 'Mine' }), [{ instructions: 'Mine' }])).toBe('dirty');
  });

  it('that is no value yet is still an edit', () => {
    const limit = basisOf(at(3), ['maxRunUsd'], 0);
    expect(draftState('maxRunUsd', null, limit, [], at(3))).toBe('dirty');
    expect(draftState('maxRunUsd', null, limit, [], at(4, { maxRunUsd: 1 }))).toBe('changed');
  });
});
