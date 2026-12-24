/** The client's page in the client's language: its strings, dates, money and the sentence about a project. */
import type { ClientPageDay, ClientPageProject } from '@ordi/shared';
import { extendDict, type Locale } from '../../lib/i18n';
import { parseDay } from '../../lib/dates';

export const WORDS: Record<Locale, Record<string, string>> = {
  en: {
    'portal.waiting': 'Waiting for you',
    'portal.nothing': 'Nothing is waiting for you right now.',
    'portal.kind.quote': 'Quote {number}',
    'portal.kind.change_order': 'Change order {number}',
    'portal.changeTo': 'Change to the project “{project}”, {number}',
    'portal.kind.invoice': 'Invoice {number}',
    'portal.dated': '{status} {date}',
    'portal.datedIssue': '{status}, issued {date}',
    'portal.validUntil': '{amount}, valid until {date}',
    'portal.validWas': '{amount}, was valid until {date}',
    'portal.dueBy': '{amount}, pay by {date}',
    'portal.overdue': '{amount}, was due {date}',
    'portal.posts': '{brand}: {posts} to approve',
    'portal.answer': 'Answer',
    'portal.review': 'Review',
    'portal.open': 'Open',
    'portal.state.starting': 'Starts {date}.',
    'portal.state.active': 'In progress.',
    'portal.state.paused': 'On hold.',
    'portal.state.finished': 'Finished.',
    'portal.state.closed': 'Closed.',
    'portal.next': 'Next: {name}.',
    'portal.nextBy': 'Next: {name}, by {date}.',
    'portal.nextWas': 'Next: {name}, planned for {date}.',
    'portal.finish': 'Planned finish: {date}.',
    'portal.finishWas': 'The planned finish was {date}.',
    'portal.stagesDone': 'Done: {n}',
    'portal.done': 'Done',
    'portal.hours': 'Billable hours: {month} this month, {total} in total.',
    'portal.request': 'Send a request',
    'portal.documents': 'Documents',
    'portal.showAll': 'Show {n} more',
    'portal.paidInvoices': 'Paid invoices: {n}',
    'portal.question': 'Question from {company}',
    'portal.invalid': 'This link does not work. Ask whoever sent it for a new one.',
    'portal.loadFailed': 'The page did not load. Check the connection and try again.',
    'portal.retry': 'Try again',
  },
  uk: {
    'portal.waiting': 'Чекає на вас',
    'portal.nothing': 'Зараз від вас нічого не потрібно.',
    'portal.kind.quote': 'Пропозиція {number}',
    'portal.kind.change_order': 'Зміна до проєкту {number}',
    'portal.changeTo': 'Зміна до проєкту «{project}», {number}',
    'portal.kind.invoice': 'Рахунок {number}',
    'portal.dated': '{status} {date}',
    'portal.datedIssue': '{status}, документ від {date}',
    'portal.validUntil': '{amount}, діє до {date}',
    'portal.validWas': '{amount}, діяла до {date}',
    'portal.dueBy': '{amount}, сплатити до {date}',
    'portal.overdue': '{amount}, термін був {date}',
    'portal.posts': '{brand}: {posts} на погодження',
    'portal.answer': 'Відповісти',
    'portal.review': 'Переглянути',
    'portal.open': 'Відкрити',
    'portal.state.starting': 'Початок {date}.',
    'portal.state.active': 'У роботі.',
    'portal.state.paused': 'На паузі.',
    'portal.state.finished': 'Завершено.',
    'portal.state.closed': 'Закрито.',
    'portal.next': 'Далі етап «{name}».',
    'portal.nextBy': 'Далі етап «{name}», до {date}.',
    'portal.nextWas': 'Далі етап «{name}», планували до {date}.',
    'portal.finish': 'Плануємо завершити {date}.',
    'portal.finishWas': 'Планували завершити {date}.',
    'portal.stagesDone': 'Готово: {n}',
    'portal.done': 'Готово',
    'portal.hours': 'Оплачувані години: {month} цього місяця, {total} загалом.',
    'portal.request': 'Надіслати запит',
    'portal.documents': 'Документи',
    'portal.showAll': 'Показати ще {n}',
    'portal.paidInvoices': 'Оплачені рахунки: {n}',
    'portal.question': 'Запитання від компанії «{company}»',
    'portal.invalid': 'Це посилання не працює. Попросіть нове в того, хто його надіслав.',
    'portal.loadFailed': 'Сторінка не завантажилася. Перевірте зʼєднання та спробуйте ще раз.',
    'portal.retry': 'Спробувати ще раз',
  },
};
extendDict(WORDS);

type T = (key: string) => string;

export const fill = (text: string, values: Record<string, string | number>): string =>
  text.replace(/\{(\w+)\}/g, (_, k: string) => String(values[k] ?? ''));

/** Formats by the page's language, not by what this browser remembers of ordi. */
export function formats(locale: Locale) {
  const tag = locale === 'uk' ? 'uk-UA' : 'en-GB';
  const year = new Date().getFullYear();
  return {
    day(value: string): string {
      const d = parseDay(value);
      if (!d) return '';
      // Ukrainian adds «р.» after the year, whose full stop would double at the end of a sentence.
      return d.toLocaleDateString(tag, { day: 'numeric', month: 'long', ...(d.getFullYear() === year ? {} : { year: 'numeric' }) }).replace(/\s*р\.$/, '');
    },
    money: (amount: number, currency: string): string =>
      new Intl.NumberFormat(tag, { style: 'currency', currency, ...(Number.isInteger(amount) ? { minimumFractionDigits: 0 } : {}) }).format(amount),
    number: (n: number): string => new Intl.NumberFormat(tag, { maximumFractionDigits: 1 }).format(n),
    posts(n: number): string {
      if (locale === 'en') return n === 1 ? '1 post' : `${n} posts`;
      return `${n} ${{ one: 'допис', few: 'дописи' }[new Intl.PluralRules('uk').select(n) as 'one' | 'few'] ?? 'дописів'}`;
    },
  };
}
export type Formats = ReturnType<typeof formats>;

function stagesSentence({ done, total }: { done: number; total: number }, locale: Locale): string {
  if (done === total && total > 1) return locale === 'en' ? 'All stages are done.' : 'Усі етапи готові.';
  if (locale === 'en') return `${done} of ${total} ${total === 1 ? 'stage' : 'stages'} ${done === 1 ? 'is' : 'are'} done.`;
  return `Готово ${done} з ${total} ${total === 1 ? 'етапу' : 'етапів'}.`;
}

/** "In progress. 3 of 5 stages are done. Next: Design, by 14 January. Planned finish: 1 March." */
export function projectSentence(s: NonNullable<ClientPageProject['status']>, t: T, locale: Locale, f: Formats): string {
  const dated = (day: ClientPageDay | null, now: string, was: string, values: Record<string, string> = {}) =>
    (day ? fill(t(day.past ? was : now), { ...values, date: f.day(day.day) }) : null);
  return [
    fill(t(`portal.state.${s.state}`), { date: s.startsOn ? f.day(s.startsOn) : '' }),
    s.stages?.done ? stagesSentence(s.stages, locale) : null,
    s.next && (dated(s.next.by, 'portal.nextBy', 'portal.nextWas', { name: s.next.name }) ?? fill(t('portal.next'), { name: s.next.name })),
    dated(s.finish, 'portal.finish', 'portal.finishWas'),
  ].filter(Boolean).join(' ');
}
