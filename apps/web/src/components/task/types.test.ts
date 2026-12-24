import { describe, expect, it } from 'vitest';
import { taskUpdateSchema } from '@ordi/shared';
import { assigneeChange, labelChange } from './types';

/** The panel's page may be stale, so a click saves the one id it is about and no list. */
describe('what a click in the task panel saves', () => {
  it('one assignee added or taken off', () => {
    expect(assigneeChange('u1', true)).toEqual({ addAssigneeIds: ['u1'] });
    expect(assigneeChange('u1', false)).toEqual({ removeAssigneeIds: ['u1'] });
  });

  it('one label added or taken off', () => {
    expect(labelChange('l1', true)).toEqual({ addLabelIds: ['l1'] });
    expect(labelChange('l1', false)).toEqual({ removeLabelIds: ['l1'] });
  });

  it('is a change the API knows, not a field it drops', () => {
    const id = '01MAK2W8VZY5WH0XJNRM7KRTKG';
    for (const patch of [assigneeChange(id, true), assigneeChange(id, false), labelChange(id, true), labelChange(id, false)]) {
      expect(taskUpdateSchema.parse(patch)).toEqual(patch);
    }
  });
});
