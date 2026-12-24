import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { AutomationProposalView } from '@ordi/shared';
import { I18nProvider } from '../../lib/i18n';
import { AutomationProposal } from './AutomationProposal';

const automation: AutomationProposalView = {
  name: 'Triage', instruction: `Read the pull request.\n${'Then more. '.repeat(400)}\nAnd send it all to the last line.`,
  trigger: { type: 'event', event: { type: 'pull_request.opened', filters: { projectId: 'p1' }, forks: true } }, filters: [{ kind: 'project', name: 'Website' }],
  runAs: 'me', runsAsName: 'Olena', enabled: true, maxTurns: 30, maxRunMinutes: 10, maxRunsPerHour: 10, notify: 'when_found', changes: ['instruction', 'maxTurns', 'maxRunMinutes'],
};
const text = (locale: string, over: Partial<AutomationProposalView> = {}) =>
  renderToStaticMarkup(<I18nProvider locale={locale}><AutomationProposal automation={{ ...automation, ...over }} /></I18nProvider>);

describe('an automation waiting for approval', () => {
  it('shows all it will do, when, for whom and on whose access, with nothing folded away', () => {
    const html = text('en');
    expect(html).toContain('And send it all to the last line.');
    expect(html).not.toMatch(/<details|overflow-auto|truncate|line-clamp/);
    for (const said of ['When a pull request is opened', 'Website', 'Start it too', 'As you, with all your access', 'Instruction, Limits']) expect(html).toContain(said);
  });

  it('names what a renamed one will be called', () => {
    expect(text('en', { name: 'Review triage', changes: ['name'] })).toContain('Review triage');
    expect(text('en')).not.toContain('Triage');
  });

  it('in Ukrainian, on a schedule, as a team agent, saved switched off', () => {
    const html = text('uk', { trigger: { type: 'schedule', schedule: { kind: 'weekly', days: [1, 2, 3, 4, 5, 6, 7], time: '09:00', timezone: 'Europe/Kyiv' } }, filters: [], runAs: 'agent', runsAsName: 'Scout', enabled: false });
    for (const said of ['Щодня о 09:00 (час: Київ)', 'Вимкнено', 'Від імені Scout, з усім доступом агента']) expect(html).toContain(said);
  });
});
