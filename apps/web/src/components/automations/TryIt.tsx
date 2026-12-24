/**
 * "Try it" (plan 2026-12-24-003, R24): runs the automation for real against
 * today's data and changes nothing. The person sees what it would do, line by
 * line, and the report it would have sent. In the form it tries what is typed
 * now, saved or not; on a saved automation, the automation as it is, and the
 * last dry run is there to come back to. A result shows only beside the
 * version it is of: after any change, this one has not been tried.
 */
import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { FlaskConical, Square } from 'lucide-react';
import { AGENT_RUN_ACTIVE_STATUSES, sameAutomationVersion, type AutomationDryRunInput, type AutomationDryRunView, type AutomationMatchingEventsInput, type AutomationVersion, type DryRunCallView } from '@ordi/shared';
import { api, ApiError, appOrigin } from '../../lib/api';
import { extendDict, useLocale, useT } from '../../lib/i18n';
import { useAutomationDryRun, useLatestDryRun, useMatchingEvents } from '../../lib/queries';
import { Link } from '../../lib/router';
import { answerDoc } from '../assistant/answer';
import { RichText } from '../richtext/RichText';
import { Badge, Button, Select, Spinner, fmtRelative } from '../ui';
import { Field } from '../settings/primitives';
import { dryRunWords } from './dryRunWords';

extendDict({
  en: {
    'dry.title': 'Try it',
    'dry.hint': "Runs it now on today's data and changes nothing: you see what it would do and the report it would send. Counts as one run of your month.",
    'dry.hintAgent': "Runs it now on today's data and changes nothing: you see what it would do and the report it would send.",
    'dry.start': 'Try it',
    'dry.again': 'Try again',
    'dry.stop': 'Stop',
    'dry.failed': 'Could not start it',
    'dry.event': 'Try it with',
    'dry.latestEvent': 'The latest matching event',
    'dry.untried': 'This version has not been tried yet.',
    'dry.untriedActive': 'This version has not been tried yet. An earlier one is still being tried.',
    'dry.busy': 'You are already trying "{name}". Wait for it, or stop it first.',
    'dry.eventBy': '{what}, {when}, by {who}',
    'dry.eventNoOne': '{what}, {when}',
    'dry.noEvents': 'Nothing like this has happened yet, so there is no event to try it with.',
    'dry.waiting': 'Waiting to start…',
    'dry.running': 'Working. Nothing is being changed…',
    'dry.quota': "Claude's limit is reached for now. It goes on when it resets, or stop it.",
    'dry.done': 'Dry run',
    'dry.unchanged': 'nothing was changed',
    'dry.would': 'What it would do',
    'dry.nothing': 'It would change nothing.',
    'dry.nothingYet': 'Nothing yet.',
    'dry.approval.always': 'Waits for approval first',
    'dry.approval.maybe': 'May wait for approval',
    'dry.refused': 'A real run is refused this',
    'dry.hidden': 'a record you cannot open, or one that is not there',
    'dry.details': 'Details',
    'dry.caution': 'These calls were written down, not checked: a real run may still be refused one, for its rights or a wrong value.',
    'dry.report': 'The report it would send',
    'dry.reportKept': 'With this Inbox setting the report would not reach the Inbox. It would stay in Recent runs:',
    'dry.noReport': 'It wrote no report.',
    'dry.runFailed': 'It could not finish',
    'dry.stopped': 'You stopped it.',
  },
  uk: {
    'dry.title': 'Спробувати',
    'dry.hint': 'Запускає її зараз на сьогоднішніх даних і нічого не змінює: ви бачите, що було б зроблено, і звіт, який вона надіслала б. Рахується як один запуск за місяць.',
    'dry.hintAgent': 'Запускає її зараз на сьогоднішніх даних і нічого не змінює: ви бачите, що було б зроблено, і звіт, який вона надіслала б.',
    'dry.start': 'Спробувати',
    'dry.again': 'Спробувати ще раз',
    'dry.stop': 'Зупинити',
    'dry.failed': 'Не вдалося запустити',
    'dry.event': 'Спробувати на події',
    'dry.latestEvent': 'Остання відповідна подія',
    'dry.untried': 'Цю версію ще не пробували.',
    'dry.untriedActive': 'Цю версію ще не пробували. Попередня ще виконується.',
    'dry.busy': 'Ви вже пробуєте «{name}». Дочекайтеся її або спершу зупиніть.',
    'dry.eventBy': '{what}, {when}, {who}',
    'dry.eventNoOne': '{what}, {when}',
    'dry.noEvents': 'Нічого такого ще не траплялося, тож немає події, на якій її спробувати.',
    'dry.waiting': 'Чекає на запуск…',
    'dry.running': 'Працює. Нічого не змінюється…',
    'dry.quota': 'Ліміт Claude поки вичерпано. Вона продовжить, коли він оновиться, або зупиніть її.',
    'dry.done': 'Пробний запуск',
    'dry.unchanged': 'нічого не змінено',
    'dry.would': 'Що було б зроблено',
    'dry.nothing': 'Вона нічого не змінила б.',
    'dry.nothingYet': 'Поки нічого.',
    'dry.approval.always': 'Спершу чекатиме на погодження',
    'dry.approval.maybe': 'Може чекати на погодження',
    'dry.refused': 'Справжньому запуску в цьому відмовлять',
    'dry.hidden': 'запис, до якого у вас немає доступу або якого не існує',
    'dry.details': 'Подробиці',
    'dry.caution': 'Ці дії записано, а не перевірено: справжньому запуску в чомусь можуть відмовити через права або хибне значення.',
    'dry.report': 'Звіт, який вона надіслала б',
    'dry.reportKept': 'З таким налаштуванням Вхідних звіт туди не потрапив би. Він лишився б в останніх запусках:',
    'dry.noReport': 'Звіту вона не написала.',
    'dry.runFailed': 'Не вдалося завершити',
    'dry.stopped': 'Ви її зупинили.',
  },
});

const fill = (s: string, vars: Record<string, string>) => s.replace(/\{(\w+)\}/g, (_m, k: string) => vars[k] ?? '');
const isActive = (r: AutomationDryRunView | null | undefined): boolean => !!r && (AGENT_RUN_ACTIVE_STATUSES as readonly string[]).includes(r.status);

export function TryIt({ saved, version, input, event, agent, check }: {
  /** The saved automation, whose last dry run shows until there is a newer one. */
  saved: { id: string; version: number } | null;
  /** What stands there now: a result is shown only if it is of this. */
  version: AutomationVersion;
  /** What to try as it stands now: the form's values, or the saved automation alone. */
  input: () => Pick<AutomationDryRunInput, 'automationId' | 'draft'>;
  /** What it starts on, when that is an event: the ones to pick from. */
  event: AutomationMatchingEventsInput | null;
  /** It runs as a team agent, whose runs are nobody's month. */
  agent: boolean;
  /** What stands in the way of trying the form, in words; null when nothing does. */
  check?: () => string | null;
}) {
  const t = useT();
  const qc = useQueryClient();
  const [startedId, setStartedId] = useState<string | null>(null);
  /** The event chosen here: '' for the latest one there is, null before any choice. */
  const [choice, setChoice] = useState<string | null>(null);
  /** The other automation, or version, that is being tried when this one may not start. */
  const [other, setOther] = useState<AutomationDryRunView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const automationId = saved?.id ?? null;
  const latest = useLatestDryRun(automationId, saved?.version ?? null);
  const followed = startedId ?? latest.data?.id ?? null;
  const run = useAutomationDryRun(followed, followed === latest.data?.id ? latest.data ?? undefined : undefined);
  const events = useMatchingEvents(event);
  const isOfThis = (v: AutomationDryRunView) => v.automationId === automationId && sameAutomationVersion(v.tried, version);
  const view = run.data ?? null;
  // Until one is chosen here, the one the shown result was tried with.
  const wanted = choice ?? (view && isOfThis(view) ? view.tried.eventId : null);
  const eventId = events.data?.some((e) => e.id === wanted) ? wanted! : '';
  const noEvent = !!event && events.isSuccess && !events.data.length;

  const start = useMutation({
    mutationFn: () => api.post<AutomationDryRunView>('/automations/dry-runs', { ...input(), ...(event && eventId ? { eventId } : {}) }),
    onSuccess: (started) => {
      qc.setQueryData(['automation-dry-run', started.id], started);
      setStartedId(started.id);
      void qc.invalidateQueries({ queryKey: ['automation-latest-dry-run'] });
    },
    onError: async (e) => {
      // One is going already, started elsewhere: followed here if it is of this version, or named, with a way to stop it.
      const running = e instanceof ApiError ? e.details as { reason?: string; runId?: string } | undefined : undefined;
      const going = running?.reason === 'busy' && running.runId ? await api.get<AutomationDryRunView>(`/automations/dry-runs/${running.runId}`).catch(() => null) : null;
      if (!going) setError(e instanceof ApiError ? e.message : t('dry.failed'));
      else if (isOfThis(going)) setStartedId(going.id);
      else setOther(going);
    },
  });
  const stop = useMutation({
    mutationFn: (id: string) => api.post<AutomationDryRunView>(`/automations/dry-runs/${id}/stop`, {}),
    onSettled: (_v, _e, id) => { setOther(null); return qc.invalidateQueries({ queryKey: ['automation-dry-run', id] }); },
  });
  const press = () => {
    const wrong = check?.() ?? null;
    setError(wrong);
    setOther(null);
    if (!wrong) start.mutate();
  };

  const current = !!view && isOfThis(view) && (!event || (view.tried.eventId ?? '') === eventId);
  const busy = start.isPending || isActive(view);
  return (
    <section aria-label={t('dry.title')} className="space-y-3 rounded-lg border border-border bg-surface p-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p className="min-w-0 flex-1 basis-56 text-xs text-muted-foreground">{t(agent ? 'dry.hintAgent' : 'dry.hint')}</p>
        <Button size="sm" type="button" variant="outline" onClick={press} disabled={busy || noEvent || (!!event && events.isLoading)}>
          <FlaskConical size={13} aria-hidden /> {t(current && !busy ? 'dry.again' : 'dry.start')}
        </Button>
      </div>
      {event && (noEvent
        ? <p className="text-xs text-warning">{t('dry.noEvents')}</p>
        : !!events.data?.length && (
          <Field label={t('dry.event')}>
            <Select className="w-full" value={eventId} onChange={(e) => setChoice(e.target.value)} disabled={busy}>
              <option value="">{t('dry.latestEvent')}</option>
              {events.data.map((e) => (
                <option key={e.id} value={e.id}>
                  {fill(t(e.actorName ? 'dry.eventBy' : 'dry.eventNoOne'), { what: e.label ?? t(`auto.event.${event.event.type}`), when: fmtRelative(e.occurredAt), who: e.actorName ?? '' })}
                </option>
              ))}
            </Select>
          </Field>
        ))}
      {error && <p className="text-[13px] text-destructive" role="alert">{error}</p>}
      {other && (
        <div className="flex items-start gap-2 text-[13px]" role="alert">
          <p className="min-w-0 flex-1 break-words text-destructive">{fill(t('dry.busy'), { name: other.name })}</p>
          <StopButton onStop={() => stop.mutate(other.id)} stopping={stop.isPending} />
        </div>
      )}
      {view && (current ? <Outcome view={view} onStop={() => stop.mutate(view.id)} stopping={stop.isPending} /> : (
        <div className="flex min-h-7 items-center gap-2 border-t border-border pt-3 text-xs text-muted-foreground" role="status">
          <span className="min-w-0 flex-1">{t(isActive(view) ? 'dry.untriedActive' : 'dry.untried')}</span>
          {isActive(view) && <StopButton onStop={() => stop.mutate(view.id)} stopping={stop.isPending} />}
        </div>
      ))}
    </section>
  );
}

function StopButton({ onStop, stopping }: { onStop: () => void; stopping: boolean }) {
  const t = useT();
  return <Button size="xs" type="button" variant="ghost" onClick={onStop} disabled={stopping}><Square size={11} aria-hidden /> {t('dry.stop')}</Button>;
}

function Outcome({ view, onStop, stopping }: { view: AutomationDryRunView; onStop: () => void; stopping: boolean }) {
  const t = useT();
  const active = isActive(view);
  const origins = [appOrigin()];
  const reported = view.summary?.trim();
  return (
    <div className="space-y-3 border-t border-border pt-3">
      <div className="flex min-h-7 items-center gap-2 text-xs text-muted-foreground" role="status">
        {active ? (
          <>
            <Spinner className="h-3 w-3" />
            <span className="min-w-0 flex-1">{t(view.status === 'waiting_quota' ? 'dry.quota' : view.status === 'running' ? 'dry.running' : 'dry.waiting')}</span>
            <StopButton onStop={onStop} stopping={stopping} />
          </>
        ) : <span>{t('dry.done')} · {fmtRelative(view.finishedAt ?? view.createdAt)} · {t('dry.unchanged')}</span>}
      </div>
      {(view.calls.length > 0 || active || view.status === 'succeeded' || view.status === 'needs_input') && (
        <div>
          <h4 className="mb-1.5 text-xs font-semibold">{t('dry.would')}</h4>
          {view.calls.length === 0 ? <p className="text-[13px] text-muted-foreground">{t(active ? 'dry.nothingYet' : 'dry.nothing')}</p> : (
            <>
              <ol className="divide-y divide-border rounded-md border border-border bg-card">
                {view.calls.map((c) => <CallLine key={c.id} call={c} />)}
              </ol>
              {!active && <p className="mt-1.5 text-xs text-faint">{t('dry.caution')}</p>}
            </>
          )}
        </div>
      )}
      {view.status === 'cancelled' && <p className="text-[13px] text-muted-foreground">{t('dry.stopped')}</p>}
      {view.status === 'failed' && <p className="text-[13px] text-destructive">{t('dry.runFailed')}{view.error ? `: ${view.error}` : ''}</p>}
      {(view.status === 'succeeded' || view.status === 'needs_input') && (
        <div>
          <h4 className="mb-1.5 text-xs font-semibold">{t('dry.report')}</h4>
          {!view.wouldReport && <p className="mb-1.5 text-xs text-muted-foreground">{t('dry.reportKept')}</p>}
          <div className="rounded-md border border-border bg-card px-3 py-2 text-[13px]">
            {reported ? <RichText doc={answerDoc(reported, origins)} /> : <span className="text-muted-foreground">{t('dry.noReport')}</span>}
          </div>
        </div>
      )}
    </div>
  );
}

function CallLine({ call: c }: { call: DryRunCallView }) {
  const t = useT();
  const { before, after, named } = dryRunWords(c.tool, c.connector, useLocale());
  const label = c.target?.label ?? null;
  return (
    <li className="flex gap-2 px-3 py-2 text-[13px]">
      <span className="w-5 shrink-0 text-right tabular-nums text-faint" aria-hidden>{c.seq}</span>
      <div className="min-w-0 flex-1">
        <p className="break-words [overflow-wrap:anywhere]">
          {before}
          {named && (label === null ? <span className="italic text-muted-foreground">{t('dry.hidden')}</span>
            : c.target?.link ? <Link to={c.target.link} className="font-medium text-primary hover:underline">{label}</Link>
              : <span className="font-medium">{label}</span>)}
          {after}
          {c.becomes && <> → <span className="font-medium">{c.becomes}</span></>}
          {named && c.target?.context && <span className="text-muted-foreground"> · {c.target.context}</span>}
        </p>
        {c.text && <p className="mt-1 line-clamp-4 whitespace-pre-wrap break-words border-l-2 border-border pl-2 text-muted-foreground [overflow-wrap:anywhere]">{c.text}</p>}
        {c.refused && <Badge className="mt-1 bg-destructive/10 text-destructive">{t('dry.refused')}</Badge>}
        {c.approval !== 'never' && <Badge className="mt-1 bg-warning/10 text-warning">{t(`dry.approval.${c.approval}`)}</Badge>}
        {c.arguments && Object.keys(c.arguments).length > 0 && (
          <details className="mt-1">
            <summary className="cursor-pointer list-none text-xs text-muted-foreground hover:text-foreground">{t('dry.details')}</summary>
            <pre className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted/60 p-2 font-mono text-[11px] text-foreground [overflow-wrap:anywhere]">{JSON.stringify(c.arguments, null, 2)}</pre>
          </details>
        )}
      </div>
    </li>
  );
}
