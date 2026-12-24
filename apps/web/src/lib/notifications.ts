/**
 * Notification vocabulary, shared by the bell that lists them and the realtime
 * stream that announces them. Both used to carry their own copy of the labels,
 * so a new type showed up translated in one place and as `task_assigned` in
 * the other.
 */
import { extendDict } from './i18n';

extendDict({
  en: {
    'notif.task.assigned': 'Task assigned to you',
    'notif.task.status_changed': 'Task status changed',
    'notif.task.input_requested': 'A task is waiting on you',
    'notif.comment.mentioned': 'You were mentioned',
    'notif.comment.created': 'New comment on your task',
    'notif.page.mentioned': 'You were mentioned on a page',
    'notif.invoice.paid': 'Invoice paid',
    'notif.invoice.auto_send_failed': 'A recurring invoice was not sent',
    'notif.payment.recorded': 'Payment recorded',
    'notif.quote.accepted': 'Quote accepted',
    'notif.quote.declined': 'Quote declined',
    'notif.change.accepted': 'Change order accepted',
    'notif.change.declined': 'Change order declined',
    'notif.leave.requested': 'Leave request pending',
    'notif.leave.decided': 'Leave request decided',
    'notif.git.pr_merged': 'Pull request merged',
    'notif.sales.work_digest': 'Your sales work is ready',
    'notif.content.returned': 'A publication was returned',
    'notif.content.mentioned': 'You were mentioned in a publication',
    'notif.content.digest': 'Tomorrow\'s publications',
    'notif.content.publish_due': 'Time to publish',
    'notif.content.publish_late': 'Approved after its time, ready to publish',
    'notif.content.publish_late_many': 'Approved after their time, ready to publish',
    'notif.content.publish_failed': 'Not published',
    'notif.agent.run_finished': 'An agent finished your task',
    'notif.agent.needs_input': 'An agent needs your input',
    'notif.agent.credential_expiring': 'A Claude credential expires soon',
    'notif.agent.credential_expired': 'A Claude credential expired',
    'notif.secret.access_overridden': 'Someone changed who can access your secret',
    'notif.secret.expiring': 'A secret stops working in two weeks',
    'notif.secret.expired': 'A secret stops working today',
    'notif.automation.changed.created': '{via} created an automation',
    'notif.automation.changed.changed': '{via} changed your automation',
    'notif.automation.changed.switched_on': '{via} switched on your automation',
    'notif.messenger.linked': 'A messenger account was connected to your assistant',
  },
  uk: {
    'notif.task.assigned': 'Вам призначено задачу',
    'notif.task.status_changed': 'Змінено статус задачі',
    'notif.task.input_requested': 'Задача чекає на вас',
    'notif.comment.mentioned': 'Вас згадали',
    'notif.comment.created': 'Новий коментар у вашій задачі',
    'notif.page.mentioned': 'Вас згадали на сторінці',
    'notif.invoice.paid': 'Рахунок оплачено',
    'notif.invoice.auto_send_failed': 'Регулярний рахунок не надіслано',
    'notif.payment.recorded': 'Зафіксовано оплату',
    'notif.quote.accepted': 'Пропозицію прийнято',
    'notif.quote.declined': 'Пропозицію відхилено',
    'notif.change.accepted': 'Зміну до проєкту прийнято',
    'notif.change.declined': 'Зміну до проєкту відхилено',
    'notif.leave.requested': 'Запит на відпустку',
    'notif.leave.decided': 'Рішення щодо відпустки',
    'notif.git.pr_merged': 'Пулреквест злито',
    'notif.sales.work_digest': 'Черга продажів готова',
    'notif.content.returned': 'Публікацію повернуто з правкою',
    'notif.content.mentioned': 'Вас згадали в публікації',
    'notif.content.digest': 'Публікації на завтра',
    'notif.content.publish_due': 'Час публікувати',
    'notif.content.publish_late': 'Погоджено після запланованого часу, можна публікувати',
    'notif.content.publish_late_many': 'Погоджено після запланованого часу, можна публікувати',
    'notif.content.publish_failed': 'Не опубліковано',
    'notif.agent.run_finished': 'Агент завершив вашу задачу',
    'notif.agent.needs_input': 'Агенту потрібна ваша відповідь',
    'notif.agent.credential_expiring': 'Доступ Claude скоро протермінується',
    'notif.agent.credential_expired': 'Доступ Claude протерміновано',
    'notif.secret.access_overridden': 'Змінено доступ до вашого секрету',
    'notif.secret.expiring': 'Секрет перестане працювати за два тижні',
    'notif.secret.expired': 'Секрет сьогодні перестає працювати',
    'notif.automation.changed.created': 'Створено автоматизацію через {via}',
    'notif.automation.changed.changed': 'Змінено вашу автоматизацію через {via}',
    'notif.automation.changed.switched_on': 'Увімкнено вашу автоматизацію через {via}',
    'notif.messenger.linked': 'До вашого асистента підключено акаунт месенджера',
  },
});

export interface Notif {
  id: string;
  type: string;
  entityRef: string | null;
  payload: Record<string, unknown>;
  readAt: string | null;
  createdAt: string;
}

/** What a row in the bell needs to resolve its label and its link. */
export type NotifRef = Pick<Notif, 'type' | 'entityRef'> & { payload?: Record<string, unknown> | null };

/**
 * Where a notification takes the reader. Mirrors notificationPath() in
 * apps/api/src/workers/consumers.ts, which builds the button in the email:
 * the same notification must not land in two different places.
 */
export function notifLink(n: NotifRef): string | null {
  const p = n.payload ?? {};
  const projectId = p.projectId as string | undefined;
  const taskId = (p.taskId as string | undefined) ?? (p.id as string | undefined);
  const pageId = p.pageId as string | undefined;
  const spaceId = p.spaceId as string | undefined;
  // A mention on a KB page belongs to the page, not to an unrelated task list.
  if (pageId && spaceId) return `/kb/${spaceId}/${pageId}`;
  if (n.type.startsWith('task.') || n.type.startsWith('comment.') || n.type.startsWith('git.')
    || n.type === 'agent.run_finished' || n.type === 'agent.needs_input') {
    return projectId && taskId ? `/projects/${projectId}/tasks/${taskId}` : '/my-tasks';
  }
  // The tomorrow digest opens that day in the plan's list.
  if (n.type === 'content.digest') return p.date ? `/content?mode=list&date=${p.date as string}` : '/content?mode=list';
  // Time to publish: the queue, at that publication.
  if (n.type === 'content.publish_failed') return p.itemId ? `/content?item=${p.itemId as string}` : '/content/publish';
  if (n.type === 'content.publish_due') return p.itemId ? `/content/publish?item=${p.itemId as string}` : '/content/publish';
  if (n.type.startsWith('content.')) return p.itemId ? `/content?item=${p.itemId as string}` : '/content';
  if (n.type.startsWith('secret.')) {
    return projectId && p.secretId ? `/projects/${projectId}?secret=${p.secretId as string}` : null;
  }
  if (n.type.startsWith('invoice.') || n.type === 'payment.recorded') {
    return p.invoiceId ? `/finance/invoices/${p.invoiceId as string}` : '/finance';
  }
  if (n.type.startsWith('quote.')) return p.quoteId ? `/finance/quotes/${p.quoteId as string}` : '/finance';
  if (n.type.startsWith('leave.')) return '/people';
  if (n.type === 'sales.work_digest') return '/crm/work';
  // The server's payload.link is absolute; the route is the part the router takes.
  if (n.type.startsWith('agent.credential_')) return '/settings/agents';
  if (n.type === 'messenger.linked') return '/profile';
  if (n.type === 'automation.changed') return p.automationId ? `/automations?automation=${p.automationId as string}` : '/automations';
  return null;
}

type T = (key: string, fallback?: string) => string;

/** What happened, in words. A change order is a quote to the server; here it has its own name. */
export function notifLabel(n: NotifRef, t: T): string {
  const type = n.payload?.kind === 'change_order' ? n.type.replace(/^quote\./, 'change.')
    // Approved after its time: one is named, several are counted.
    : n.type === 'content.publish_due' && n.payload?.late ? `content.publish_late${n.payload.count ? '_many' : ''}`
      : n.type === 'automation.changed' ? `${n.type}.${String(n.payload?.change)}` : n.type;
  return t(`notif.${type}`, n.type.replace(/[._]/g, ' ')).replace('{via}', () => String(n.payload?.via ?? ''));
}

/** What it is about: the ref, and for a publication also which one, since a ref there is only its brand. */
export function notifAbout(n: NotifRef): string {
  const ref = n.entityRef ?? (n.payload?.ref as string | undefined) ?? (n.payload?.count ? String(n.payload.count) : '');
  const title = n.type.startsWith('content.') ? (n.payload?.title as string | undefined) : undefined;
  return [ref, title].filter(Boolean).join(': ');
}

/** One line describing a notification: its label, and what it is about when it says. */
export function notifText(n: NotifRef, t: T): string {
  const [label, about] = [notifLabel(n, t), notifAbout(n)];
  return about ? `${label}: ${about}` : label;
}
