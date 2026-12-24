/**
 * Automations (plan 2026-11-28-001, U6-U7, R29-R40): saved
 * instructions ordi runs on a schedule or when something happens in the
 * workspace (an event type, filters and placeholders from EVENT_TRIGGERS) – as you, through the assistant (a
 * personal automation), or as a team agent (needs agents.manage). The list,
 * the create/edit form, Run now, and each automation's recent runs with
 * their logs. An Inbox report opens here: ?automation=<id>&run=<runId>.
 */
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Bot, ChevronRight, Pencil, Play, Plus, Repeat, Trash2, User } from 'lucide-react';
import {
  AGENT_RUN_ACTIVE_STATUSES, AUTOMATION_DEFAULTS, AUTOMATION_MIN_INTERVAL_MINUTES, AUTOMATION_NOTIFY, TRIGGER_EVENT_TYPES, eventPlaceholders, filterableFields, isPullRequestTrigger,
  timeZoneCity, unknownPlaceholderMessage, unknownPlaceholders,
  type AutomationEvent, type AutomationNotify, type AutomationSchedule, type AutomationVersion, type EventFilterKind, type TriggerEventType,
} from '@ordi/shared';
import { api, ApiError } from '../lib/api';
import { useCan } from '../lib/auth';
import { useNavigate, useSearchParams } from '../lib/router';
import { useLocale, useT, extendDict } from '../lib/i18n';
import {
  useAgents, useAutomationRun, useAutomationRunEvents, useAutomationRuns, useAutomations, useSkills, useWorkspaceTimeZone, type Automation, type AutomationRun,
} from '../lib/queries';
import { DateField } from '../components/DatePicker';
import { Button, EmptyState, Input, PageHeader, Select, Skeleton, Spinner, Switch, Tabs, Textarea, cn, fmtRelative } from '../components/ui';
import { ConfirmDialog, SidePanel, toast } from '../components/overlays';
import { Disclosure, Field } from '../components/settings/primitives';
import { EventLine } from '../components/task/AgentRunsBlock';
import { useCompanies, useDealStages, useProjectsLookup } from '../components/crm/shared';
import { useBoundRepositories, useContentBrands } from '../lib/queries';
import { useModules } from '../components/ModuleGate';
import { TryIt } from '../components/automations/TryIt';
import { SkillDialog } from '../components/skills/SkillDialog';
import { SkillsList } from '../components/skills/SkillsList';
import '../components/skills/i18n';

extendDict({
  en: {
    'auto.subtitle': 'Instructions ordi carries out on a schedule, or when something happens',
    'auto.new': 'New automation',
    'auto.emptyTitle': 'No automations yet',
    'auto.emptyHint': 'Save an instruction – "every Monday at 09:00, summarize my open deals and what is due this week" – and ordi runs it on schedule. The report lands in your Inbox.',
    'auto.loadFailed': 'Could not load automations',
    'auto.asMe': 'As you',
    'auto.asAgent': 'As {name}',
    'auto.off': 'Off',
    'auto.next': 'Next {when}',
    'auto.nothingScheduled': 'Nothing scheduled',
    'auto.listening': 'Waits for its event',
    'auto.running': 'Running',
    'auto.stopped.owner_inactive': 'Stopped: its owner is no longer active',
    'auto.stopped.agent_disabled': 'Stopped: its agent is disabled – enable it under Settings → Agents',
    'auto.skipped': '{n} skipped in the last 24 hours',
    'auto.skip.busy': 'the previous run was still going',
    'auto.skip.hourly_cap': 'the hourly limit',
    'auto.skip.assistant_off': 'the assistant is off',
    'auto.skip.no_credential': 'no Claude credential',
    'auto.skip.turn_limit': 'the monthly turn limit',
    'auto.skip.cost_limit': 'the monthly spend limit',
    'auto.skip.no_permission': 'the role no longer allows the assistant',
    'auto.skip.fork': 'a pull request from a fork',
    'auto.runNow': 'Run now',
    'auto.runQueued': 'A run is queued',
    'auto.edit': 'Edit',
    'auto.delete': 'Delete',
    'auto.deleteTitle': 'Delete this automation?',
    'auto.deleteBody': 'It stops running, and a run in progress is cancelled. Its past runs stay in the activity log.',
    'auto.deleted': 'Automation deleted',
    'auto.saved': 'Automation saved',
    'auto.actionFailed': 'Could not do that',
    'auto.instruction': 'Instruction',
    'auto.schedule': 'Schedule',
    'auto.startsOn': 'Starts',
    'auto.runAs': 'Runs as',
    'auto.owner': 'Owner',
    'auto.madeBy': 'Made by',
    'auto.madeBy.created': 'Created by {name} via {app}',
    'auto.madeBy.changed': 'Last changed via {app}',
    'auto.limits': 'Limits',
    'auto.limitsValue': '{turns} steps · {minutes} min a run · {perHour} runs an hour',
    'auto.notify': 'Inbox',
    'auto.notify.when_found': 'When there is something to report',
    'auto.notify.always': 'Every report, even an empty one',
    'auto.notifyHint': 'Failures, questions and proposals always arrive. Every run stays in Recent runs.',
    'auto.notify.needs_attention': 'Only when it needs me, fails or proposes something',
    'auto.recentRuns': 'Recent runs',
    'auto.noRuns': 'No runs yet. Run it now to see what it reports.',
    'auto.trigger.schedule': 'on schedule',
    'auto.trigger.manual': 'Run now',
    'auto.trigger.event': 'on its event',
    'auto.noReport': 'No report.',
    'auto.nothingToReport': 'Nothing to report',
    'auto.logFailed': 'Could not load the log.',
    'auto.noEvents': 'Nothing logged yet.',
    // the form
    'auto.form.newTitle': 'New automation',
    'auto.form.editTitle': 'Edit automation',
    'auto.form.name': 'Name',
    'auto.form.namePlaceholder': 'Weekly pipeline review',
    'auto.form.instructionPlaceholder': 'Summarize my open deals and what is due this week.',
    'auto.form.instructionHint': 'Nobody is there while it runs: say what to do, and what to report.',
    'auto.form.runAsMe': 'Me – with my access, through the assistant',
    'auto.form.runAsAgent': 'A team agent',
    'auto.form.agent': 'Agent',
    'auto.form.chooseAgent': 'Choose an agent',
    'auto.form.kind.weekly': 'On days of the week',
    'auto.form.kind.interval': 'Every few minutes or hours',
    'auto.form.kind.once': 'Once',
    'auto.form.days': 'Days',
    'auto.form.everyDay': 'Every day',
    'auto.form.time': 'Time',
    'auto.form.date': 'Date',
    'auto.form.minutes': 'Every (minutes, at least {min})',
    'auto.form.zone': 'Local times are {city} time.',
    'auto.form.maxTurns': 'Steps a run',
    'auto.form.maxRunMinutes': 'Minutes a run',
    'auto.form.maxRunsPerHour': 'Runs an hour',
    'auto.form.enabled': 'On',
    'auto.form.save': 'Save',
    'auto.form.create': 'Create',
    'auto.form.cancel': 'Cancel',
    'auto.form.pickDay': 'Pick at least one day',
    'auto.form.needsInstruction': 'Write what it should do first',
    'auto.form.startsOn.schedule': 'On a schedule',
    'auto.form.startsOn.event': 'When something happens in the workspace',
    'auto.form.event': 'Event',
    'auto.form.any': 'Any',
    'auto.form.filter.project': 'Project',
    'auto.form.filter.company': 'Company',
    'auto.form.filter.deal_stage': 'Deal stage',
    'auto.form.filter.brand': 'Brand',
    'auto.form.filter.repository': 'Repository',
    'auto.form.forks': 'Also start on pull requests from forks',
    'auto.form.forksHint': 'On a public repository anyone can open one. The run can read its title and branch name, and it works with the access of whoever it runs as.',
    'auto.forks': 'From forks',
    'auto.forks.on': 'Start it too',
    'auto.forks.off': 'Do not start it',
    'auto.form.placeholders': 'Placeholders, filled in from the event:',
    'auto.form.eventHint': 'It starts only on events that whoever it runs as can see. What an automation run does starts no other automation.',
    // the event in words, after "When"
    'auto.event.words': 'When {event}',
    'auto.event.task.created': 'a task is created',
    'auto.event.task.updated': 'a task is edited',
    'auto.event.task.status_changed': 'a task changes status',
    'auto.event.task.assigned': 'a task is assigned',
    'auto.event.comment.created': 'someone comments on a task',
    'auto.event.project.created': 'a project is created',
    'auto.event.lead.created': 'a lead is created',
    'auto.event.deal.stage_changed': 'a deal moves to another stage',
    'auto.event.deal.won': 'a deal is won',
    'auto.event.deal.lost': 'a deal is lost',
    'auto.event.quote.accepted': 'a client accepts a quote',
    'auto.event.quote.declined': 'a client declines a quote',
    'auto.event.invoice.created': 'an invoice is created',
    'auto.event.invoice.sent': 'an invoice is sent',
    'auto.event.invoice.overdue': 'an invoice becomes overdue',
    'auto.event.invoice.paid': 'an invoice is paid',
    'auto.event.payment.recorded': 'a payment is recorded',
    'auto.event.content.submitted': 'a publication is submitted for review',
    'auto.event.content.approved': 'a publication is approved',
    'auto.event.content.returned': 'a publication is returned with a correction',
    'auto.event.content.published': 'a publication is marked published',
    'auto.event.pull_request.opened': 'a pull request is opened',
    'auto.event.pull_request.updated': 'a pull request gets new commits',
    'auto.event.pull_request.merged': 'a pull request is merged',
    'auto.event.pull_request.ci_failed': 'checks fail on a pull request',
    // the schedule in words
    'auto.sched.weekly': 'Every {days} at {time}, {city} time',
    'auto.sched.daily': 'Every day at {time}, {city} time',
    'auto.sched.minutes': 'Every {n} minutes',
    'auto.sched.hours': 'Every {n} h',
    'auto.sched.once': 'Once, {date} at {time}, {city} time',
  },
  uk: {
    'auto.subtitle': 'Інструкції, які ordi виконує за розкладом або коли щось стається',
    'auto.new': 'Нова автоматизація',
    'auto.emptyTitle': 'Автоматизацій ще немає',
    'auto.emptyHint': 'Збережіть інструкцію – «щопонеділка о 09:00 підсумуй мої відкриті угоди та що треба зробити цього тижня» – і ordi виконуватиме її за розкладом. Звіт приходить у Вхідні.',
    'auto.loadFailed': 'Не вдалося завантажити автоматизації',
    'auto.asMe': 'Від вашого імені',
    'auto.asAgent': 'Від імені {name}',
    'auto.off': 'Вимкнено',
    'auto.next': 'Наступний запуск {when}',
    'auto.nothingScheduled': 'Нічого не заплановано',
    'auto.listening': 'Чекає на свою подію',
    'auto.running': 'Виконується',
    'auto.stopped.owner_inactive': 'Зупинено: власник більше не активний',
    'auto.stopped.agent_disabled': 'Зупинено: агента вимкнено – увімкніть його в Налаштуваннях → Агенти',
    'auto.skipped': 'Пропущено за останні 24 години: {n}',
    'auto.skip.busy': 'попередній запуск ще тривав',
    'auto.skip.hourly_cap': 'ліміт на годину',
    'auto.skip.assistant_off': 'асистента вимкнено',
    'auto.skip.no_credential': 'немає доступу до Claude',
    'auto.skip.turn_limit': 'місячний ліміт звернень',
    'auto.skip.cost_limit': 'місячний ліміт витрат',
    'auto.skip.no_permission': 'роль більше не дозволяє асистента',
    'auto.skip.fork': 'пулреквест із форку',
    'auto.runNow': 'Запустити зараз',
    'auto.runQueued': 'Запуск у черзі',
    'auto.edit': 'Редагувати',
    'auto.delete': 'Видалити',
    'auto.deleteTitle': 'Видалити цю автоматизацію?',
    'auto.deleteBody': 'Вона більше не запускатиметься, а поточний запуск буде скасовано. Минулі запуски залишаться в журналі дій.',
    'auto.deleted': 'Автоматизацію видалено',
    'auto.saved': 'Автоматизацію збережено',
    'auto.actionFailed': 'Не вдалося виконати дію',
    'auto.instruction': 'Інструкція',
    'auto.schedule': 'Розклад',
    'auto.startsOn': 'Запускається',
    'auto.runAs': 'Від чийого імені',
    'auto.owner': 'Власник',
    'auto.madeBy': 'Походження',
    'auto.madeBy.created': 'Створено: {name}, через {app}',
    'auto.madeBy.changed': 'Востаннє змінено через {app}',
    'auto.limits': 'Ліміти',
    'auto.limitsValue': 'кроків: {turns} · {minutes} хв на запуск · запусків на годину: {perHour}',
    'auto.notify': 'Вхідні',
    'auto.notify.when_found': 'Коли є про що звітувати',
    'auto.notify.always': 'Кожен звіт, навіть порожній',
    'auto.notifyHint': 'Помилки, запитання та пропозиції надходять завжди. Кожен запуск видно в останніх запусках.',
    'auto.notify.needs_attention': 'Лише коли потрібен я, сталася помилка або є пропозиція',
    'auto.recentRuns': 'Останні запуски',
    'auto.noRuns': 'Запусків ще не було. Запустіть зараз, щоб побачити звіт.',
    'auto.trigger.schedule': 'за розкладом',
    'auto.trigger.manual': 'вручну',
    'auto.trigger.event': 'на подію',
    'auto.noReport': 'Без звіту.',
    'auto.nothingToReport': 'Нема про що звітувати',
    'auto.logFailed': 'Не вдалося завантажити журнал.',
    'auto.noEvents': 'Поки що порожньо.',
    'auto.form.newTitle': 'Нова автоматизація',
    'auto.form.editTitle': 'Редагування автоматизації',
    'auto.form.name': 'Назва',
    'auto.form.namePlaceholder': 'Щотижневий огляд воронки',
    'auto.form.instructionPlaceholder': 'Підсумуй мої відкриті угоди та що треба зробити цього тижня.',
    'auto.form.instructionHint': 'Під час запуску поруч нікого немає: скажіть, що зробити і про що звітувати.',
    'auto.form.runAsMe': 'Я – з моїм доступом, через асистента',
    'auto.form.runAsAgent': 'Агент команди',
    'auto.form.agent': 'Агент',
    'auto.form.chooseAgent': 'Оберіть агента',
    'auto.form.kind.weekly': 'У дні тижня',
    'auto.form.kind.interval': 'Кожні кілька хвилин чи годин',
    'auto.form.kind.once': 'Один раз',
    'auto.form.days': 'Дні',
    'auto.form.everyDay': 'Щодня',
    'auto.form.time': 'Час',
    'auto.form.date': 'Дата',
    'auto.form.minutes': 'Кожні (хвилин, щонайменше {min})',
    'auto.form.zone': 'Час указано за часовим поясом: {city}.',
    'auto.form.maxTurns': 'Кроків на запуск',
    'auto.form.maxRunMinutes': 'Хвилин на запуск',
    'auto.form.maxRunsPerHour': 'Запусків на годину',
    'auto.form.enabled': 'Увімкнено',
    'auto.form.save': 'Зберегти',
    'auto.form.create': 'Створити',
    'auto.form.cancel': 'Скасувати',
    'auto.form.pickDay': 'Оберіть хоча б один день',
    'auto.form.needsInstruction': 'Спершу напишіть, що вона має зробити',
    'auto.form.startsOn.schedule': 'За розкладом',
    'auto.form.startsOn.event': 'Коли щось стається в робочому просторі',
    'auto.form.event': 'Подія',
    'auto.form.any': 'Будь-який',
    'auto.form.filter.project': 'Проєкт',
    'auto.form.filter.company': 'Компанія',
    'auto.form.filter.deal_stage': 'Етап угоди',
    'auto.form.filter.brand': 'Бренд',
    'auto.form.filter.repository': 'Репозиторій',
    'auto.form.forks': 'Запускати й на пулреквести з форків',
    'auto.form.forksHint': 'У публічному репозиторії такий пулреквест може відкрити будь-хто. Запуск може прочитати його назву й назву гілки, а працює він із доступом того, від чийого імені запущений.',
    'auto.forks': 'З форків',
    'auto.forks.on': 'Теж запускають',
    'auto.forks.off': 'Не запускають',
    'auto.form.placeholders': 'Підстановки, які заповнюються з події:',
    'auto.form.eventHint': 'Вона працює від імені того, кого ви обрали, тож запускається лише на події, які він бачить. Те, що робить запуск автоматизації, не запускає інших автоматизацій.',
    'auto.event.words': 'Коли {event}',
    'auto.event.task.created': 'створено задачу',
    'auto.event.task.updated': 'задачу змінено',
    'auto.event.task.status_changed': 'задача змінює статус',
    'auto.event.task.assigned': 'задачу призначено',
    'auto.event.comment.created': 'хтось коментує задачу',
    'auto.event.project.created': 'створено проєкт',
    'auto.event.lead.created': 'створено лід',
    'auto.event.deal.stage_changed': 'угода переходить на інший етап',
    'auto.event.deal.won': 'угоду виграно',
    'auto.event.deal.lost': 'угоду програно',
    'auto.event.quote.accepted': 'клієнт приймає комерційну пропозицію',
    'auto.event.quote.declined': 'клієнт відхиляє комерційну пропозицію',
    'auto.event.invoice.created': 'створено рахунок',
    'auto.event.invoice.sent': 'рахунок надіслано',
    'auto.event.invoice.overdue': 'рахунок прострочено',
    'auto.event.invoice.paid': 'рахунок оплачено',
    'auto.event.payment.recorded': 'записано оплату',
    'auto.event.content.submitted': 'публікацію надіслано на погодження',
    'auto.event.content.approved': 'публікацію погоджено',
    'auto.event.content.returned': 'публікацію повернуто на виправлення',
    'auto.event.content.published': 'публікацію позначено опублікованою',
    'auto.event.pull_request.opened': 'відкрито пулреквест',
    'auto.event.pull_request.updated': 'у пулреквесті нові коміти',
    'auto.event.pull_request.merged': 'пулреквест змерджено',
    'auto.event.pull_request.ci_failed': 'у пулреквесті впали перевірки',
    'auto.sched.weekly': '{days} о {time} (час: {city})',
    'auto.sched.daily': 'Щодня о {time} (час: {city})',
    'auto.sched.minutes': 'Кожні {n} хв',
    'auto.sched.hours': 'Кожні {n} год',
    'auto.sched.once': 'Один раз, {date} о {time} (час: {city})',
  },
});

const fill = (s: string, vars: Record<string, string | number>) => s.replace(/\{(\w+)\}/g, (_m, k: string) => String(vars[k] ?? ''));
const ACTIVE: readonly string[] = AGENT_RUN_ACTIVE_STATUSES;
/** The zone shown before the workspace's has loaded: the one ordi defaults to. */
const DEFAULT_ZONE = 'Europe/Kyiv';

/** "Monday" in the app's language; 1 = Monday … 7 = Sunday. */
function weekdayName(day: number, locale: string, style: 'long' | 'short' = 'long'): string {
  // 1 January 2024 was a Monday.
  return new Intl.DateTimeFormat(locale === 'uk' ? 'uk-UA' : 'en-US', { weekday: style, timeZone: 'UTC' }).format(new Date(Date.UTC(2024, 0, day)));
}

function cityOf(timeZone: string | undefined, locale: string): string {
  const tz = timeZone ?? DEFAULT_ZONE;
  return locale === 'uk' && tz === 'Europe/Kyiv' ? 'Київ' : timeZoneCity(tz);
}

/** The schedule in words (R39): "Every Monday at 09:00, Kyiv time". */
function useScheduleWords(): (s: AutomationSchedule) => string {
  const t = useT();
  const locale = useLocale();
  return (s) => {
    if (s.kind === 'interval') {
      return s.minutes % 60 === 0 ? fill(t('auto.sched.hours'), { n: s.minutes / 60 }) : fill(t('auto.sched.minutes'), { n: s.minutes });
    }
    const city = cityOf(s.timezone, locale);
    if (s.kind === 'once') return fill(t('auto.sched.once'), { date: s.date, time: s.time, city });
    if (s.days.length === 7) return fill(t('auto.sched.daily'), { time: s.time, city });
    const days = s.days.map((d) => weekdayName(d, locale)).join(', ');
    const words = fill(t('auto.sched.weekly'), { days, time: s.time, city });
    return words.charAt(0).toUpperCase() + words.slice(1);
  };
}

/** What starts it, in words: its schedule, or "When a task is created". */
function useTriggerWords(): (a: Pick<Automation, 'schedule' | 'event'>) => string {
  const t = useT();
  const schedule = useScheduleWords();
  return (a) => (a.event ? fill(t('auto.event.words'), { event: t(`auto.event.${a.event.type}`, a.event.type) }) : a.schedule ? schedule(a.schedule) : '');
}

function errorText(e: unknown, fallback: string): string {
  return e instanceof ApiError ? e.message : fallback;
}

function statusTone(status: string): string {
  if (status === 'succeeded') return 'bg-success/10 text-success';
  if (status === 'failed') return 'bg-destructive/10 text-destructive';
  if (status === 'needs_input' || status === 'waiting_quota') return 'bg-warning/10 text-warning';
  if (status === 'cancelled') return 'bg-muted text-faint';
  return 'bg-primary/10 text-primary';
}

function StatusPill({ status }: { status: string }) {
  const t = useT();
  return <span className={cn('rounded px-1.5 py-0.5 text-[11px] font-medium', statusTone(status))}>{t(`runs.status.${status}`, status)}</span>;
}

function useAutomationActions(a: Pick<Automation, 'id' | 'version'>) {
  const t = useT();
  const qc = useQueryClient();
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['automations'] });
    qc.invalidateQueries({ queryKey: ['automation-runs', a.id] });
  };
  const runNow = useMutation({
    mutationFn: () => api.post<{ runId: string }>(`/automations/${a.id}/run`, {}),
    onSuccess: () => { toast(t('auto.runQueued')); refresh(); },
    onError: (e) => toast(errorText(e, t('auto.actionFailed')), 'error'),
  });
  const toggle = useMutation({
    mutationFn: (enabled: boolean) => api.patch(`/automations/${a.id}`, { enabled, version: a.version }),
    onSuccess: refresh,
    onError: (e) => { toast(errorText(e, t('auto.actionFailed')), 'error'); refresh(); },
  });
  return { runNow, toggle, refresh };
}

/** Where it stands: stopped and why, off, running, or when it runs next. */
function StateLine({ a }: { a: Automation }) {
  const t = useT();
  if (a.stoppedReason) return <span className="text-warning">{t(`auto.stopped.${a.stoppedReason}`)}</span>;
  if (a.activeRun) return <span className="text-primary">{t('auto.running')}</span>;
  if (!a.enabled) return <span className="text-faint">{t('auto.off')}</span>;
  if (a.event) return <span>{t('auto.listening')}</span>;
  return <span>{a.nextRunAt ? fill(t('auto.next'), { when: fmtRelative(a.nextRunAt) }) : t('auto.nothingScheduled')}</span>;
}

function AutomationRow({ a, onOpen }: { a: Automation; onOpen: () => void }) {
  const t = useT();
  const words = useTriggerWords();
  const { runNow, toggle } = useAutomationActions(a);
  return (
    <li className="flex items-center gap-3 px-3 py-2.5 text-[13px] transition-colors duration-150 hover:bg-muted/60">
      <button type="button" onClick={onOpen} className="flex min-w-0 flex-1 items-start gap-3 text-left">
        {a.runAs === 'me' ? <User size={15} className="mt-0.5 shrink-0 text-muted-foreground" aria-hidden /> : <Bot size={15} className="mt-0.5 shrink-0 text-muted-foreground" aria-hidden />}
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate font-medium">{a.name}</span>
            {a.lastRun && <StatusPill status={a.lastRun.status} />}
          </div>
          <p className="mt-0.5 truncate text-muted-foreground">
            {words(a)} · {a.runAs === 'me' ? t('auto.asMe') : fill(t('auto.asAgent'), { name: a.agent?.name ?? '' })} · <StateLine a={a} />
          </p>
        </div>
      </button>
      {!a.event && (
        <Button size="sm" variant="ghost" onClick={() => runNow.mutate()} disabled={runNow.isPending || !!a.activeRun || !!a.stoppedReason}>
          <Play size={13} /> {t('auto.runNow')}
        </Button>
      )}
      <Switch checked={a.enabled} onChange={(v) => toggle.mutate(v)} disabled={toggle.isPending} label={t('auto.form.enabled')} />
    </li>
  );
}

function RunLog({ automationId, run }: { automationId: string; run: AutomationRun }) {
  const t = useT();
  const q = useAutomationRunEvents(automationId, run.id, ACTIVE.includes(run.status));
  if (q.isLoading) return <div className="px-3 py-2"><Spinner /></div>;
  if (q.isError) return <p className="px-3 py-2 text-xs text-destructive">{t('auto.logFailed')}</p>;
  const events = q.data ?? [];
  if (!events.length) return <p className="px-3 py-2 text-xs text-muted-foreground">{t('auto.noEvents')}</p>;
  return (
    <div className="mt-2 max-h-80 overflow-y-auto rounded-md border border-border bg-surface px-2.5 py-2">
      {events.map((e) => <EventLine key={e.id} event={e} />)}
    </div>
  );
}

function fmtDuration(ms: number | null): string | null {
  if (ms == null) return null;
  const s = Math.max(0, Math.round(ms / 1000));
  return s >= 60 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : `${s}s`;
}

function RunItem({ automationId, run, open, onToggle }: { automationId: string; run: AutomationRun; open: boolean; onToggle: () => void }) {
  const t = useT();
  const duration = fmtDuration(run.durationMs);
  return (
    <li className="px-3 py-2.5 text-[13px]">
      <button type="button" onClick={onToggle} className="flex w-full min-w-0 items-start gap-2 text-left" aria-expanded={open}>
        <ChevronRight size={14} className={cn('mt-0.5 shrink-0 text-faint transition-transform', open && 'rotate-90')} aria-hidden />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <StatusPill status={run.status} />
            {run.nothingToReport && <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">{t('auto.nothingToReport')}</span>}
            <span>{t(`auto.trigger.${run.trigger}`, run.trigger)}</span>
            <span>{fmtRelative(run.finishedAt ?? run.startedAt ?? run.createdAt)}</span>
            {duration && <span className="tabular-nums">{duration}</span>}
            {run.costUsd != null && <span className="tabular-nums">${run.costUsd.toFixed(2)}</span>}
          </div>
          {!ACTIVE.includes(run.status) && (
            <p className={cn('mt-1 whitespace-pre-wrap break-words', run.status === 'failed' ? 'text-destructive' : 'text-foreground')}>
              {run.summary || run.error || t('auto.noReport')}
            </p>
          )}
        </div>
      </button>
      {open && <RunLog automationId={automationId} run={run} />}
    </li>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex gap-3 py-1 text-[13px]">
      <span className="w-28 shrink-0 text-muted-foreground">{label}</span>
      <span className="min-w-0 flex-1">{children}</span>
    </div>
  );
}

/** The automation as it is saved, to tell a result of it from one of another version. */
const versionOf = (a: Automation): AutomationVersion => ({
  runAs: a.runAs, agentUserId: a.agent?.id ?? null, instruction: a.instruction, maxTurns: a.maxTurns, maxRunMinutes: a.maxRunMinutes, notify: a.notify,
  trigger: a.event ? { type: 'event', event: a.event } : { type: 'schedule', schedule: a.schedule! },
});

function AutomationDetail({ a, initialRun, onEdit, onClose }: { a: Automation; initialRun: string | null; onEdit: () => void; onClose: () => void }) {
  const t = useT();
  const words = useTriggerWords();
  const runs = useAutomationRuns(a.id);
  // An Inbox report may link to a run older than the newest page: fetched on its own.
  const pastPage = !!initialRun && !!runs.data && !runs.data.some((r) => r.id === initialRun);
  const linked = useAutomationRun(a.id, initialRun, pastPage);
  const shown = [...(runs.data ?? []), ...(pastPage && linked.data ? [linked.data] : [])];
  const { runNow } = useAutomationActions(a);
  const qc = useQueryClient();
  const [openRun, setOpenRun] = useState<string | null>(initialRun);
  const [confirmDelete, setConfirmDelete] = useState(false);
  useEffect(() => { setOpenRun(initialRun); }, [initialRun]);
  const remove = useMutation({
    mutationFn: () => api.del(`/automations/${a.id}`),
    onSuccess: () => { toast(t('auto.deleted')); qc.invalidateQueries({ queryKey: ['automations'] }); onClose(); },
    onError: (e) => toast(errorText(e, t('auto.actionFailed')), 'error'),
  });
  const skipReasons = Object.entries(a.skipped.reasons).map(([r, n]) => `${t(`auto.skip.${r}`, r)} (${n})`).join(', ');
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap gap-2">
        {!a.event && (
          <Button size="sm" variant="primary" onClick={() => runNow.mutate()} disabled={runNow.isPending || !!a.activeRun || !!a.stoppedReason}>
            <Play size={13} /> {t('auto.runNow')}
          </Button>
        )}
        <Button size="sm" onClick={onEdit}><Pencil size={13} /> {t('auto.edit')}</Button>
        <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(true)}><Trash2 size={13} /> {t('auto.delete')}</Button>
      </div>
      <div>
        <Fact label={a.event ? t('auto.startsOn') : t('auto.schedule')}>{words(a)} · <StateLine a={a} /></Fact>
        {a.event && filterableFields(a.event.type).filter((fd) => a.event!.filters[fd.key]).map((fd) => (
          <Fact key={fd.key} label={t(`auto.form.filter.${fd.filter}`)}><FilterName kind={fd.filter!} id={a.event!.filters[fd.key]!} /></Fact>
        ))}
        {a.event && isPullRequestTrigger(a.event.type) && <Fact label={t('auto.forks')}>{t(a.event.forks ? 'auto.forks.on' : 'auto.forks.off')}</Fact>}
        <Fact label={t('auto.runAs')}>{a.runAs === 'me' ? t('auto.asMe') : fill(t('auto.asAgent'), { name: a.agent?.name ?? '' })}</Fact>
        {a.runAs === 'agent' && <Fact label={t('auto.owner')}>{a.owner.name}</Fact>}
        <Fact label={t('auto.notify')}>{t(`auto.notify.${a.notify}`)}</Fact>
        <Fact label={t('auto.limits')}>{fill(t('auto.limitsValue'), { turns: a.maxTurns, minutes: a.maxRunMinutes, perHour: a.maxRunsPerHour })}</Fact>
        {(a.createdVia || a.changedVia) && (
          <Fact label={t('auto.madeBy')}>
            {[a.createdVia && fill(t('auto.madeBy.created'), { name: a.owner.name, app: a.createdVia }), a.changedVia && fill(t('auto.madeBy.changed'), { app: a.changedVia })].filter(Boolean).join(' · ')}
          </Fact>
        )}
        {a.skipped.total > 0 && <p className="mt-1 text-xs text-warning">{fill(t('auto.skipped'), { n: a.skipped.total })}: {skipReasons}</p>}
      </div>
      <div>
        <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('auto.instruction')}</h3>
        <p className="whitespace-pre-wrap rounded-md border border-border bg-surface px-3 py-2 text-[13px]">{a.instruction}</p>
      </div>
      <TryIt
        key={a.id} saved={a} version={versionOf(a)} agent={a.runAs === 'agent'} input={() => ({ automationId: a.id })}
        event={a.event ? { automationId: a.id, event: a.event, runAs: a.runAs } : null}
      />
      <div>
        <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('auto.recentRuns')}</h3>
        {runs.isLoading ? <Skeleton className="h-12 w-full" /> : shown.length === 0 ? (
          <p className="text-[13px] text-muted-foreground">{t('auto.noRuns')}</p>
        ) : (
          <ul className="divide-y divide-border rounded-lg border border-border bg-card">
            {shown.map((r) => (
              <RunItem key={r.id} automationId={a.id} run={r} open={openRun === r.id} onToggle={() => setOpenRun(openRun === r.id ? null : r.id)} />
            ))}
          </ul>
        )}
      </div>
      <ConfirmDialog
        open={confirmDelete} onClose={() => setConfirmDelete(false)} onConfirm={() => remove.mutate()} danger pending={remove.isPending}
        title={t('auto.deleteTitle')} body={t('auto.deleteBody')} confirmLabel={t('auto.delete')}
      />
    </div>
  );
}

type FilterOption = { id: string; name: string };
type FilterFieldProps = { kind: EventFilterKind; value: string; onChange: (v: string) => void; /** The project chosen beside it: a repository is one of its own. */ projectId?: string };

/** The name of a filter's project, company, deal stage, brand or repository, once the list has loaded. */
function FilterName({ kind, id }: { kind: EventFilterKind; id: string }) {
  if (kind === 'repository') return <RepositoryName id={id} />;
  return kind === 'brand' ? <BrandName id={id} /> : <ListedName kind={kind} id={id} />;
}

function BrandName({ id }: { id: string }) {
  return <OptionName options={useBrandOptions()} id={id} />;
}

function RepositoryName({ id }: { id: string }) {
  return <OptionName options={useRepositoryOptions()} id={id} />;
}

function ListedName({ kind, id }: { kind: EventFilterKind; id: string }) {
  return <OptionName options={useFilterOptions(kind)} id={id} />;
}

function OptionName({ options, id }: { options: FilterOption[]; id: string }) {
  return <>{options.find((o) => o.id === id)?.name ?? '…'}</>;
}

/** What a filter of `kind` picks from. Each list is the one the CRM and project pages already load. */
function useFilterOptions(kind: EventFilterKind): FilterOption[] {
  const projects = useProjectsLookup();
  const companies = useCompanies();
  const stages = useDealStages();
  if (kind === 'project') return (projects.data ?? []).map((p) => ({ id: p.id, name: p.key ? `${p.key} – ${p.name}` : p.name }));
  if (kind === 'company') return (companies.data ?? []).map((c) => ({ id: c.id, name: c.name }));
  return (stages.data ?? []).map((st) => ({ id: st.id, name: st.name }));
}

/** The brands the reader can see: loaded only where a brand filter shows, as the content module may be off. */
function useBrandOptions(): FilterOption[] {
  const brands = useContentBrands();
  return (brands.data ?? []).map((b) => ({ id: b.id, name: b.name }));
}

/** The repositories of the projects the reader can open, or of the chosen one: loaded only where a repository filter shows. */
function useRepositoryOptions(projectId?: string): FilterOption[] {
  const repositories = useBoundRepositories();
  return (repositories.data ?? []).filter((r) => !projectId || r.projectIds.includes(projectId)).map((r) => ({ id: r.id, name: r.fullName }));
}

function FilterField(props: FilterFieldProps) {
  if (props.kind === 'repository') return <RepositoryFilterField {...props} />;
  return props.kind === 'brand' ? <BrandFilterField {...props} /> : <ListedFilterField {...props} />;
}

function BrandFilterField(props: FilterFieldProps) {
  return <FilterSelect {...props} options={useBrandOptions()} />;
}

function RepositoryFilterField(props: FilterFieldProps) {
  return <FilterSelect {...props} options={useRepositoryOptions(props.projectId)} />;
}

function ListedFilterField(props: FilterFieldProps) {
  return <FilterSelect {...props} options={useFilterOptions(props.kind)} />;
}

function FilterSelect({ kind, value, onChange, options }: FilterFieldProps & { options: FilterOption[] }) {
  const t = useT();
  return (
    <Field label={t(`auto.form.filter.${kind}`)}>
      <Select className="w-full" value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">{t('auto.form.any')}</option>
        {/* Still loading, or no longer theirs to see: never shown as "Any", which it is not. */}
        {value && !options.some((o) => o.id === value) && <option value={value}>…</option>}
        {options.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
      </Select>
    </Field>
  );
}

interface FormState {
  name: string;
  instruction: string;
  runAs: 'me' | 'agent';
  agentUserId: string;
  startsOn: 'schedule' | 'event';
  eventType: TriggerEventType;
  /** Filter values by field key; empty is "any". */
  filters: Record<string, string>;
  /** A pull request from a fork starts it too. */
  forks: boolean;
  kind: AutomationSchedule['kind'];
  days: number[];
  time: string;
  date: string;
  minutes: number;
  enabled: boolean;
  maxTurns: number;
  maxRunMinutes: number;
  maxRunsPerHour: number;
  notify: AutomationNotify;
}

function initialForm(a: Automation | null, canPersonal: boolean): FormState {
  const s = a?.schedule;
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  return {
    name: a?.name ?? '', instruction: a?.instruction ?? '', runAs: a?.runAs ?? (canPersonal ? 'me' : 'agent'), agentUserId: a?.agent?.id ?? '',
    startsOn: a?.event ? 'event' : 'schedule', eventType: a?.event?.type ?? 'task.created', filters: a?.event?.filters ?? {}, forks: a?.event?.forks ?? false,
    kind: s?.kind ?? 'weekly', days: s?.kind === 'weekly' ? s.days : [1], time: s && s.kind !== 'interval' ? s.time : '09:00',
    date: s?.kind === 'once' ? s.date : tomorrow, minutes: s?.kind === 'interval' ? s.minutes : 60,
    enabled: a?.enabled ?? true, maxTurns: a?.maxTurns ?? AUTOMATION_DEFAULTS.maxTurns, maxRunMinutes: a?.maxRunMinutes ?? AUTOMATION_DEFAULTS.maxRunMinutes,
    maxRunsPerHour: a?.maxRunsPerHour ?? AUTOMATION_DEFAULTS.maxRunsPerHour, notify: a?.notify ?? AUTOMATION_DEFAULTS.notify,
  };
}

/** The event part of the form, with the filters its type declares and that are set. */
function eventOf(f: FormState): AutomationEvent {
  const keys = new Set(filterableFields(f.eventType).map((fd) => fd.key));
  return { type: f.eventType, filters: Object.fromEntries(Object.entries(f.filters).filter(([k, v]) => keys.has(k) && v)), ...(isPullRequestTrigger(f.eventType) && f.forks ? { forks: true } : {}) };
}

function scheduleOf(f: FormState, zone: string | undefined): AutomationSchedule {
  if (f.kind === 'interval') return { kind: 'interval', minutes: f.minutes };
  if (f.kind === 'once') return { kind: 'once', date: f.date, time: f.time, ...(zone ? { timezone: zone } : {}) };
  return { kind: 'weekly', days: f.days, time: f.time, ...(zone ? { timezone: zone } : {}) };
}

/** What a new automation opens with: a skill's name and instruction, when it is made from one. */
type Prefill = Pick<FormState, 'name' | 'instruction'>;

function AutomationForm({ a, prefill, onDone }: { a: Automation | null; prefill?: Prefill; onDone: (saved: Automation) => void }) {
  const t = useT();
  const locale = useLocale();
  const can = useCan();
  const canPersonal = can('assistant.use');
  const canTeam = can('agents.manage');
  const agents = useAgents(canTeam && !a);
  const qc = useQueryClient();
  const [f, setF] = useState<FormState>(() => ({ ...initialForm(a, canPersonal), ...prefill }));
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => setF((prev) => ({ ...prev, [k]: v }));
  // Publication events only where the content module is on (or the automation already starts on one).
  const modules = useModules();
  const eventTypes = TRIGGER_EVENT_TYPES.filter((type) => !type.startsWith('content.') || modules.enabled('content') || type === f.eventType);
  // An edit keeps the zone it was saved in; a new schedule gets the workspace's from the API.
  const zone = a?.schedule && a.schedule.kind !== 'interval' ? a.schedule.timezone : undefined;
  const workspaceZone = useWorkspaceTimeZone();
  const save = useMutation({
    mutationFn: () => {
      const body = {
        name: f.name, instruction: f.instruction, enabled: f.enabled,
        ...(f.startsOn === 'event' ? { event: eventOf(f) } : { schedule: scheduleOf(f, zone) }),
        maxTurns: f.maxTurns, maxRunMinutes: f.maxRunMinutes, maxRunsPerHour: f.maxRunsPerHour, notify: f.notify,
      };
      return a
        ? api.patch<Automation>(`/automations/${a.id}`, { ...body, version: a.version })
        : api.post<Automation>('/automations', { ...body, runAs: f.runAs, agentUserId: f.runAs === 'agent' ? f.agentUserId : null });
    },
    onSuccess: (saved) => {
      toast(t('auto.saved'));
      qc.invalidateQueries({ queryKey: ['automations'] });
      onDone(saved);
    },
    onError: (e) => setError(errorText(e, t('auto.actionFailed'))),
  });
  /** What the API would refuse (R32), said before the round trip. */
  const wrong = (): string | null => {
    if (f.startsOn === 'schedule' && f.kind === 'weekly' && !f.days.length) return t('auto.form.pickDay');
    const unknown = unknownPlaceholders(f.instruction, f.startsOn === 'event' ? f.eventType : null);
    return unknown.length ? unknownPlaceholderMessage(unknown) : null;
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const problem = wrong();
    setError(problem);
    if (!problem) save.mutate();
  };
  const runAs = a?.runAs ?? f.runAs;
  // Trying it needs less than saving it: something to do, and whoever does it.
  const cannotTry = () => (!f.instruction.trim() ? t('auto.form.needsInstruction') : !a && f.runAs === 'agent' && !f.agentUserId ? t('auto.form.chooseAgent') : wrong());
  const tried = () => ({
    ...(a ? { automationId: a.id } : {}),
    draft: {
      name: f.name, instruction: f.instruction, ...(f.startsOn === 'event' ? { event: eventOf(f) } : { schedule: scheduleOf(f, zone) }),
      maxTurns: f.maxTurns, maxRunMinutes: f.maxRunMinutes, notify: f.notify, runAs, agentUserId: !a && f.runAs === 'agent' ? f.agentUserId : null,
    },
  });
  const version: AutomationVersion = {
    runAs, agentUserId: a ? a.agent?.id ?? null : f.runAs === 'agent' ? f.agentUserId || null : null, instruction: f.instruction,
    maxTurns: f.maxTurns, maxRunMinutes: f.maxRunMinutes, notify: f.notify,
    trigger: f.startsOn === 'event' ? { type: 'event', event: eventOf(f) } : { type: 'schedule', schedule: scheduleOf(f, zone) },
  };
  const listensTo = f.startsOn !== 'event' || (!a && f.runAs === 'agent' && !f.agentUserId) ? null
    : { ...(a ? { automationId: a.id } : {}), event: eventOf(f), runAs, agentUserId: !a && f.runAs === 'agent' ? f.agentUserId : null };
  const toggleDay = (d: number) => set('days', f.days.includes(d) ? f.days.filter((x) => x !== d) : [...f.days, d].sort((x, y) => x - y));
  const num = (v: string, min: number) => Math.max(min, Number(v) || min);
  const claudeAgents = (agents.data ?? []).filter((x) => x.runtime === 'claude_code');

  return (
    <form onSubmit={submit} className="space-y-4">
      <Field label={t('auto.form.name')}>
        <Input value={f.name} onChange={(e) => set('name', e.target.value)} placeholder={t('auto.form.namePlaceholder')} required maxLength={120} autoFocus />
      </Field>
      {!a && canPersonal && canTeam && (
        <Field label={t('auto.runAs')}>
          <Select className="w-full" value={f.runAs} onChange={(e) => set('runAs', e.target.value as FormState['runAs'])}>
            <option value="me">{t('auto.form.runAsMe')}</option>
            <option value="agent">{t('auto.form.runAsAgent')}</option>
          </Select>
        </Field>
      )}
      {!a && f.runAs === 'agent' && (
        <Field label={t('auto.form.agent')}>
          <Select className="w-full" value={f.agentUserId} onChange={(e) => set('agentUserId', e.target.value)} required>
            <option value="">{t('auto.form.chooseAgent')}</option>
            {claudeAgents.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
          </Select>
        </Field>
      )}
      <Field label={t('auto.instruction')}>
        <Textarea value={f.instruction} onChange={(e) => set('instruction', e.target.value)} placeholder={t('auto.form.instructionPlaceholder')} rows={5} required maxLength={8000} />
        <span className="mt-1 block text-xs text-faint">{t('auto.form.instructionHint')}</span>
        {f.startsOn === 'event' && (
          <span className="mt-1 flex flex-wrap items-center gap-1 text-xs text-faint">
            {t('auto.form.placeholders')}
            {eventPlaceholders(f.eventType).map((p) => (
              <button
                key={p} type="button" onClick={() => set('instruction', `${f.instruction}{{${p}}}`)}
                className="rounded border border-border px-1 font-mono text-[11px] text-muted-foreground hover:bg-muted/60"
              >
                {`{{${p}}}`}
              </button>
            ))}
          </span>
        )}
      </Field>
      <Field label={t('auto.startsOn')}>
        <Select className="w-full" value={f.startsOn} onChange={(e) => set('startsOn', e.target.value as FormState['startsOn'])}>
          <option value="schedule">{t('auto.form.startsOn.schedule')}</option>
          <option value="event">{t('auto.form.startsOn.event')}</option>
        </Select>
      </Field>
      {f.startsOn === 'event' ? (
        <>
          <Field label={t('auto.form.event')}>
            <Select className="w-full" value={f.eventType} onChange={(e) => set('eventType', e.target.value as TriggerEventType)}>
              {eventTypes.map((type) => <option key={type} value={type}>{fill(t('auto.event.words'), { event: t(`auto.event.${type}`, type) })}</option>)}
            </Select>
          </Field>
          {filterableFields(f.eventType).map((fd) => (
            <FilterField
              key={fd.key} kind={fd.filter!} value={f.filters[fd.key] ?? ''} projectId={f.filters.projectId}
              // Another project has other repositories: the one chosen goes with the old.
              onChange={(v) => set('filters', { ...f.filters, [fd.key]: v, ...(fd.filter === 'project' && v ? { repositoryId: '' } : {}) })}
            />
          ))}
          {isPullRequestTrigger(f.eventType) && (
            <div>
              <label className="flex items-center gap-2 text-[13px]">
                <Switch checked={f.forks} onChange={(v) => set('forks', v)} label={t('auto.form.forks')} />
                {t('auto.form.forks')}
              </label>
              <p className="mt-1 text-xs text-faint">{t('auto.form.forksHint')}</p>
            </div>
          )}
          <p className="text-xs text-faint">{t('auto.form.eventHint')}</p>
        </>
      ) : (
        <>
        <Field label={t('auto.schedule')}>
          <Select className="w-full" value={f.kind} onChange={(e) => set('kind', e.target.value as FormState['kind'])}>
            <option value="weekly">{t('auto.form.kind.weekly')}</option>
            <option value="interval">{t('auto.form.kind.interval')}</option>
            <option value="once">{t('auto.form.kind.once')}</option>
          </Select>
        </Field>
        {f.kind === 'weekly' && (
          <div>
            <span className="mb-1 block text-xs font-medium text-muted-foreground">{t('auto.form.days')}</span>
            <div className="flex flex-wrap gap-1.5">
              {[1, 2, 3, 4, 5, 6, 7].map((d) => (
                <button
                  key={d} type="button" onClick={() => toggleDay(d)} aria-pressed={f.days.includes(d)}
                  className={cn('rounded-md border px-2 py-1 text-xs', f.days.includes(d) ? 'border-primary bg-primary/10 text-primary' : 'border-border text-muted-foreground hover:bg-muted/60')}
                >
                  {weekdayName(d, locale, 'short')}
                </button>
              ))}
              <button type="button" onClick={() => set('days', [1, 2, 3, 4, 5, 6, 7])} className="rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-muted/60">
                {t('auto.form.everyDay')}
              </button>
            </div>
          </div>
        )}
        {f.kind === 'interval' ? (
          <Field label={fill(t('auto.form.minutes'), { min: AUTOMATION_MIN_INTERVAL_MINUTES })}>
            <Input type="number" min={AUTOMATION_MIN_INTERVAL_MINUTES} step={5} value={f.minutes} onChange={(e) => set('minutes', num(e.target.value, AUTOMATION_MIN_INTERVAL_MINUTES))} />
          </Field>
        ) : (
          <div className="flex gap-3">
            {f.kind === 'once' && (
              <Field label={t('auto.form.date')} className="flex-1">
                <DateField value={f.date} onChange={(v) => { if (v) set('date', v); }} clearable={false} />
              </Field>
            )}
            <Field label={t('auto.form.time')} className="flex-1">
              <Input type="time" value={f.time} onChange={(e) => set('time', e.target.value)} required />
            </Field>
          </div>
        )}
        {f.kind !== 'interval' && <p className="text-xs text-faint">{fill(t('auto.form.zone'), { city: cityOf(zone ?? workspaceZone, locale) })}</p>}
        </>
      )}
      <Field label={t('auto.notify')}>
        <Select className="w-full" value={f.notify} onChange={(e) => set('notify', e.target.value as FormState['notify'])}>
          {AUTOMATION_NOTIFY.map((n) => <option key={n} value={n}>{t(`auto.notify.${n}`)}</option>)}
        </Select>
        <span className="mt-1 block text-xs text-faint">{t('auto.notifyHint')}</span>
      </Field>
      <Disclosure label={t('auto.limits')}>
        <div className="flex gap-3">
          <Field label={t('auto.form.maxTurns')} className="flex-1">
            <Input type="number" min={1} max={200} value={f.maxTurns} onChange={(e) => set('maxTurns', num(e.target.value, 1))} />
          </Field>
          <Field label={t('auto.form.maxRunMinutes')} className="flex-1">
            <Input type="number" min={1} max={120} value={f.maxRunMinutes} onChange={(e) => set('maxRunMinutes', num(e.target.value, 1))} />
          </Field>
          <Field label={t('auto.form.maxRunsPerHour')} className="flex-1">
            <Input type="number" min={1} max={60} value={f.maxRunsPerHour} onChange={(e) => set('maxRunsPerHour', num(e.target.value, 1))} />
          </Field>
        </div>
      </Disclosure>
      <label className="flex items-center gap-2 text-[13px]">
        <Switch checked={f.enabled} onChange={(v) => set('enabled', v)} label={t('auto.form.enabled')} />
        {t('auto.form.enabled')}
      </label>
      <TryIt saved={a} version={version} agent={runAs === 'agent'} input={tried} event={listensTo} check={cannotTry} />
      {error && <p className="text-[13px] text-destructive" role="alert">{error}</p>}
      <div className="flex justify-end gap-2">
        <Button type="submit" variant="primary" disabled={save.isPending}>{a ? t('auto.form.save') : t('auto.form.create')}</Button>
      </div>
    </form>
  );
}

export function AutomationsPage() {
  const t = useT();
  const can = useCan();
  const allowed = can('assistant.use') || can('agents.manage');
  const list = useAutomations(allowed);
  const params = useSearchParams();
  const navigate = useNavigate();
  const openId = params.get('automation');
  const openRun = params.get('run');
  // Skills live beside automations: ?tab=skills, and ?skill=<id> opens one.
  // ?new=1&skill=<id> is a new automation made from one ("Make it an automation").
  const fromSkill = params.get('new') ? params.get('skill') : null;
  const openSkill = fromSkill ? null : params.get('skill');
  const tab = params.get('tab') === 'skills' || openSkill ? 'skills' : 'automations';
  const skills = useSkills(!!fromSkill);
  const source = fromSkill ? skills.data?.find((s) => s.id === fromSkill) : undefined;
  const [newSkill, setNewSkill] = useState(false);
  const [editing, setEditing] = useState<Automation | 'new' | null>(null);
  const items = list.data ?? [];
  const open = openId ? items.find((x) => x.id === openId) ?? null : null;
  const close = () => navigate('/automations');
  /** The form: a new automation, one being edited, or one made from a skill, once that has loaded. */
  const form = editing ?? (source ? 'new' as const : null);
  const closeForm = () => { setEditing(null); if (fromSkill) close(); };
  // The skill is gone, or no longer shared: say so and leave the list.
  const missing = !!fromSkill && skills.isSuccess && !source;
  useEffect(() => { if (missing) { toast.error(t('skill.gone')); navigate('/automations', { replace: true }); } }, [missing]);

  const newButton = <Button variant="primary" onClick={() => setEditing('new')}><Plus size={14} /> {t('auto.new')}</Button>;
  const newSkillButton = can('assistant.use') ? <Button variant="primary" onClick={() => setNewSkill(true)}><Plus size={14} /> {t('skill.new')}</Button> : undefined;
  return (
    <div className="launcher-gap flex min-h-0 flex-1 flex-col overflow-y-auto">
      <PageHeader
        title={t('nav.automations')}
        subtitle={t(tab === 'skills' ? 'skill.subtitle' : 'auto.subtitle')}
        actions={tab === 'skills' ? newSkillButton : allowed ? newButton : undefined}
      />
      {allowed && (
        <Tabs
          className="px-6 pt-3"
          tabs={[{ key: 'automations', label: t('skill.tab.automations') }, { key: 'skills', label: t('skill.tab') }]}
          value={tab}
          onChange={(next) => navigate(next === 'skills' ? '/automations?tab=skills' : '/automations')}
        />
      )}
      {tab === 'skills' ? (
        <SkillsList
          openId={openSkill} onOpen={(id) => navigate(id ? `/automations?tab=skills&skill=${id}` : '/automations?tab=skills')}
          action={newSkillButton}
        />
      ) : list.isLoading ? (
        <div className="space-y-3 px-6 pt-5">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-12 w-full" />)}</div>
      ) : list.isError ? (
        <EmptyState icon={<Repeat size={20} />} title={t('auto.loadFailed')} />
      ) : items.length === 0 ? (
        <EmptyState icon={<Repeat size={20} />} title={t('auto.emptyTitle')} hint={t('auto.emptyHint')} action={allowed ? newButton : undefined} />
      ) : (
        <div className="px-6 pb-10 pt-5">
          <ul className="divide-y divide-border rounded-lg border border-border bg-card">
            {items.map((a) => <AutomationRow key={a.id} a={a} onOpen={() => navigate(`/automations?automation=${a.id}`)} />)}
          </ul>
        </div>
      )}
      <SidePanel open={!!open && !form} onClose={close} title={open?.name ?? ''} icon={<Repeat size={16} />}>
        {open && <AutomationDetail a={open} initialRun={openRun} onEdit={() => setEditing(open)} onClose={close} />}
      </SidePanel>
      <SidePanel open={!!form} onClose={closeForm} title={form === 'new' ? t('auto.form.newTitle') : t('auto.form.editTitle')} icon={<Repeat size={16} />}>
        {form && (
          <AutomationForm
            key={form === 'new' ? `new-${source?.id ?? ''}` : form.id}
            a={form === 'new' ? null : form}
            prefill={form === 'new' && source ? { name: source.name, instruction: source.instruction } : undefined}
            onDone={(saved) => { setEditing(null); navigate(`/automations?automation=${saved.id}`); }}
          />
        )}
      </SidePanel>
      <SkillDialog open={newSkill} onClose={() => setNewSkill(false)} />
    </div>
  );
}
