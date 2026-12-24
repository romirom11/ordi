/**
 * Email rendering: one branded layout, per-message content, uk/en.
 *
 * Mail clients ignore CSS variables, external stylesheets and (mostly) dark
 * mode, so the layout is a table with inline styles on a light background.
 * Every message ships both HTML and a plain-text fallback.
 */
import { getDb, schema, eq } from '@ordi/db';
import { env } from '../env';

export type EmailLocale = 'en' | 'uk';

export function asLocale(value: unknown): EmailLocale {
  return value === 'uk' ? 'uk' : 'en';
}

/* ───────────────────────── Branding ───────────────────────── */

export interface Branding {
  workspaceName: string;
  logo: string | null;
  accent: string;
}

const DEFAULT_ACCENT = '#5e6ad2';

/**
 * The stored logo is a data: URI (Settings downscales and inlines it), and
 * mail clients – Gmail first among them – refuse data: images. Emails link
 * the public logo route instead, which streams those same bytes.
 */
function emailLogoUrl(logo: string | null): string | null {
  if (!logo) return null;
  if (logo.startsWith('data:')) return appLink('/api/v1/branding/logo');
  if (logo.startsWith('/')) return appLink(logo);
  return logo;
}

/** Workspace name/logo/accent, with safe fallbacks when settings are missing. */
export async function loadBranding(): Promise<Branding> {
  try {
    const { db } = getDb();
    const [row] = await db.select().from(schema.workspaceSettings).where(eq(schema.workspaceSettings.id, 'workspace'));
    const invoiceSettings = (row?.invoiceSettings ?? {}) as { accentColor?: string };
    const accent = typeof invoiceSettings.accentColor === 'string' && /^#[0-9a-f]{3,8}$/i.test(invoiceSettings.accentColor)
      ? invoiceSettings.accentColor
      : DEFAULT_ACCENT;
    return { workspaceName: row?.name || 'ordi', logo: emailLogoUrl(row?.logo ?? null), accent };
  } catch {
    return { workspaceName: 'ordi', logo: null, accent: DEFAULT_ACCENT };
  }
}

/* ───────────────────────── Strings ───────────────────────── */

type Dict = Record<string, string>;

const EN: Dict = {
  'footer.sentBy': 'Sent by {workspace} · powered by ordi',
  'footer.prefs': 'Manage email preferences',

  'invite.subject': 'You have been invited to {workspace}',
  'invite.heading': 'Join {workspace}',
  'invite.body': 'You have been invited to collaborate in {workspace} on ordi. Set up your account to get started.',
  'invite.cta': 'Accept invitation',
  'invite.expiry': 'This invitation link is personal – do not forward it.',

  'reset.subject': 'Reset your {workspace} password',
  'reset.heading': 'Reset your password',
  'reset.body': 'We received a request to reset the password for your {workspace} account. Choose a new one with the link below.',
  'reset.bodyAdmin': 'An administrator started a password reset for your {workspace} account. Choose a new password with the link below.',
  'reset.cta': 'Choose a new password',
  'reset.note': 'The link works once and expires in an hour. If you did not expect this, ignore this email – your password stays as it is.',

  'invoice.subject': 'Invoice {number} from {workspace}',
  'invoice.heading': 'Invoice {number}',
  'invoice.body': 'Please find invoice {number} for {amount} attached. It is due on {dueDate}.',
  'invoice.bodyNoDue': 'Please find invoice {number} for {amount} attached.',
  'invoice.cta': 'View invoice online',
  'invoice.attached': 'A PDF copy is attached to this email.',

  'quote.subject': 'Quote {number} from {workspace}',
  'quote.heading': 'Quote {number}',
  'quote.body': 'Here is quote {number} for {amount}. You can review and accept it online.',
  'quote.cta': 'Review quote',
  'quote.attached': 'A PDF copy is attached to this email.',

  'change.subject': '{number}: change to the project{project}',
  'change.heading': 'Change to the project{project}',
  'change.body': 'Here is a change to the project{project}: {title}. Price: {amount}.{end} You can read the details and accept it online.',
  'change.end': ' The project would end {when}.',
  'change.cta': 'Review the change',

  'changeCode.subject': '{code} is your code to accept change {number}',
  'changeCode.body': 'Enter this code to accept the change to the project{project} ({number}) for {amount} from {workspace}. It works for 10 minutes.',

  'quoteCode.subject': '{code} is your code to accept quote {number}',
  'quoteCode.body': 'Enter this code to accept quote {number} for {amount} from {workspace}. It works for 10 minutes.',
  'quoteCode.note': 'If you did not ask for it, ignore this email. Nothing is accepted without the code.',

  'reminder.subject': 'Reminder: invoice {number} is due',
  'reminder.subjectOverdue': 'Overdue: invoice {number}',
  'reminder.heading': 'Payment reminder',
  'reminder.body': 'Invoice {number} for {amount} is due on {dueDate}.',
  'reminder.bodyOverdue': 'Invoice {number} for {amount} was due on {dueDate} and is still outstanding.',
  'reminder.rest': '{amount} of invoice {number} ({total} in total) remains to be paid by {dueDate}.',
  'reminder.restOverdue': 'Invoice {number} ({total} in total) was due on {dueDate}. {amount} of it is still outstanding.',
  'reminder.cta': 'View invoice',
  'reminder.thanks': 'If payment is already on its way, please ignore this message.',
  // The letter a person sends: what is owed, which nobody edits, then the request, by how late the invoice is.
  'reminder.owed': 'Invoice {number} for {amount} is not paid yet. It was due on {dueDate}.',
  'reminder.owedRest': '{amount} of {total} is still to be paid on invoice {number}. It was due on {dueDate}.',
  'reminder.early.subject': 'Reminder: invoice {number} is past due',
  'reminder.early.body': 'Could you take a look when you have a moment?',
  'reminder.late.subject': 'Invoice {number} is still unpaid',
  'reminder.late.body': 'Could you tell us when to expect the payment?',
  'reminder.veryLate.subject': 'Invoice {number} is more than a month past due',
  'reminder.veryLate.body': 'Please pay it in the next few days or tell us when you will.',

  'intakeAccepted.subject': 'Your request was accepted',
  'intakeAccepted.heading': 'Request accepted',
  'intakeAccepted.body': 'We have accepted your request “{title}” and started working on it.',
  'intakeDeclined.subject': 'Update on your request',
  'intakeDeclined.heading': 'Request declined',
  'intakeDeclined.body': 'We reviewed your request “{title}” and will not be taking it forward.',
  'intake.reason': 'Reason: {reason}',
  'intakeReceived.subject': 'We received your request',
  'intakeReceived.heading': 'Request received',
  'intakeReceived.body': 'We received your request “{title}”.',
  'intakeReceived.next': 'The team will review it and get back to you.',

  'notify.cta': 'Open in ordi',
  'notify.someone': 'Someone',
  'notify.client': 'A client',
  'notify.clientNamed': '{name} (via client link)',
  'notify.task.assigned.subject': '{ref} assigned to you',
  'notify.task.assigned.heading': 'A task was assigned to you',
  'notify.task.assigned.body': '{actor} assigned {ref} “{title}” to you.',
  'notify.comment.mentioned.subject': '{actor} mentioned you in {ref}',
  'notify.comment.mentioned.heading': 'You were mentioned',
  'notify.comment.mentioned.body': '{actor} mentioned you in {ref} “{title}”.',
  'notify.comment.created.subject': 'New comment on {ref}',
  'notify.comment.created.heading': 'New comment',
  'notify.comment.created.body': '{actor} commented on {ref} “{title}”.',
  'notify.content.returned.subject': '{actor} returned a publication of {ref} with a correction',
  'notify.content.returned.heading': 'A publication needs a correction',
  'notify.content.returned.body': '{actor} returned {ref} “{title}” to draft with a correction. Read the comment, fix it and submit it again.',
  'notify.task.status_changed.subject': '{ref} moved to {status}',
  'notify.task.status_changed.heading': 'Status changed',
  'notify.task.status_changed.body': '{ref} “{title}” moved to {status}.',
  'notify.invoice.paid.subject': 'Invoice {ref} was paid',
  'notify.invoice.paid.heading': 'Payment received',
  'notify.invoice.paid.body': 'Invoice {ref} has been paid in full.',
  'notify.payment.recorded.subject': 'Payment recorded on invoice {ref}',
  'notify.payment.recorded.heading': 'Payment recorded',
  'notify.payment.recorded.body': '{actor} recorded a payment on invoice {ref}.',
  'notify.quote.accepted.subject': 'Quote {ref} accepted',
  'notify.quote.accepted.heading': 'Quote accepted',
  'notify.quote.accepted.body': 'The client accepted quote {ref}.',
  'notify.change.accepted.subject': 'Change order {ref} accepted',
  'notify.change.accepted.heading': 'Change order accepted',
  'notify.change.accepted.body': 'The client accepted change order {ref}.',
  'notify.change.declined.subject': 'Change order {ref} declined',
  'notify.change.declined.heading': 'Change order declined',
  'notify.change.declined.body': 'The client declined change order {ref}.',
  'notify.quote.declined.subject': 'Quote {ref} declined',
  'notify.quote.declined.heading': 'Quote declined',
  'notify.quote.declined.body': 'The client declined quote {ref}.',
  'notify.leave.requested.subject': 'Leave request awaiting your decision',
  'notify.leave.requested.heading': 'Leave request',
  'notify.leave.requested.body': '{actor} requested leave and is waiting for your decision.',
  'notify.leave.decided.subject': 'Your leave request was {decision}',
  'notify.leave.decided.heading': 'Leave request {decision}',
  'notify.leave.decided.body': 'Your leave request was {decision}.',
  'notify.sales.work_digest.subject': 'Your sales work: {total} items',
  'notify.sales.work_digest.heading': 'Your sales work is ready',
  'notify.sales.work_digest.body': '{overdue} overdue, {dueToday} due today and {noNextAction} without a next action. {nurtureDue} come back from nurture. {upcoming} are booked ahead and {waitingReply} are awaiting a reply.',
  'notify.content.digest.subject': 'Tomorrow\'s publications: {total}, {notApproved} not approved',
  'notify.content.digest.heading': 'Tomorrow\'s publications',
  'notify.content.digest.body': '{total} publications are planned for {date}, and {notApproved} of them are not approved yet. Open the day in the plan to check each one before it goes out.',
  'notify.content.publish_failed.subject': 'Not published: {ref}',
  'notify.content.publish_failed.heading': 'ordi could not publish it',
  'notify.content.publish_failed.body': '{ref} “{title}” did not go out on its own, or ordi cannot tell whether it did. Open it to see what happened and what to do.',
  'notify.content.publish_due.subject': 'Time to publish: {ref}',
  'notify.content.publish_due.heading': 'Time to publish',
  'notify.content.publish_due.body': '{ref} “{title}” is approved and its time has come. Open it to copy the text, publish it and paste the link.',
  'notify.content.publish_late.subject': 'Approved after its time, ready to publish: {ref}',
  'notify.content.publish_late.heading': 'Approved, and already late',
  'notify.content.publish_late.body': '{ref} “{title}” was approved after its planned time and is not published yet. Open it to publish it.',
  'notify.content.publish_late_many.subject': 'Approved after their time, ready to publish: {count}',
  'notify.content.publish_late_many.heading': 'Approved, and already late',
  'notify.content.publish_late_many.body': 'Publications approved after their planned time and not published yet: {count}. Open the queue to publish them.',
  'notify.agent.run_finished.subject': '{actor} finished {ref}: {outcome}',
  'notify.agent.run_finished.heading': 'Agent run {outcome}',
  'notify.agent.run_finished.body': '{actor} finished working on {ref} “{title}” ({outcome}). {summary}',
  'notify.task.input_requested.subject': '{actor} is waiting on you: {ref}',
  'notify.task.input_requested.heading': 'Waiting on you',
  'notify.task.input_requested.body': '{actor} asked you on {ref} “{title}”: {question} Answer with a comment on the task.',
  'notify.agent.needs_input.subject': '{actor} has a question on {ref}',
  'notify.agent.needs_input.heading': 'An agent needs your input',
  'notify.agent.needs_input.body': '{actor} paused on {ref} “{title}” and asked a question in the comments.',
  'notify.agent.credential_expiring.subject': 'Claude credential “{label}” expires soon',
  'notify.agent.credential_expiring.heading': 'A Claude credential expires soon',
  'notify.agent.credential_expiring.body': 'The credential “{label}” expires on {expiresAt}. Generate a new token and rotate it under Settings → Agents.',
  'notify.agent.credential_expired.subject': 'A Claude credential expired',
  'notify.agent.credential_expired.heading': 'A Claude credential expired',
  'notify.agent.credential_expired.body': 'Agents using it stop until it is rotated under Settings → Agents.',
  'notify.automation.changed.created.subject': '{actor} created an automation: {title}',
  'notify.automation.changed.created.heading': 'A new automation is yours',
  'notify.automation.changed.created.body': '{actor} created the automation “{title}”. ordi runs it by itself and sends its reports to you. If you did not ask for it, switch it off or delete it.',
  'notify.automation.changed.changed.subject': '{actor} changed an automation: {title}',
  'notify.automation.changed.changed.heading': 'Your automation was changed',
  'notify.automation.changed.changed.body': '{actor} changed the automation “{title}”. Open it to read what it does now.',
  'notify.automation.changed.switched_on.subject': '{actor} switched on an automation: {title}',
  'notify.automation.changed.switched_on.heading': 'Your automation runs again',
  'notify.automation.changed.switched_on.body': '{actor} switched on the automation “{title}”. ordi runs it by itself again.',
  'notify.generic.subject': 'Notification from {workspace}',
  'notify.generic.heading': 'Something needs your attention',
  'notify.generic.body': 'There is an update on {ref}.',
};

const UK: Dict = {
  'footer.sentBy': 'Надіслано з {workspace} · на платформі ordi',
  'footer.prefs': 'Налаштувати сповіщення',

  'invite.subject': 'Вас запросили до {workspace}',
  'invite.heading': 'Приєднуйтесь до {workspace}',
  'invite.body': 'Вас запросили до спільної роботи в {workspace} на ordi. Створіть обліковий запис, щоб почати.',
  'invite.cta': 'Прийняти запрошення',
  'invite.expiry': 'Це персональне посилання – не пересилайте його іншим.',

  'reset.subject': 'Відновлення пароля в {workspace}',
  'reset.heading': 'Відновлення пароля',
  'reset.body': 'Ми отримали запит на відновлення пароля для вашого облікового запису в {workspace}. Створіть новий пароль за посиланням нижче.',
  'reset.bodyAdmin': 'Адміністратор розпочав відновлення пароля для вашого облікового запису в {workspace}. Створіть новий пароль за посиланням нижче.',
  'reset.cta': 'Створити новий пароль',
  'reset.note': 'Посилання одноразове і діє годину. Якщо ви цього не очікували – просто проігноруйте лист, пароль залишиться попереднім.',

  'invoice.subject': 'Рахунок {number} від {workspace}',
  'invoice.heading': 'Рахунок {number}',
  'invoice.body': 'Надсилаємо рахунок {number} на суму {amount}. Термін оплати – {dueDate}',
  'invoice.bodyNoDue': 'Надсилаємо рахунок {number} на суму {amount}.',
  'invoice.cta': 'Переглянути рахунок онлайн',
  'invoice.attached': 'PDF-копію додано до цього листа.',

  'quote.subject': 'Комерційна пропозиція {number} від {workspace}',
  'quote.heading': 'Пропозиція {number}',
  'quote.body': 'Надсилаємо пропозицію {number} на суму {amount}. Її можна переглянути та прийняти онлайн.',
  'quote.cta': 'Переглянути пропозицію',
  'quote.attached': 'PDF-копію додано до цього листа.',

  'change.subject': '{number}: зміна до проєкту{project}',
  'change.heading': 'Зміна до проєкту{project}',
  'change.body': 'Надсилаємо зміну до проєкту{project}: {title}. Ціна: {amount}.{end} Подробиці можна переглянути й прийняти онлайн.',
  'change.end': ' Проєкт завершиться {when}.',
  'change.cta': 'Переглянути зміну',

  'changeCode.subject': '{code}: код, щоб прийняти зміну {number}',
  'changeCode.body': 'Введіть цей код, щоб прийняти зміну до проєкту{project} ({number}) на суму {amount}. Виконавець: {workspace}. Код діє 10 хвилин.',

  'quoteCode.subject': '{code} – код, щоб прийняти пропозицію {number}',
  'quoteCode.body': 'Введіть цей код, щоб прийняти пропозицію {number} на суму {amount} від {workspace}. Він діє 10 хвилин.',
  'quoteCode.note': 'Якщо ви не просили код, просто проігноруйте цей лист. Без коду нічого не буде прийнято.',

  'reminder.subject': 'Нагадування: рахунок {number} до оплати',
  'reminder.subjectOverdue': 'Прострочено: рахунок {number}',
  'reminder.heading': 'Нагадування про оплату',
  'reminder.body': 'Рахунок {number} на суму {amount} потрібно сплатити до {dueDate}',
  'reminder.bodyOverdue': 'Рахунок {number} на суму {amount} мав бути сплачений до {dueDate} і досі не оплачений.',
  'reminder.rest': 'За рахунком {number} (усього {total}) залишилося сплатити {amount} до {dueDate}',
  'reminder.restOverdue': 'Рахунок {number} (усього {total}) мав бути сплачений до {dueDate} Залишок {amount} досі не оплачено.',
  'reminder.cta': 'Переглянути рахунок',
  'reminder.thanks': 'Якщо оплата вже в дорозі – просто проігноруйте цей лист.',
  'reminder.owed': 'Рахунок {number} на {amount} ще не сплачено. Термін оплати минув {dueDate}',
  'reminder.owedRest': 'За рахунком {number} залишилося сплатити {amount} із {total}. Термін оплати минув {dueDate}',
  'reminder.early.subject': 'Нагадування: термін оплати рахунку {number} минув',
  'reminder.early.body': 'Перегляньте рахунок, будь ласка, коли матимете хвилину.',
  'reminder.late.subject': 'Рахунок {number} ще не сплачено',
  'reminder.late.body': 'Підкажіть, будь ласка, коли очікувати на оплату?',
  'reminder.veryLate.subject': 'Рахунок {number} прострочено більш ніж на місяць',
  'reminder.veryLate.body': 'Будь ласка, сплатіть найближчими днями або повідомте, коли зможете.',

  'intakeAccepted.subject': 'Вашу заявку прийнято',
  'intakeAccepted.heading': 'Заявку прийнято',
  'intakeAccepted.body': 'Ми прийняли вашу заявку «{title}» і вже почали над нею працювати.',
  'intakeDeclined.subject': 'Оновлення щодо вашої заявки',
  'intakeDeclined.heading': 'Заявку відхилено',
  'intakeDeclined.body': 'Ми розглянули вашу заявку «{title}» і не братимемо її в роботу.',
  'intake.reason': 'Причина: {reason}',
  'intakeReceived.subject': 'Ми отримали вашу заявку',
  'intakeReceived.heading': 'Заявку отримано',
  'intakeReceived.body': 'Ми отримали вашу заявку «{title}».',
  'intakeReceived.next': 'Команда розгляне її та зв’яжеться з вами.',

  'notify.cta': 'Відкрити в ordi',
  'notify.someone': 'Хтось',
  'notify.client': 'Клієнт',
  'notify.clientNamed': '{name} (за посиланням)',
  'notify.task.assigned.subject': '{ref} призначено вам',
  'notify.task.assigned.heading': 'Вам призначили задачу',
  'notify.task.assigned.body': '{actor} призначив(ла) вам {ref} «{title}».',
  'notify.comment.mentioned.subject': '{actor} згадав(ла) вас у {ref}',
  'notify.comment.mentioned.heading': 'Вас згадали',
  'notify.comment.mentioned.body': '{actor} згадав(ла) вас у {ref} «{title}».',
  'notify.comment.created.subject': 'Новий коментар у {ref}',
  'notify.comment.created.heading': 'Новий коментар',
  'notify.comment.created.body': '{actor} залишив(ла) коментар у {ref} «{title}».',
  'notify.content.returned.subject': '{actor} повернув(ла) публікацію {ref} на виправлення',
  'notify.content.returned.heading': 'Публікацію треба виправити',
  'notify.content.returned.body': '{actor} повернув(ла) {ref} «{title}» у чернетку з виправленням. Прочитайте коментар, виправте й надішліть на погодження знову.',
  'notify.task.status_changed.subject': '{ref} перейшла в статус {status}',
  'notify.task.status_changed.heading': 'Статус змінено',
  'notify.task.status_changed.body': '{ref} «{title}» перейшла в статус {status}.',
  'notify.invoice.paid.subject': 'Рахунок {ref} оплачено',
  'notify.invoice.paid.heading': 'Оплату отримано',
  'notify.invoice.paid.body': 'Рахунок {ref} повністю оплачено.',
  'notify.payment.recorded.subject': 'Зафіксовано оплату за рахунком {ref}',
  'notify.payment.recorded.heading': 'Зафіксовано оплату',
  'notify.payment.recorded.body': '{actor} зафіксував(ла) оплату за рахунком {ref}.',
  'notify.quote.accepted.subject': 'Пропозицію {ref} прийнято',
  'notify.quote.accepted.heading': 'Пропозицію прийнято',
  'notify.quote.accepted.body': 'Клієнт прийняв пропозицію {ref}.',
  'notify.change.accepted.subject': 'Зміну {ref} прийнято',
  'notify.change.accepted.heading': 'Зміну прийнято',
  'notify.change.accepted.body': 'Клієнт прийняв зміну {ref}.',
  'notify.change.declined.subject': 'Зміну {ref} відхилено',
  'notify.change.declined.heading': 'Зміну відхилено',
  'notify.change.declined.body': 'Клієнт відхилив зміну {ref}.',
  'notify.quote.declined.subject': 'Пропозицію {ref} відхилено',
  'notify.quote.declined.heading': 'Пропозицію відхилено',
  'notify.quote.declined.body': 'Клієнт відхилив пропозицію {ref}.',
  'notify.leave.requested.subject': 'Запит на відпустку очікує рішення',
  'notify.leave.requested.heading': 'Запит на відпустку',
  'notify.leave.requested.body': '{actor} подав(ла) запит на відпустку і чекає на ваше рішення.',
  'notify.leave.decided.subject': 'Ваш запит на відпустку: {decision}',
  'notify.leave.decided.heading': 'Запит на відпустку: {decision}',
  'notify.leave.decided.body': 'Ваш запит на відпустку: {decision}.',
  'notify.sales.work_digest.subject': 'Ваша робота з продажів: {total} записів',
  'notify.sales.work_digest.heading': 'Ранкова черга продажів готова',
  'notify.sales.work_digest.body': 'Протерміновано: {overdue}, на сьогодні: {dueToday}, без наступної дії: {noNextAction}. Повернулись із відкладених: {nurtureDue}. Заплановано наперед: {upcoming}, очікують відповіді: {waitingReply}.',
  'notify.content.digest.subject': 'Публікації на завтра: {total}, не погоджено: {notApproved}',
  'notify.content.digest.heading': 'Публікації на завтра',
  'notify.content.digest.body': 'На {date} заплановано публікацій: {total}, із них ще не погоджено: {notApproved}. Відкрийте день у плані й перевірте кожну, поки вона не вийшла.',
  'notify.content.publish_failed.subject': 'Не опубліковано: {ref}',
  'notify.content.publish_failed.heading': 'ordi не вдалося опублікувати',
  'notify.content.publish_failed.body': '{ref} «{title}» не вийшла автоматично, або ordi не знає напевно. Відкрийте її, щоб побачити, що сталося й що робити.',
  'notify.content.publish_due.subject': 'Час публікувати: {ref}',
  'notify.content.publish_due.heading': 'Час публікувати',
  'notify.content.publish_due.body': '{ref} «{title}» погоджено, і настав час публікації. Відкрийте її, щоб скопіювати текст, опублікувати й вставити посилання.',
  'notify.content.publish_late.subject': 'Погоджено після запланованого часу, можна публікувати: {ref}',
  'notify.content.publish_late.heading': 'Погоджено, але час уже минув',
  'notify.content.publish_late.body': '{ref} «{title}» погоджено після запланованого часу і ще не опубліковано. Відкрийте її, щоб опублікувати.',
  'notify.content.publish_late_many.subject': 'Погоджено після запланованого часу, можна публікувати: {count}',
  'notify.content.publish_late_many.heading': 'Погоджено, але час уже минув',
  'notify.content.publish_late_many.body': 'Публікації, які погодили після запланованого часу і ще не опублікували: {count}. Відкрийте чергу, щоб опублікувати їх.',
  'notify.agent.run_finished.subject': '{actor} завершив {ref}: {outcome}',
  'notify.agent.run_finished.heading': 'Запуск агента: {outcome}',
  'notify.agent.run_finished.body': '{actor} завершив роботу над {ref} «{title}» ({outcome}). {summary}',
  'notify.task.input_requested.subject': '{actor} чекає на вас: {ref}',
  'notify.task.input_requested.heading': 'Чекає на вас',
  'notify.task.input_requested.body': '{actor} питає вас у {ref} «{title}»: {question} Дайте відповідь коментарем у задачі.',
  'notify.agent.needs_input.subject': '{actor} має питання щодо {ref}',
  'notify.agent.needs_input.heading': 'Агенту потрібна ваша відповідь',
  'notify.agent.needs_input.body': '{actor} зупинився на {ref} «{title}» і поставив питання в коментарях.',
  'notify.agent.credential_expiring.subject': 'Креденшіал Claude «{label}» скоро закінчується',
  'notify.agent.credential_expiring.heading': 'Креденшіал Claude скоро закінчується',
  'notify.agent.credential_expiring.body': 'Креденшіал «{label}» діє до {expiresAt}. Згенеруйте новий токен і замініть його в Налаштування → Агенти.',
  'notify.agent.credential_expired.subject': 'Креденшіал Claude закінчився',
  'notify.agent.credential_expired.heading': 'Креденшіал Claude закінчився',
  'notify.agent.credential_expired.body': 'Агенти, що ним користуються, зупиняться, поки його не замінять у Налаштування → Агенти.',
  'notify.automation.changed.created.subject': '{actor}: створено автоматизацію «{title}»',
  'notify.automation.changed.created.heading': 'У вас нова автоматизація',
  'notify.automation.changed.created.body': 'Автоматизацію «{title}» створено через {actor}. ordi запускає її сам і надсилає звіти вам. Якщо ви про це не просили, вимкніть або видаліть її.',
  'notify.automation.changed.changed.subject': '{actor}: змінено автоматизацію «{title}»',
  'notify.automation.changed.changed.heading': 'Вашу автоматизацію змінено',
  'notify.automation.changed.changed.body': 'Автоматизацію «{title}» змінено через {actor}. Відкрийте її, щоб прочитати, що вона робить тепер.',
  'notify.automation.changed.switched_on.subject': '{actor}: увімкнено автоматизацію «{title}»',
  'notify.automation.changed.switched_on.heading': 'Ваша автоматизація знову працює',
  'notify.automation.changed.switched_on.body': 'Автоматизацію «{title}» увімкнено через {actor}. ordi знову запускає її сам.',
  'notify.generic.subject': 'Сповіщення з {workspace}',
  'notify.generic.heading': 'Потрібна ваша увага',
  'notify.generic.body': 'Є оновлення щодо {ref}.',
};

const DICTS: Record<EmailLocale, Dict> = { en: EN, uk: UK };

export function tr(locale: EmailLocale, key: string, vars: Record<string, string | number | undefined> = {}): string {
  const template = DICTS[locale][key] ?? DICTS.en[key] ?? key;
  return template.replace(/\{(\w+)\}/g, (_m, name: string) => String(vars[name] ?? ''));
}

/* ───────────────────────── Layout ───────────────────────── */

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

export interface RenderInput {
  locale: EmailLocale;
  branding: Branding;
  heading: string;
  /** Paragraphs of body copy, plain text (escaped on render). */
  paragraphs: string[];
  cta?: { label: string; url: string };
  /** Small muted line under the body. */
  note?: string;
}

export interface RenderedEmail { html: string; text: string }

export function renderEmail(input: RenderInput): RenderedEmail {
  const { locale, branding, heading, paragraphs, cta, note } = input;
  const accent = branding.accent;

  const logoCell = branding.logo
    ? `<img src="${esc(branding.logo)}" width="28" height="28" alt="" style="display:block;border-radius:6px;border:0;" />`
    : `<span style="display:inline-block;width:28px;height:28px;line-height:28px;text-align:center;border-radius:6px;background:${esc(accent)};color:#ffffff;font-weight:600;font-size:13px;">${esc(branding.workspaceName.slice(0, 1).toUpperCase())}</span>`;

  const body = paragraphs
    .map((p) => `<p style="margin:0 0 12px;font-size:15px;line-height:1.6;color:#3c4149;">${esc(p)}</p>`)
    .join('');

  const ctaHtml = cta
    ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:20px 0 4px;">
         <tr><td style="border-radius:8px;background:${esc(accent)};">
           <a href="${esc(cta.url)}" style="display:inline-block;padding:10px 18px;font-size:14px;font-weight:600;color:#ffffff;text-decoration:none;">${esc(cta.label)}</a>
         </td></tr>
       </table>
       <p style="margin:8px 0 0;font-size:12px;line-height:1.5;color:#8a8f98;word-break:break-all;">${esc(cta.url)}</p>`
    : '';

  const noteHtml = note
    ? `<p style="margin:16px 0 0;font-size:13px;line-height:1.5;color:#8a8f98;">${esc(note)}</p>`
    : '';

  const html = `<!doctype html>
<html lang="${locale}"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width" />
<title>${esc(heading)}</title></head>
<body style="margin:0;padding:0;background:#f4f5f8;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f5f8;padding:28px 12px;">
    <tr><td align="center">
      <table role="presentation" width="560" cellpadding="0" cellspacing="0" style="width:560px;max-width:100%;background:#ffffff;border:1px solid #e6e8ec;border-radius:12px;overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Helvetica,Arial,sans-serif;">
        <tr><td style="height:3px;background:${esc(accent)};line-height:3px;font-size:0;">&nbsp;</td></tr>
        <tr><td style="padding:20px 28px 0;">
          <table role="presentation" cellpadding="0" cellspacing="0"><tr>
            <td style="padding-right:10px;">${logoCell}</td>
            <td style="font-size:14px;font-weight:600;color:#1c1e21;">${esc(branding.workspaceName)}</td>
          </tr></table>
        </td></tr>
        <tr><td style="padding:18px 28px 26px;">
          <h1 style="margin:0 0 12px;font-size:19px;line-height:1.35;font-weight:650;color:#1c1e21;">${esc(heading)}</h1>
          ${body}${ctaHtml}${noteHtml}
        </td></tr>
        <tr><td style="padding:14px 28px 20px;border-top:1px solid #eef0f3;">
          <p style="margin:0;font-size:12px;line-height:1.5;color:#8a8f98;">${esc(tr(locale, 'footer.sentBy', { workspace: branding.workspaceName }))}</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;

  const text = [
    branding.workspaceName,
    '',
    heading,
    '',
    ...paragraphs,
    ...(cta ? ['', `${cta.label}: ${cta.url}`] : []),
    ...(note ? ['', note] : []),
    '',
    '–',
    tr(locale, 'footer.sentBy', { workspace: branding.workspaceName }),
  ].join('\n');

  return { html, text };
}

/** Absolute app URL for a path like `/projects/x/tasks/y`. */
export function appLink(path: string): string {
  const base = (env.appUrl || '').replace(/\/+$/, '');
  return `${base}${path.startsWith('/') ? path : `/${path}`}`;
}
