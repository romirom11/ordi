/**
 * An automation in words, wherever it is shown: on its page and in a proposal
 * somebody decides on (components/automations/AutomationProposal.tsx).
 */
import { timeZoneCity, type AutomationEvent, type AutomationSchedule } from '@ordi/shared';
import { formatDay, formatTimeValue } from '../../lib/dates';
import { extendDict, useLocale, useT } from '../../lib/i18n';

extendDict({
  en: {
    'auto.asMe': 'As you',
    'auto.asAgent': 'As {name}',
    'auto.off': 'Off',
    'auto.instruction': 'Instruction',
    'auto.startsOn': 'Starts',
    'auto.runAs': 'Runs as',
    'auto.limits': 'Limits',
    'auto.limitsValue': '{turns} steps · {minutes} min a run · {perHour} runs an hour',
    'auto.notify': 'Inbox',
    'auto.notify.when_found': 'When there is something to report',
    'auto.notify.always': 'Every report, even an empty one',
    'auto.notify.needs_attention': 'Only when it needs me, fails or proposes something',
    'auto.form.filter.project': 'Project',
    'auto.form.filter.company': 'Company',
    'auto.form.filter.deal_stage': 'Deal stage',
    'auto.form.filter.brand': 'Brand',
    'auto.form.filter.repository': 'Repository',
    'auto.forks': 'From forks',
    'auto.forks.on': 'Start it too',
    'auto.forks.off': 'Do not start it',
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
    'auto.sched.weekly': 'Every {days} at {time}, {city} time',
    'auto.sched.daily': 'Every day at {time}, {city} time',
    'auto.sched.minutes': 'Every {n} minutes',
    'auto.sched.hours': 'Every {n} h',
    'auto.sched.once': 'Once, {date} at {time}, {city} time',
  },
  uk: {
    'auto.asMe': 'Від вашого імені',
    'auto.asAgent': 'Від імені {name}',
    'auto.off': 'Вимкнено',
    'auto.instruction': 'Інструкція',
    'auto.startsOn': 'Запускається',
    'auto.runAs': 'Від чийого імені',
    'auto.limits': 'Ліміти',
    'auto.limitsValue': 'кроків: {turns} · {minutes} хв на запуск · запусків на годину: {perHour}',
    'auto.notify': 'Вхідні',
    'auto.notify.when_found': 'Коли є про що звітувати',
    'auto.notify.always': 'Кожен звіт, навіть порожній',
    'auto.notify.needs_attention': 'Лише коли потрібен я, сталася помилка або є пропозиція',
    'auto.form.filter.project': 'Проєкт',
    'auto.form.filter.company': 'Компанія',
    'auto.form.filter.deal_stage': 'Етап угоди',
    'auto.form.filter.brand': 'Бренд',
    'auto.form.filter.repository': 'Репозиторій',
    'auto.forks': 'З форків',
    'auto.forks.on': 'Теж запускають',
    'auto.forks.off': 'Не запускають',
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

export const fill = (s: string, vars: Record<string, string | number>) => s.replace(/\{(\w+)\}/g, (_m, k: string) => String(vars[k] ?? ''));
/** The zone shown before the workspace's has loaded: the one ordi defaults to. */
const DEFAULT_ZONE = 'Europe/Kyiv';

/** "Monday" in the app's language; 1 = Monday … 7 = Sunday. */
export function weekdayName(day: number, locale: string, style: 'long' | 'short' = 'long'): string {
  // 1 January 2024 was a Monday.
  return new Intl.DateTimeFormat(locale === 'uk' ? 'uk-UA' : 'en-US', { weekday: style, timeZone: 'UTC' }).format(new Date(Date.UTC(2024, 0, day)));
}

export function cityOf(timeZone: string | undefined, locale: string): string {
  const tz = timeZone ?? DEFAULT_ZONE;
  return locale === 'uk' && tz === 'Europe/Kyiv' ? 'Київ' : timeZoneCity(tz);
}

/** The schedule in words (R39): "Every Monday at 09:00, Kyiv time", on the reader's own clock and date format. */
function useScheduleWords(): (s: AutomationSchedule) => string {
  const t = useT();
  const locale = useLocale();
  return (s) => {
    if (s.kind === 'interval') {
      return s.minutes % 60 === 0 ? fill(t('auto.sched.hours'), { n: s.minutes / 60 }) : fill(t('auto.sched.minutes'), { n: s.minutes });
    }
    const city = cityOf(s.timezone, locale);
    const time = formatTimeValue(s.time);
    if (s.kind === 'once') return fill(t('auto.sched.once'), { date: formatDay(s.date), time, city });
    if (s.days.length === 7) return fill(t('auto.sched.daily'), { time, city });
    const days = s.days.map((d) => weekdayName(d, locale)).join(', ');
    const words = fill(t('auto.sched.weekly'), { days, time, city });
    return words.charAt(0).toUpperCase() + words.slice(1);
  };
}

/** What starts it, in words: its schedule, or "When a task is created". */
export function useTriggerWords(): (a: { schedule?: AutomationSchedule | null; event?: AutomationEvent | null }) => string {
  const t = useT();
  const schedule = useScheduleWords();
  return (a) => (a.event ? fill(t('auto.event.words'), { event: t(`auto.event.${a.event.type}`, a.event.type) }) : a.schedule ? schedule(a.schedule) : '');
}
