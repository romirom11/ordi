/**
 * An automation an app or an agent wants saved, as the person who approves it
 * reads it: everything it will be told to do, when, and whose access it does
 * it with. Nothing of it is folded away or cut: the text may come from
 * somewhere else than the person, and once approved it runs by itself.
 */
import type { ReactNode } from 'react';
import { isPullRequestTrigger, type AutomationProposalView } from '@ordi/shared';
import { extendDict, useT } from '../../lib/i18n';
import { fill, useTriggerWords } from './words';

extendDict({
  en: {
    'autoProposal.changes': 'Changes',
    'autoProposal.field.name': 'Name',
    'autoProposal.field.enabled': 'On or off',
    'autoProposal.field.when': 'When it starts',
    'autoProposal.asMe': 'As you, with all your access',
    'autoProposal.asAgent': 'As {name}, with all its access',
    'autoProposal.hidden': 'a record you cannot open',
  },
  uk: {
    'autoProposal.changes': 'Змінюється',
    'autoProposal.field.name': 'Назва',
    'autoProposal.field.enabled': 'Увімкнено чи вимкнено',
    'autoProposal.field.when': 'Коли запускається',
    'autoProposal.asMe': 'Від вашого імені, з усім вашим доступом',
    'autoProposal.asAgent': 'Від імені {name}, з усім доступом агента',
    'autoProposal.hidden': 'запис, до якого у вас немає доступу',
  },
});

/** What each argument of a change is called on the page. */
const FIELD: Record<string, string> = {
  name: 'autoProposal.field.name', enabled: 'autoProposal.field.enabled', instruction: 'auto.instruction', schedule: 'autoProposal.field.when', event: 'autoProposal.field.when', notify: 'auto.notify',
  maxTurns: 'auto.limits', maxRunMinutes: 'auto.limits', maxRunsPerHour: 'auto.limits',
};

function Line({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap gap-x-2">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

export function AutomationProposal({ automation: a }: { automation: AutomationProposalView }) {
  const t = useT();
  const words = useTriggerWords();
  const event = a.trigger.type === 'event' ? a.trigger.event : null;
  const changes = [...new Set(a.changes.map((k) => t(FIELD[k] ?? k, k)))];
  return (
    <div className="mt-1.5 space-y-1.5 text-xs">
      <dl className="space-y-0.5">
        {changes.length > 0 && <Line label={t('autoProposal.changes')}>{changes.join(', ')}</Line>}
        {a.changes.includes('name') && <Line label={t('autoProposal.field.name')}>{a.name}</Line>}
        <Line label={t('auto.startsOn')}>
          {words(a.trigger.type === 'event' ? { event: a.trigger.event } : { schedule: a.trigger.schedule })}{!a.enabled && ` · ${t('auto.off')}`}
        </Line>
        {a.filters.map((f) => <Line key={f.kind} label={t(`auto.form.filter.${f.kind}`)}>{f.name ?? t('autoProposal.hidden')}</Line>)}
        {event && isPullRequestTrigger(event.type) && <Line label={t('auto.forks')}>{t(event.forks ? 'auto.forks.on' : 'auto.forks.off')}</Line>}
        <Line label={t('auto.runAs')}>{a.runAs === 'me' ? t('autoProposal.asMe') : fill(t('autoProposal.asAgent'), { name: a.runsAsName })}</Line>
        <Line label={t('auto.notify')}>{t(`auto.notify.${a.notify}`)}</Line>
        <Line label={t('auto.limits')}>{fill(t('auto.limitsValue'), { turns: a.maxTurns, minutes: a.maxRunMinutes, perHour: a.maxRunsPerHour })}</Line>
      </dl>
      <p className="whitespace-pre-wrap rounded-md border border-border bg-surface px-2.5 py-2 text-[13px] [overflow-wrap:anywhere]">{a.instruction}</p>
    </div>
  );
}
