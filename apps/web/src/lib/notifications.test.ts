/**
 * Where a notification takes the reader. The bell resolved links type by type
 * and missed the ones it had no branch for: a mention on a knowledge page
 * opened the task list, and a merged pull request opened nothing at all.
 *
 * The same table is asserted against notificationPath() in
 * apps/api/src/test/notifications.test.ts, which builds the button in the
 * email – the two must not drift apart.
 */
import { NOTIFICATION_TYPES } from '@ordi/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { translate } from './i18n';
import { notifAbout, notifLabel, notifLink, notifText } from './notifications';

const task = { projectId: 'p1', taskId: 't1' };

describe('notifLink', () => {
  it('opens the task a task notification is about', () => {
    for (const type of ['task.assigned', 'task.status_changed', 'task.input_requested', 'comment.created', 'comment.mentioned', 'git.pr_merged', 'agent.needs_input']) {
      expect(notifLink({ type, entityRef: null, payload: task })).toBe('/projects/p1/tasks/t1');
    }
  });

  it('falls back to my tasks when the payload has no task to open', () => {
    expect(notifLink({ type: 'task.assigned', entityRef: null, payload: {} })).toBe('/my-tasks');
  });

  it('opens the page a mention on a knowledge page is about', () => {
    const payload = { pageId: 'pg1', spaceId: 'sp1' };
    expect(notifLink({ type: 'page.mentioned', entityRef: null, payload })).toBe('/kb/sp1/pg1');
    // A comment on a page carries the same ids and belongs in the same place.
    expect(notifLink({ type: 'comment.mentioned', entityRef: null, payload })).toBe('/kb/sp1/pg1');
  });

  it('opens the invoice a payment is about, and finance when it is unknown', () => {
    expect(notifLink({ type: 'invoice.paid', entityRef: null, payload: { invoiceId: 'i1' } })).toBe('/finance/invoices/i1');
    expect(notifLink({ type: 'payment.recorded', entityRef: null, payload: { invoiceId: 'i1' } })).toBe('/finance/invoices/i1');
    expect(notifLink({ type: 'invoice.paid', entityRef: null, payload: {} })).toBe('/finance');
  });

  it('opens the quote the client answered', () => {
    for (const type of ['quote.accepted', 'quote.declined']) expect(notifLink({ type, entityRef: null, payload: { quoteId: 'q1' } })).toBe('/finance/quotes/q1');
  });

  it('routes the remaining families to their section', () => {
    expect(notifLink({ type: 'quote.accepted', entityRef: null, payload: {} })).toBe('/finance');
    expect(notifLink({ type: 'quote.declined', entityRef: null, payload: {} })).toBe('/finance');
    expect(notifLink({ type: 'leave.requested', entityRef: null, payload: {} })).toBe('/people');
    expect(notifLink({ type: 'leave.decided', entityRef: null, payload: {} })).toBe('/people');
    expect(notifLink({ type: 'sales.work_digest', entityRef: null, payload: {} })).toBe('/crm/work');
    expect(notifLink({ type: 'content.digest', entityRef: null, payload: { date: '2026-12-02' } })).toBe('/content?mode=list&date=2026-12-02');
    expect(notifLink({ type: 'content.publish_due', entityRef: null, payload: { itemId: 'c1' } })).toBe('/content/publish?item=c1');
    // Several approved after their time: the queue, and how many.
    const many = { type: 'content.publish_due', entityRef: null, payload: { late: true, count: 3 } };
    expect(notifLink(many)).toBe('/content/publish');
    expect(notifText(many, (key) => key)).toBe('notif.content.publish_late_many: 3');
    expect(notifText({ type: 'content.publish_due', entityRef: 'Solovei', payload: { late: true, itemId: 'c1' } }, (key) => key)).toBe('notif.content.publish_late: Solovei');
    expect(notifLink({ type: 'content.returned', entityRef: null, payload: { itemId: 'c1' } })).toBe('/content?item=c1');
    expect(notifLink({ type: 'agent.credential_expired', entityRef: null, payload: {} })).toBe('/settings/agents');
  });

  it('has nothing to open for a type it does not know', () => {
    expect(notifLink({ type: 'something.new', entityRef: null, payload: {} })).toBeNull();
  });
});

describe('notifText', () => {
  const t = (key: string, fallback?: string) => (key === 'notif.task.assigned' ? 'Task assigned to you' : fallback ?? key);

  it('reads as the label plus the ref of the thing it is about', () => {
    expect(notifText({ type: 'task.assigned', entityRef: 'DEL-7', payload: {} }, t)).toBe('Task assigned to you: DEL-7');
    expect(notifText({ type: 'task.assigned', entityRef: null, payload: {} }, t)).toBe('Task assigned to you');
  });

  it('falls back to a readable type instead of the dictionary key', () => {
    expect(notifText({ type: 'something.new', entityRef: null, payload: {} }, t)).toBe('something new');
  });
});

describe('what an app or an agent did with an automation', () => {
  const n = (change: string) => ({ type: 'automation.changed', entityRef: 'Morning digest', payload: { automationId: 'a1', change, via: 'Claude Code' } });

  afterEach(() => { vi.unstubAllGlobals(); });

  it.each([
    ['en', ['Claude Code created an automation: Morning digest', 'Claude Code changed your automation: Morning digest', 'Claude Code switched on your automation: Morning digest']],
    ['uk', ['Створено автоматизацію через Claude Code: Morning digest', 'Змінено вашу автоматизацію через Claude Code: Morning digest', 'Увімкнено вашу автоматизацію через Claude Code: Morning digest']],
  ])('says who did what, in %s, and opens it', (locale, said) => {
    vi.stubGlobal('localStorage', { getItem: () => locale });
    expect(['created', 'changed', 'switched_on'].map((c) => notifText(n(c), translate))).toEqual(said);
    expect(notifLink(n('created'))).toBe('/automations?automation=a1');
    // The bell has the name on a line of its own.
    expect(`${notifLabel(n('created'), translate)}: Morning digest`).toBe(said[0]);
  });
});

describe('what the bell says', () => {
  afterEach(() => vi.unstubAllGlobals());
  const speak = (locale: string) => vi.stubGlobal('localStorage', { getItem: () => locale });
  const changeOrder = { type: 'quote.accepted', entityRef: 'CO-1', payload: { kind: 'change_order' } };

  it('has words for every type, in both languages', () => {
    // An automation's label also says what was done to it.
    const said = (type: string) => notifLabel({ type, entityRef: null, payload: { change: 'changed' } }, (key) => translate(key, ''));
    speak('en');
    expect(NOTIFICATION_TYPES.filter((type) => !said(type))).toEqual([]);
    speak('uk');
    expect(NOTIFICATION_TYPES.filter((type) => !/[а-яіїєґ]/i.test(said(type)))).toEqual([]);
  });

  it('calls a change order by its name', () => {
    speak('en');
    expect(notifLabel(changeOrder, translate)).toBe('Change order accepted');
  });

  it('names the publication, not only its brand', () => {
    expect(notifAbout({ type: 'content.returned', entityRef: 'Lumen', payload: { title: 'Opening hours' } })).toBe('Lumen: Opening hours');
    expect(notifAbout({ type: 'task.assigned', entityRef: 'DEL-7', payload: { title: 'Fix it' } })).toBe('DEL-7');
  });
});
