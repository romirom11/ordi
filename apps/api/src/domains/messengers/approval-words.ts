/**
 * What an approval says in a messenger (plan 2026-12-24-006, KD8, R17): the
 * proposal's facts (agents/proposal-details.ts) in the person's language, the
 * buttons under them, and how it ended.
 *
 * Every text of a record passes `cleaner` here, so there is one place that
 * keeps passwords out of the message always, and amounts of money while they
 * are not shown in messengers (KD7).
 */
import { AMOUNT_HIDDEN, PROPOSAL_TITLES, isMoneyKey, reminderDay, textWithoutAmounts, type McpToolName } from '@ordi/shared';
import { formatMoney } from '../finance/service';
import type { ProposalDetails, ProposalFact, RuleFact } from '../agents/proposal-details';
import { PASTED_SECRET_MARKER, redactPastedSecrets } from '../agents/pasted-secrets';
import type { Line } from './adapter';
import type { BotLocale } from './words';

type Said = Record<BotLocale, string>;

const W = {
  to: { en: 'To', uk: 'Кому' },
  noAddress: { en: 'The client has no billing address, so nothing can be sent until you add one', uk: 'У клієнта немає адреси для рахунків, тож надіслати нічого не вдасться, доки її не додати' },
  channel: { en: 'Channel', uk: 'Канал' },
  attached: { en: 'Attached', uk: 'Вкладення' },
  amount: { en: 'Amount', uk: 'Сума' },
  subject: { en: 'Subject', uk: 'Тема' },
  letter: { en: 'The email says', uk: 'Текст листа' },
  reason: { en: 'Reason', uk: 'Причина' },
  replacesText: { en: 'Replaces the whole text. The new one begins', uk: 'Замінює весь текст. Новий починається так' },
  replacesDescription: { en: 'Replaces the whole description. The new one begins', uk: 'Замінює весь опис. Новий починається так' },
  clearsText: { en: 'Removes the whole text', uk: 'Видаляє весь текст' },
  clearsDescription: { en: 'Removes the whole description', uk: 'Видаляє весь опис' },
  readAll: { en: 'Read it all in ordi', uk: 'Прочитати повністю в ordi' },
  instruction: { en: 'Read it: this is what the assistant will do each time it runs', uk: 'Прочитайте: саме це асистент робитиме за кожним запуском' },
  budget: { en: 'Budget in money', uk: 'Бюджет у грошах' },
  budgetHours: { en: 'Budget in hours', uk: 'Бюджет у годинах' },
  monthly: { en: '{value} each month', uk: '{value} щомісяця' },
  renames: { en: 'New title', uk: 'Нова назва' },
  sets: { en: 'Sets', uk: 'Змінює' },
  cleared: { en: 'none', uk: 'немає' },
  movesTasks: { en: 'Its tasks ({count}) move to "{to}"', uk: 'Задачі з нього ({count}) перейдуть у «{to}»' },
  newDefault: { en: 'New tasks will get "{to}": it becomes the default status', uk: 'Нові задачі отримуватимуть «{to}»: він стане статусом за замовчуванням' },
  noTasks: { en: 'It holds no tasks', uk: 'Задач у ньому немає' },
  hours: { en: 'Hours that get a rate', uk: 'Годин отримають ставку' },
  hoursAt: { en: 'at {rates} per hour', uk: 'по {rates} за годину' },
  hoursLeft: { en: 'Hours left without a rate, because none is set for them', uk: 'Годин лишаться без ставки, бо для них її не вказано' },
  withdraws: { en: 'It is approved now. The change takes it back to draft, to be approved again', uk: 'Зараз її погоджено. Після зміни вона знову стане чернеткою і потребуватиме погодження' },
  text: { en: 'Text', uk: 'Текст' },
  goesOut: { en: 'Goes out', uk: 'Вийде' },
  atOnce: { en: 'at once', uk: 'одразу' },
  byHand: { en: 'not connected, a person publishes it', uk: 'не під’єднано, публікує людина' },
  untitled: { en: 'Untitled', uk: 'Без назви' },
  notShown: { en: 'Also to be approved, texts not shown here', uk: 'Також буде погоджено, текстів тут немає' },
  noTime: { en: 'no time set', uk: 'час не вказано' },
  files: { en: 'Files', uk: 'Файлів' },
  media: { en: 'Media', uk: 'Медіа' },
  instead: { en: 'instead of {name}', uk: 'замість {name}' },
  lines: { en: 'Lines', uk: 'Рядки' },
  replacesLines: { en: 'Replaces all lines. The new ones', uk: 'Замінює всі рядки. Нові' },
  andMore: { en: 'And more: {count}', uk: 'І ще: {count}' },
  how: { en: 'Repeats', uk: 'Повторюється' },
  next: { en: 'Next one', uk: 'Наступний' },
  sending: { en: 'Each invoice', uk: 'Кожен рахунок' },
  sentByItself: { en: 'ordi emails it by itself', uk: 'ordi надсилає сам' },
  leftAsDraft: { en: 'is left as a draft', uk: 'лишається чернеткою' },
  state: { en: 'State', uk: 'Стан' },
  active: { en: 'on', uk: 'увімкнено' },
  paused: { en: 'paused', uk: 'призупинено' },
  off: { en: 'off', uk: 'вимкнено' },
  when: { en: 'When', uk: 'Коли' },
  onDueDate: { en: 'On the due date', uk: 'У день оплати' },
  beforeDue: { en: '', uk: 'За {n} дн. до терміну оплати' },
  afterDue: { en: '', uk: 'Через {n} дн. після терміну оплати' },
  secretHidden: { en: '[secret hidden]', uk: '[секрет приховано]' },
  amountHidden: { en: AMOUNT_HIDDEN, uk: '[суму приховано]' },

  approve: { en: 'Approve', uk: 'Погодити' },
  decline: { en: 'Decline', uk: 'Відхилити' },
  back: { en: 'Back', uk: 'Назад' },
  sure: { en: 'Are you sure? This leaves the company and cannot be taken back.', uk: 'Точно? Це вийде за межі компанії, і скасувати буде не можна.' },

  changed: { en: 'This changed after you were asked, so nothing was done. This is what it is now:', uk: 'Після запитання це змінилося, тож нічого не зроблено. Ось як це виглядає зараз:' },
  lapsed: { en: 'The second question went unanswered, so nothing was done.', uk: 'На друге запитання відповіді не було, тож нічого не зроблено.' },
  late: { en: 'Your press reached ordi late, so nothing was done. Please decide again.', uk: 'Ваше натискання дійшло до ordi із запізненням, тож нічого не зроблено. Вирішіть, будь ласка, ще раз.' },
  interrupted: { en: 'This was interrupted before anything was done. Please decide again.', uk: 'Це перервалося, перш ніж щось було зроблено. Вирішіть, будь ласка, ще раз.' },

  running: { en: 'Approved. Working on it…', uk: 'Погоджено. Виконую…' },
  approved: { en: 'Approved and done.', uk: 'Погоджено й виконано.' },
  approvedInApp: { en: 'Approved in ordi and done.', uk: 'Погоджено в ordi й виконано.' },
  publishing: { en: 'Approved. ordi is publishing it now: {link}', uk: 'Погоджено. ordi зараз публікує: {link}' },
  partly: { en: 'Approved, but not everything went through. See in ordi: {link}', uk: 'Погоджено, але виконано не все. Подивіться в ordi: {link}' },
  declined: { en: 'Declined. Nothing was done.', uk: 'Відхилено. Нічого не зроблено.' },
  declinedInApp: { en: 'Declined in ordi. Nothing was done.', uk: 'Відхилено в ordi. Нічого не зроблено.' },
  expired: { en: 'Nobody decided in time, so nothing was done.', uk: 'Термін минув без рішення, тож нічого не зроблено.' },
  failed: { en: 'Approved, but it did not work: {error}', uk: 'Погоджено, але не вдалося: {error}' },
  unknown: { en: 'Approved, but it is not known whether it was carried out. Check in ordi before you try again: {link}', uk: 'Погоджено, але невідомо, чи це виконано. Перевірте в ordi, перш ніж пробувати ще раз: {link}' },
  replaced: { en: 'This changed after you were asked, so nothing was done. See the newer message.', uk: 'Після запитання це змінилося, тож нічого не зроблено. Дивіться новіше повідомлення.' },
  elsewhere: { en: 'This can no longer be decided here. Decide in ordi: {link}', uk: 'Тут це більше не можна вирішити. Вирішіть в ordi: {link}' },
  hidden: { en: 'An action waits for your approval, but it cannot be shown here. See it in ordi: {link}', uk: 'Одна дія чекає на ваше погодження, але показати її тут не можна. Подивіться в ordi: {link}' },
  deadButton: { en: 'This button has already been used or is out of date.', uk: 'Цю кнопку вже використано, або вона застаріла.' },
  onIt: { en: 'Working on it…', uk: 'Виконую…' },
} as const satisfies Record<string, Said>;

const FREQUENCY: Record<string, Said> = {
  weekly: { en: 'every week', uk: 'щотижня' }, monthly: { en: 'every month', uk: 'щомісяця' },
  quarterly: { en: 'every quarter', uk: 'щокварталу' }, yearly: { en: 'every year', uk: 'щороку' },
};

/** The fields a call sets, as a person calls them; one not here goes by its own name. */
const FIELDS: Record<string, Said> = {
  status: { en: 'status', uk: 'статус' }, priority: { en: 'priority', uk: 'пріоритет' }, type: { en: 'type', uk: 'тип' }, labels: { en: 'labels', uk: 'мітки' },
  assigneeIds: { en: 'assignees', uk: 'виконавці' }, assigneeId: { en: 'assignee', uk: 'виконавець' }, reporterId: { en: 'reporter', uk: 'постановник' }, leadId: { en: 'lead', uk: 'керівник' },
  dueDate: { en: 'due date', uk: 'термін' }, startDate: { en: 'start date', uk: 'початок' }, targetDate: { en: 'target date', uk: 'завершення' }, endDate: { en: 'end date', uk: 'кінцева дата' },
  parentId: { en: 'parent task', uk: 'батьківська задача' }, milestone: { en: 'milestone', uk: 'віха' }, cycle: { en: 'cycle', uk: 'цикл' }, customFields: { en: 'custom fields', uk: 'власні поля' },
  addLinks: { en: 'new links', uk: 'нові посилання' }, links: { en: 'new links', uk: 'нові посилання' }, summary: { en: 'summary', uk: 'короткий опис' }, pinned: { en: 'pinned', uk: 'закріплено' },
  publishAt: { en: 'time', uk: 'час' }, timezone: { en: 'time zone', uk: 'часовий пояс' }, topic: { en: 'topic', uk: 'тема' }, rubric: { en: 'rubric', uk: 'рубрика' }, account: { en: 'account', uk: 'акаунт' },
  mediaNote: { en: 'media note', uk: 'нотатка про медіа' }, blocker: { en: 'blocker', uk: 'перешкода' }, sources: { en: 'sources', uk: 'джерела' }, targetUrl: { en: 'target link', uk: 'цільове посилання' },
  position: { en: 'place', uk: 'місце' }, senderId: { en: 'sender', uk: 'відправник' }, date: { en: 'date', uk: 'дата' }, currency: { en: 'currency', uk: 'валюта' }, taxRate: { en: 'tax', uk: 'податок' },
  language: { en: 'language', uk: 'мова' }, note: { en: 'note', uk: 'нотатка' }, description: { en: 'description', uk: 'опис' }, shared: { en: 'shared with everyone', uk: 'спільна для всіх' }, projectId: { en: 'project', uk: 'проєкт' },
};

/** The second button: what happens and to whom, so it cannot be pressed for another. */
const YES: Record<string, Said> = {
  send_invoice: { en: 'Yes, send {label} to {to}', uk: 'Так, надіслати {label} на {to}' },
  send_quote: { en: 'Yes, send {label} to {to}', uk: 'Так, надіслати {label} на {to}' },
  send_invoice_reminder: { en: 'Yes, remind {to} about {label}', uk: 'Так, нагадати {to} про {label}' },
  publish_content_now: { en: 'Yes, publish to {to}', uk: 'Так, опублікувати в {to}' },
  approve_content: { en: 'Yes, approve for {to}', uk: 'Так, погодити для {to}' },
  pause_content: { en: 'Yes, resume for {to}', uk: 'Так, відновити для {to}' },
  create_recurring_invoice: { en: 'Yes, email invoices to {to}', uk: 'Так, надсилати рахунки на {to}' },
  update_recurring_invoice: { en: 'Yes, change invoices to {to}', uk: 'Так, змінити рахунки на {to}' },
  accept_suggestion: { en: 'Yes: {context}, {to}', uk: 'Так: {context}, {to}' },
  set_reminder_rule: { en: 'Yes, email clients by this rule', uk: 'Так, писати клієнтам за цим правилом' },
};
const YES_OTHER: Said = { en: 'Yes, do it: {label}', uk: 'Так, виконати: {label}' };

const fill = (text: string, vars: Record<string, string>) => text.replace(/\{(\w+)\}/g, (whole, key: string) => vars[key] ?? whole);
export const word = (locale: BotLocale, key: keyof typeof W, vars: Record<string, string> = {}): string => fill(W[key][locale], vars);

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '').trimEnd()}…` : text);

/** A record's text as it may stand in the message: on one line, so it cannot pass for a line of ordi's own. */
export function cleaner(locale: BotLocale, amounts: boolean): (text: string, max?: number) => string {
  return (text, max = MOST_CHARS) => {
    const safe = redactPastedSecrets(text).split(PASTED_SECRET_MARKER).join(W.secretHidden[locale]);
    const shown = amounts ? safe : textWithoutAmounts(safe).split(AMOUNT_HIDDEN).join(W.amountHidden[locale]);
    // Marks that turn the reading direction could make an address read as another.
    return clip(shown.replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g, '').replace(/[\s\p{Cc}]+/gu, ' ').trim(), max);
  };
}

const MOST_CHARS = 200;

export interface ShownIn { locale: BotLocale; amounts: boolean; timezone: string; /** The conversation in ordi, where the whole proposal is. */ link: string; appUrl: string }

/** What names the action, kept until its outcome is shown: afterwards the record may be gone. */
export interface ApprovalHead { tool: string; title: string; label: string; context: string | null; link: string | null; to: string | null }

export const headOf = (tool: string, d: ProposalDetails): ApprovalHead => ({ tool, title: d.title, label: d.label ?? '', context: d.context, link: d.link, to: d.recipient });

function headLines(head: ApprovalHead, shown: ShownIn): Line[] {
  const clean = cleaner(shown.locale, shown.amounts);
  const title = PROPOSAL_TITLES[head.tool as McpToolName]?.[shown.locale] ?? head.title;
  const label = clean(head.label);
  const context = head.context ? clean(head.context) : '';
  return [
    [{ text: title, bold: true }],
    ...(label ? [[{ text: label, ...(head.link ? { href: `${shown.appUrl.replace(/\/+$/, '')}${head.link}` } : {}) }, ...(context ? [{ text: ` · ${context}` }] : [])]] : []),
  ];
}

function days(offset: number, locale: BotLocale): string {
  if (offset === 0) return W.onDueDate[locale];
  return locale === 'en' ? reminderDay(offset) : word('uk', offset < 0 ? 'beforeDue' : 'afterDue', { n: String(Math.abs(offset)) });
}

/** Posts shown with their text; more are named, each with its link; the rest are counted. */
const MOST_POSTS = 5;
const MOST_NAMED = 25;
const MOST_FIELDS = 12;
const MOST_LINES = 10;

function factLines(facts: ProposalFact[], shown: ShownIn): Line[] {
  const { locale, amounts } = shown;
  const clean = cleaner(locale, amounts);
  const named = (key: keyof typeof W, value: string): Line => [{ text: `${W[key][locale]}: ${value}` }];
  const at = (iso: string) => new Intl.DateTimeFormat(locale === 'uk' ? 'uk' : 'en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: shown.timezone, timeZoneName: 'short' }).format(new Date(iso));
  const readAt = (href: string): Line => [{ text: W.readAll[locale], href }];
  const readAll = readAt(shown.link);
  /** Whether `clean` leaves some of it out: then there is a link to the whole. */
  const isCut = (text: string, max = MOST_CHARS) => clean(text, Number.MAX_SAFE_INTEGER).length > max;
  const page = (path: string) => `${shown.appUrl.replace(/\/+$/, '')}${path}`;
  const posts = facts.filter((f) => f.kind === 'post');

  const rule = (now: RuleFact | null, then: RuleFact): Line[] => {
    const change = (key: keyof typeof W, of: (r: RuleFact) => string) => named(key, !now || of(now) === of(then) ? of(then) : `${of(now)} → ${of(then)}`);
    return [
      ...(amounts && then.amount ? [change('amount', (r) => r.amount ?? '?')] : []),
      change('how', (r) => FREQUENCY[r.frequency]?.[locale] ?? r.frequency), change('next', (r) => r.next),
      change('sending', (r) => W[r.autoSend ? 'sentByItself' : 'leftAsDraft'][locale]),
      ...(then.status !== 'active' || (now && now.status !== then.status) ? [change('state', (r) => W[r.status === 'active' ? 'active' : 'paused'][locale])] : []),
    ];
  };

  const linesOf = (f: ProposalFact): Line[] => {
    switch (f.kind) {
      case 'to': return [named('to', clean(f.value))];
      case 'no_address': return [[{ text: W.noAddress[locale] }]];
      case 'channel': return [named('channel', clean(f.value))];
      case 'attached': return [named('attached', clean(f.value))];
      case 'amount': return amounts ? [named('amount', f.value)] : [];
      case 'subject': return [named('subject', clean(f.value)), ...(isCut(f.value) ? [readAll] : [])];
      case 'letter': return [named('letter', ''), [{ text: clean(f.value, 500), italic: true }], ...(isCut(f.value, 500) ? [readAll] : [])];
      case 'reason': return [named('reason', clean(f.value)), ...(isCut(f.value) ? [readAll] : [])];
      case 'replaces': {
        const whole = f.what === 'text' ? 'replacesText' : 'replacesDescription';
        if (!f.value) return [[{ text: W[f.what === 'text' ? 'clearsText' : 'clearsDescription'][locale] }]];
        return [named(whole, ''), [{ text: clean(f.value, 300), italic: true }], readAll];
      }
      case 'renames': return [named('renames', clean(f.value)), ...(isCut(f.value) ? [readAll] : [])];
      // Whole, or proposal-details.ts would not have let it here.
      case 'instruction': return [named('instruction', ''), [{ text: clean(f.value, Number.MAX_SAFE_INTEGER), italic: true }]];
      case 'budget': {
        const each = (value: string, monthly: boolean) => (monthly ? word(locale, 'monthly', { value }) : value);
        return [
          ...(f.amount ? [named('budget', each(amounts && f.amount.value ? f.amount.value : W.amountHidden[locale], f.amount.monthly))] : []),
          ...(f.hours ? [named('budgetHours', each(String(f.hours.value), f.hours.monthly))] : []),
        ];
      }
      case 'sets': {
        // What is cut, left out or has no short name is one press away.
        let whole = f.fields.length <= MOST_FIELDS;
        const said = f.fields.slice(0, MOST_FIELDS).map(({ field, label, value, amount }) => {
          const name = label ? clean(label, 60) : FIELDS[field]?.[locale] ?? field;
          if (!amounts && value !== '' && (amount || isMoneyKey(field))) return `${name}: ${W.amountHidden[locale]}`;
          if (value === null || isCut(value, 80)) whole = false;
          return value === null ? name : `${name}: ${value === '' ? W.cleared[locale] : clean(value, 80)}`;
        });
        return [named('sets', said.join('; ')), ...(whole ? [] : [readAll])];
      }
      case 'lines': return [
        named(f.all ? 'replacesLines' : 'lines', ''),
        ...f.lines.slice(0, MOST_LINES).map((l): Line => [{ text: `${clean(l.description, 120)} × ${l.quantity}${amounts ? `, ${formatMoney(l.price, f.currency)}` : ''}`, italic: true }]),
        ...(f.lines.length > MOST_LINES ? [[{ text: word(locale, 'andMore', { count: String(f.lines.length - MOST_LINES) }) }]] : []),
        ...(f.lines.length > MOST_LINES || f.lines.some((l) => isCut(l.description, 120)) ? [readAll] : []),
      ];
      case 'moves_tasks': return [
        [{ text: f.count ? word(locale, 'movesTasks', { count: String(f.count), to: clean(f.to, 80) }) : W.noTasks[locale] }],
        ...(f.becomesDefault ? [[{ text: word(locale, 'newDefault', { to: clean(f.to, 80) }) }]] : []),
      ];
      case 'hours': return [
        named('hours', [String(f.value), ...(amounts && f.rates.length ? [word(locale, 'hoursAt', { rates: f.rates.map((x) => formatMoney(x.rate, x.currency)).join(', ') })] : [])].join(' ')),
        ...(f.left > 0 ? [named('hoursLeft', String(f.left))] : []),
      ];
      case 'withdraws_approval': return [[{ text: W.withdraws[locale] }]];
      case 'rule': return rule(f.now, f.then);
      case 'days': return [named('when', f.now === null || f.now === f.then ? days(f.then, locale) : `${days(f.now, locale)} → ${days(f.then, locale)}`), ...(f.active ? [] : [named('state', W.off[locale])])];
      case 'media': return [named('media', [clean(f.value), ...(f.instead ? [word(locale, 'instead', { name: clean(f.instead) })] : [])].join(', '))];
      case 'preview': return [[{ text: clean(f.value, 700), italic: true }], ...(isCut(f.value, 700) ? [readAll] : [])];
      case 'post': {
        const place = posts.indexOf(f);
        const title: Line = [{ text: clean(f.title ?? '', 120) || W.untitled[locale], href: page(f.link) }];
        const channel = f.channel ? clean(f.channel, 80) : W.byHand[locale];
        if (place >= MOST_NAMED) return place === MOST_NAMED ? [[{ text: word(locale, 'andMore', { count: String(posts.length - MOST_NAMED) }) }, { text: ' ' }, ...readAll]] : [];
        if (place >= MOST_POSTS) return [...(place === MOST_POSTS ? [[], named('notShown', '')] : []), [{ text: clean(f.title ?? '', 60) || W.untitled[locale], href: page(f.link) }, { text: ` · ${channel}` }]];
        const most = f.alone ? 400 : 150;
        return [
          ...(f.alone ? [] : [[], title.map((x) => ({ ...x, bold: true })), named('channel', channel)]),
          ...(f.text ? [[{ text: `${W.text[locale]}: ` }, { text: clean(f.text, most), italic: true }], ...(isCut(f.text, most) ? [readAt(page(f.link))] : [])] : []),
          named('goesOut', f.at === 'now' ? W.atOnce[locale] : f.at ? at(f.at) : W.noTime[locale]),
          ...(f.media ? [named('files', String(f.media))] : []),
        ];
      }
    }
  };
  return facts.flatMap(linesOf);
}

export type ButtonAction = 'approve' | 'confirm' | 'back' | 'decline';
export type ApprovalNote = 'changed' | 'lapsed' | 'interrupted' | 'late';

/** The question: what will happen, all of it, and the buttons that answer it. `sure`: the second one, for what leaves the company. */
export function question(tool: string, d: ProposalDetails, shown: ShownIn, opts: { sure: boolean; note?: ApprovalNote | null }): { lines: Line[]; buttons: { text: string; action: ButtonAction }[][] } {
  const { locale } = shown;
  const lines: Line[] = [
    ...(opts.note ? [[{ text: W[opts.note][locale] }], []] : []),
    ...headLines(headOf(tool, d), shown), ...factLines(d.facts, shown),
    ...(opts.sure ? [[], [{ text: W.sure[locale], bold: true }]] : []),
  ];
  if (!opts.sure) return { lines, buttons: [[{ text: W.approve[locale], action: 'approve' }, { text: W.decline[locale], action: 'decline' }]] };
  return { lines, buttons: [[{ text: yesText(tool, d, shown), action: 'confirm' }], [{ text: W.back[locale], action: 'back' }]] };
}

/** On a phone a long button is cut at its end, where the address stands: the name gives way first. */
function yesText(tool: string, d: ProposalDetails, shown: ShownIn): string {
  const clean = cleaner(shown.locale, shown.amounts);
  const own = YES[tool]?.[shown.locale];
  const usable = own && (d.recipient || !own.includes('{to}'));
  const say = (most: number) => fill(usable ? own : YES_OTHER[shown.locale], {
    label: clean(d.label || d.title, most), context: clean(d.context ?? '', most), to: clean(d.recipient ?? '', 80),
  });
  const whole = say(60);
  return whole.length > 64 ? say(24) : whole;
}

/** How it ended, or where it goes on, under what it was about. No buttons. */
export function ending(head: ApprovalHead | null, shown: ShownIn, text: string): Line[] {
  if (!head) return [[{ text }]];
  const clean = cleaner(shown.locale, shown.amounts);
  return [...headLines(head, shown), ...(head.to ? [[{ text: `${W[head.to.includes('@') && !head.to.startsWith('@') ? 'to' : 'channel'][shown.locale]}: ${clean(head.to)}` }]] : []), [], [{ text }]];
}
