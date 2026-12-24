import { describe, it, expect } from 'vitest';
import { sameAutomationVersion, type AutomationVersion } from './schemas/automations';

const base: AutomationVersion = {
  runAs: 'me', agentUserId: null, instruction: 'Sum up the week.', maxTurns: 30, maxRunMinutes: 10, notify: 'when_found',
  trigger: { type: 'schedule', schedule: { kind: 'weekly', days: [1, 3], time: '09:00' } },
};
const onEvent = (type: 'task.created' | 'comment.created', filters: Record<string, string>): AutomationVersion => ({ ...base, trigger: { type: 'event', event: { type, filters } } });

describe('a version of an automation', () => {
  it('is another one after any change to what it does, who does it or what it starts on', () => {
    const changes: Partial<AutomationVersion>[] = [
      { instruction: 'Sum up the month.' }, { runAs: 'agent', agentUserId: 'a1' }, { maxTurns: 5 }, { maxRunMinutes: 5 }, { notify: 'always' },
      { trigger: { type: 'schedule', schedule: { kind: 'weekly', days: [1], time: '09:00' } } },
      { trigger: { type: 'schedule', schedule: { kind: 'weekly', days: [1, 3], time: '10:00' } } },
      { trigger: { type: 'schedule', schedule: { kind: 'interval', minutes: 60 } } },
      { trigger: onEvent('task.created', {}).trigger },
    ];
    for (const change of changes) expect(sameAutomationVersion(base, { ...base, ...change }), JSON.stringify(change)).toBe(false);
    expect(sameAutomationVersion(onEvent('task.created', { projectId: 'p1' }), onEvent('task.created', { projectId: 'p2' }))).toBe(false);
    expect(sameAutomationVersion(onEvent('task.created', {}), onEvent('comment.created', {}))).toBe(false);
    const pulls = { type: 'pull_request.opened' as const, filters: {} };
    expect(sameAutomationVersion({ ...base, trigger: { type: 'event', event: pulls } }, { ...base, trigger: { type: 'event', event: { ...pulls, forks: true } } })).toBe(false);
  });

  it('is the same however its parts are ordered, with the time zone named or not', () => {
    const zoned = (timezone?: string): AutomationVersion => ({ ...base, trigger: { type: 'schedule', schedule: { kind: 'weekly', time: '09:00', days: [3, 1], ...(timezone ? { timezone } : {}) } } });
    expect(sameAutomationVersion(base, zoned())).toBe(true);
    expect(sameAutomationVersion(base, zoned('Europe/Kyiv'))).toBe(true);
    expect(sameAutomationVersion(zoned('Europe/Kyiv'), zoned('Europe/Paris'))).toBe(false);
    expect(sameAutomationVersion(base, { ...base, instruction: 'Sum up the week.\n' })).toBe(true);
    expect(sameAutomationVersion(onEvent('task.created', { projectId: 'p', status: 's' }), onEvent('task.created', { status: 's', projectId: 'p', type: '' }))).toBe(true);
  });
});
