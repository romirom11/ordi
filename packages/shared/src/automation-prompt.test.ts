import { describe, it, expect } from 'vitest';
import { buildAutomationBrief, buildAutomationRules, describeSchedule } from './automation-prompt';
import { nextScheduledRun, zonedInstant } from './calc/schedule';
import { automationScheduleSchema } from './schemas/automations';

describe('automation schedules', () => {
  it('read in words', () => {
    expect(describeSchedule({ kind: 'weekly', days: [1], time: '09:00', timezone: 'Europe/Kyiv' })).toBe('Every Monday at 09:00, Kyiv time');
    expect(describeSchedule({ kind: 'weekly', days: [1, 2, 3, 4, 5, 6, 7], time: '18:30', timezone: 'America/New_York' })).toBe('Every day at 18:30, New York time');
    expect(describeSchedule({ kind: 'interval', minutes: 120 })).toBe('Every 2 hours');
    expect(describeSchedule({ kind: 'interval', minutes: 45 })).toBe('Every 45 minutes');
    expect(describeSchedule({ kind: 'once', date: '2026-12-01', time: '10:00' })).toBe('Once, on 2026-12-01 at 10:00, Kyiv time');
  });

  it('refuse an interval under 15 minutes and sort the days', () => {
    expect(automationScheduleSchema.safeParse({ kind: 'interval', minutes: 10 }).success).toBe(false);
    expect(automationScheduleSchema.parse({ kind: 'weekly', days: [5, 1, 5], time: '09:00' })).toEqual({ kind: 'weekly', days: [1, 5], time: '09:00' });
    expect(automationScheduleSchema.safeParse({ kind: 'weekly', days: [1], time: '09:00', timezone: 'Mars/Olympus' }).success).toBe(false);
  });

  it('keep an interval\'s rhythm through a missed stretch, and run a once only before its time', () => {
    const interval = { kind: 'interval' as const, minutes: 60 };
    expect(nextScheduledRun(interval, new Date('2026-11-20T10:30:00Z'), { previousDue: new Date('2026-11-20T06:00:00Z') })?.toISOString()).toBe('2026-11-20T11:00:00.000Z');
    expect(nextScheduledRun(interval, new Date('2026-11-20T10:30:00Z'))?.toISOString()).toBe('2026-11-20T11:30:00.000Z');
    const once = { kind: 'once' as const, date: '2026-12-01', time: '10:00', timezone: 'Europe/Kyiv' };
    expect(nextScheduledRun(once, new Date('2026-11-20T00:00:00Z'))?.toISOString()).toBe('2026-12-01T08:00:00.000Z');
    expect(nextScheduledRun(once, new Date('2026-12-01T08:00:00Z'))).toBeNull();
  });

  it('read a local time in its zone on either side of a clock change', () => {
    expect(zonedInstant('2026-10-24', '09:00', 'Europe/Kyiv').toISOString()).toBe('2026-10-24T06:00:00.000Z');
    expect(zonedInstant('2026-10-26', '09:00', 'Europe/Kyiv').toISOString()).toBe('2026-10-26T07:00:00.000Z');
  });
});

describe('an automation\'s brief and rules', () => {
  it('tell the run that nobody is there, and who it acts as', () => {
    const personal = buildAutomationRules({ ownerName: 'Olena Hrytsenko', ownerLocale: 'uk', appUrl: 'https://ordi.test/' });
    expect(personal).toContain('Nobody is in this conversation while it runs');
    expect(personal).toContain('Do not ask questions and do not wait for a reply');
    expect(personal).toContain('recorded as Olena Hrytsenko via ordi assistant');
    expect(personal).toContain('in Ukrainian, with each record it names linked by its ordi address (https://ordi.test/…)');
    const team = buildAutomationRules({ ownerName: 'Olena Hrytsenko', ownerLocale: 'en', agentName: 'Pipeline Bot', appUrl: 'https://ordi.test' });
    expect(team).toContain('You are Pipeline Bot, an AI agent in ordi');
    expect(team).not.toContain('via ordi assistant');
  });

  it('open with the context block, then the instruction as its owner wrote it', () => {
    const brief = buildAutomationBrief({
      name: 'Weekly <review>', schedule: { kind: 'weekly', days: [1], time: '09:00', timezone: 'Europe/Kyiv' },
      instruction: '  Summarize my open deals.\n', startedBy: { kind: 'manual', personName: 'Olena' }, timeZone: 'UTC', now: new Date('2026-11-23T07:00:00Z'),
    });
    expect(brief).toBe([
      '<ordi_automation>',
      'Automation: "Weekly review" · Every Monday at 09:00, Kyiv time',
      'Started by: Olena, with Run now',
      'Now: Monday, 2026-11-23 09:00 (Europe/Kyiv)',
      '</ordi_automation>',
      '',
      'The instruction:',
      'Summarize my open deals.',
    ].join('\n'));
  });
});
