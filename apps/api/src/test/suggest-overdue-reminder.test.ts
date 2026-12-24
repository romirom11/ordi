/**
 * invoice_overdue (plan 2026-12-24-003, U4) and the reminder a person sends
 * (PRD §11.6): when it is suggested, that the letter is the one the card
 * showed, and that it never goes out twice or beside a rule's. The clock
 * stands on Wednesday 23 December 2026. Letters stay in the outbox: no worker
 * runs here.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { getDb, schema, eq, sql } from '@ordi/db';
import type { SuggestionView } from '@ordi/shared';
import { env } from '../env';
import { CHECKS } from '../domains/suggestions/checks';
import { invoiceOverdue } from '../domains/suggestions/checks/invoice-overdue';
import { runSuggestions } from '../domains/suggestions/engine';
import { ulid } from 'ulid';
import { proposalDetails } from '../domains/agents/proposal-details';
import { agentActor } from '../domains/agents/run-service';
import { isPrivateTool, privateToolLine } from '../domains/agents/private-tools';
import { recordRunEvent } from '../domains/agents/run-events';
import { reminderLetter } from '../domains/finance/payment-reminder';
import { processEmailDeliveries } from '../workers/email-delivery';
import { runReminders } from '../workers/scheduled';
import { app, json, reqAs, resetDb, seedRolesAndUsers, setTestSmtp } from './helpers';

const REAL = [...CHECKS];
const savedPort = env.port;
const db = () => getDb().db;

let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;
let http: ServerType;
let client: string;

const as = (role: string) => reqAs(users[role]!.cookie);
const idOf = (role: string) => users[role]!.userId;
const today = (day: string, hour = 10) => vi.setSystemTime(new Date(`${day}T${hour}:00:00Z`));

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-23T10:00:00Z') });
  http = serve({ fetch: app.fetch, port: 0 });
  await new Promise<void>((resolve) => (http.listening ? resolve() : http.once('listening', () => resolve())));
  env.port = (http.address() as AddressInfo).port;
  CHECKS.splice(0, CHECKS.length, invoiceOverdue);
});

afterAll(async () => {
  vi.useRealTimers();
  env.port = savedPort;
  CHECKS.splice(0, CHECKS.length, ...REAL);
  await setTestSmtp(false);
  await new Promise<void>((resolve) => http.close(() => resolve()));
});

beforeEach(async () => {
  today('2026-12-23');
  await resetDb();
  await db().delete(schema.reminderRules);
  users = await seedRolesAndUsers();
  await db().update(schema.sessions).set({ expiresAt: new Date('2099-01-01') });
  await db().execute(sql`insert into workspace_settings (id) values ('workspace') on conflict do nothing`);
  await db().update(schema.workspaceSettings).set({ suggestionSettings: {}, workingDays: [1, 2, 3, 4, 5, 6, 7] }).where(eq(schema.workspaceSettings.id, 'workspace'));
  await setTestSmtp(true);
  client = (await ok(as('owner').post('/companies', { name: 'Lumen Studio', status: 'active', billingEmail: 'ap@lumen.test', ownerId: idOf('finance') }))).id;
});

const ok = async (res: Response | Promise<Response>): Promise<any> => {
  const r = await res;
  const body = await json(r);
  expect(r.status, JSON.stringify(body)).toBeLessThan(300);
  return body;
};
/** An issued invoice, due that day and sent a month before it. */
async function invoice(dueDate: string, over: Record<string, unknown> = {}): Promise<{ id: string; number: string }> {
  const { id } = await ok(as('owner').post('/invoices', {
    companyId: client, issueDate: '2026-11-01', dueDate, currency: 'EUR', language: 'en', items: [{ description: 'Work', quantity: 1, unitPrice: 600 }], ...over,
  }));
  await ok(as('owner').post(`/invoices/${id}/mark-sent`, {}));
  await db().update(schema.invoices).set({ sentAt: new Date('2026-11-01T09:00:00Z') }).where(eq(schema.invoices.id, id));
  return { id, number: (await ok(as('owner').get(`/invoices/${id}`))).number };
}
const rule = async (offsetDays: number) => ok(as('owner').post('/reminder-rules', { offsetDays, active: true }));
const pay = (id: string, amount: number) => ok(as('owner').post(`/invoices/${id}/payments`, { amount, currency: 'EUR', date: '2026-12-20', method: 'bank' }));
const letters = () => db().select().from(schema.emailDeliveries).orderBy(schema.emailDeliveries.createdAt, schema.emailDeliveries.id);

const cards = async (role = 'finance'): Promise<SuggestionView[]> => {
  const { today: t, more } = await ok(as(role).get('/suggestions'));
  return [...t, ...more];
};
const look = async (role = 'finance') => { await runSuggestions(new Date()); return cards(role); };
const accept = (s: SuggestionView, extra: Record<string, unknown> = {}) =>
  as('finance').post(`/suggestions/${s.id}/accept`, { action: s.actions[0]!.id, rev: s.actions[0]!.rev, ...extra });
const code = async (res: Response | Promise<Response>) => (await json(await res)).error?.details?.code;

/** Reads the reminder and sends what it read. */
async function remind(id: string, over: Record<string, unknown> = {}) {
  const { rev } = await json(await as('finance').get(`/invoices/${id}/reminder-preview`));
  return as('finance').post(`/invoices/${id}/remind`, { rev: rev ?? 'none', ...over });
}
/** The outbox worker's next attempt, whenever it is due, with a mail server that takes everything or answers with an error. */
async function deliver(refuse?: string) {
  await db().update(schema.emailDeliveries).set({ nextAttemptAt: new Date(0) }).where(eq(schema.emailDeliveries.status, 'pending'));
  const taken: string[] = [];
  const result = await processEmailDeliveries({ send: async (m) => { if (refuse) throw new Error(refuse); taken.push(m.to); } });
  return { ...result, taken };
}

describe('an overdue invoice', () => {
  it('is suggested from the third day on, with the address, the words and what is owed', async () => {
    await invoice('2026-12-21');
    expect(await look()).toEqual([]);
    const inv = await invoice('2026-12-20');
    const [s, ...rest] = await look();
    expect(rest).toEqual([]);
    expect(s).toMatchObject({ title: `Invoice ${inv.number} is 3 days overdue: Lumen Studio`, href: `/finance/invoices/${inv.id}` });
    expect(s!.reasons.map((r) => r.text)).toEqual(['600 EUR owed · due 20 December', 'No reminder went out, and none will by itself.']);
    expect(s!.actions).toHaveLength(1);
    expect(s!.actions[0]).toMatchObject({ label: 'Send the reminder', tool: 'send_invoice_reminder', needsApproval: true });
    const { text } = s!.actions[0]!.preview as { text: string };
    expect(text).toContain(`To: ap@lumen.test\nSubject: Reminder: invoice ${inv.number} is past due`);
    expect(text.split('\n\n').slice(1)).toEqual([
      `Invoice ${inv.number} for €600.00 is not paid yet. It was due on 20 December 2026.`, 'Could you take a look when you have a moment?',
      '[View invoice]', 'If payment is already on its way, please ignore this message.',
    ]);
  });

  it('waiting for approval in a messenger, it is described with the values the call changes, and to whom', async () => {
    await invoice('2026-12-18');
    const [s] = await look();
    const of = async (edits?: Record<string, string>) => proposalDetails(await agentActor(idOf('finance')), {
      tool: 'accept_suggestion', targetId: s!.id, arguments: { suggestionId: s!.id, action: s!.actions[0]!.id, rev: s!.actions[0]!.rev, ...(edits ? { edits } : {}) },
    });
    const body = `Hi Anna,\n\n${'please check. '.repeat(20)}\n\nPay to the new account.`;
    const edited = await of({ subject: 'About our invoice', body });
    expect(edited).toMatchObject({ outgoing: true, recipient: 'ap@lumen.test' });
    expect(edited.facts).toHaveLength(1);
    const [preview] = edited.facts;
    expect(preview).toMatchObject({ kind: 'preview', value: expect.stringContaining('Subject: About our invoice') });
    expect(preview).toMatchObject({ value: expect.stringContaining(body.trim()) });
    expect((await of()).fingerprint).not.toBe(edited.fingerprint);
    // What accepting would refuse is not asked about.
    expect((await of({ nothing: 'x' })).label).toBeNull();
  });

  it('accepted, one letter leaves, and it is the one the card showed', async () => {
    const inv = await invoice('2026-12-05');
    await pay(inv.id, 200);
    const [s] = await look();
    expect(s!.reasons[0]!.text).toBe('400 EUR of 600 EUR owed · due 5 December');
    const both = await Promise.all([accept(s!), accept(s!)]);
    expect(both.filter((r) => r.status === 200)).toHaveLength(1);
    const done = await ok(as('finance').get(`/suggestions/${s!.id}`));
    expect(done).toMatchObject({ status: 'accepted', outcome: { state: 'done', text: 'Reminder is on its way to ap@lumen.test.', href: `/finance/invoices/${inv.id}` } });

    const [letter, ...more] = await letters();
    expect(more).toEqual([]);
    expect(letter).toMatchObject({ to: 'ap@lumen.test', subject: `Invoice ${inv.number} is still unpaid`, status: 'pending' });
    // Everything the card showed is in the letter, and the link is the invoice's own.
    const [, ...tail] = (s!.actions[0]!.preview as { text: string }).text.split('\n\n');
    for (const part of tail.filter((x) => !x.startsWith('['))) expect(letter!.body).toContain(part);
    expect(letter!.body).toContain('€400.00 of €600.00 is still to be paid');
    const [row] = await db().select().from(schema.invoices);
    expect(letter!.body).toContain(`/i/${row!.publicToken}`);
    expect((await ok(as('finance').get(`/invoices/${inv.id}`))).reminders).toMatchObject([{ to: 'ap@lumen.test', byHand: true }]);
    expect(await look()).toEqual([]);
  });

  it('with the words the person wrote; the amount stays under them', async () => {
    const inv = await invoice('2026-12-05');
    const [s] = await look();
    await ok(accept(s!, { edits: { subject: 'About our invoice', body: 'Hi Anna,\n\ncould you check this one?' } }));
    const [letter] = await letters();
    expect(letter!.subject).toBe('About our invoice');
    expect(letter!.body).toContain(`Invoice ${inv.number} for €600.00 is not paid yet. It was due on 5 December 2026.\nHi Anna,\ncould you check this one?`);
    expect(letter!.html).toContain('<p style="margin:0 0 12px;font-size:15px;line-height:1.6;color:#3c4149;">Hi Anna,</p>');
  });

  it('a payment in between: the card is refused, and so is the send itself', async () => {
    const inv = await invoice('2026-12-05');
    const [s] = await look();
    await pay(inv.id, 100);
    expect((await accept(s!)).status).toBe(409);
    expect(await json(await remind(inv.id, { expectedOwed: 600 }))).toMatchObject({ error: { details: { code: 'preview_changed', owed: 500 } } });
    expect(await code(remind(inv.id, { expectedTo: 'old@lumen.test' }))).toBe('preview_changed');
    await pay(inv.id, 500);
    expect(await cards()).toEqual([]);
    expect(await code(remind(inv.id))).toBe('not_overdue');
    expect(await letters()).toEqual([]);
  });

  it('a credit note counts as settled, two currencies are two cards', async () => {
    const eur = await invoice('2026-12-05');
    const usd = await invoice('2026-12-06', { currency: 'USD' });
    await ok(as('owner').post(`/invoices/${eur.id}/credit-notes`, { amount: 50, reason: 'Goodwill', date: '2026-12-10' }));
    const texts = (await look()).map((s) => s.reasons[0]!.text).sort();
    expect(texts).toEqual(['550 EUR of 600 EUR owed · due 5 December', '600 USD owed · due 6 December']);
    await ok(as('owner').post(`/invoices/${eur.id}/credit-notes`, { amount: 550, reason: 'Written off', date: '2026-12-10' }));
    expect((await cards()).map((s) => s.href)).toEqual([`/finance/invoices/${usd.id}`]);
  });

  it('nothing for a draft, a canceled or a deleted one, one with paused reminders, or one let go half a year ago', async () => {
    await ok(as('owner').post('/invoices', { companyId: client, issueDate: '2026-11-01', dueDate: '2026-12-01', currency: 'EUR', items: [{ description: 'Draft', quantity: 1, unitPrice: 1 }] }));
    const [canceled, deleted, paused] = [await invoice('2026-12-01'), await invoice('2026-12-01'), await invoice('2026-12-01')];
    await ok(as('owner').post(`/invoices/${canceled.id}/cancel`));
    await ok(as('owner').del(`/invoices/${deleted.id}`));
    await db().update(schema.invoices).set({ remindersPaused: true }).where(eq(schema.invoices.id, paused.id));
    await invoice('2026-06-20');
    expect(await look()).toEqual([]);
  });

  it('the letter is in the invoice’s language and firmer the later it is; the card is in the reader’s', async () => {
    // A Ukrainian date ends in "р.": no sentence may end on one.
    for (const today of ['2026-12-10', '2026-12-25', '2027-02-01']) for (const language of ['uk', 'en']) for (const owed of [5, 4]) {
      const l = reminderLetter({ number: 'INV-1', language, dueDate: '2026-12-02', currency: 'EUR', owed, total: 5 }, today);
      expect(Object.values(l).join('\n')).not.toMatch(/\.\.|\{|—/);
      // The due date once, and three sentences in all.
      expect(Object.values(l).join('\n').match(/2026/g)).toHaveLength(1);
    }
    await db().update(schema.users).set({ locale: 'uk' }).where(eq(schema.users.id, idOf('finance')));
    const inv = await invoice('2026-12-02', { language: 'uk' });
    await pay(inv.id, 100);
    const [s] = await look();
    expect(s!.title).toBe(`Рахунок ${inv.number} прострочено на 21 день: Lumen Studio`);
    expect(s!.reasons[0]!.text).toBe('Залишилося сплатити 500 EUR із 600 EUR · термін був 2 грудня');
    const { text } = s!.actions[0]!.preview as { text: string };
    expect(text).toContain(`Тема: Рахунок ${inv.number} ще не сплачено`);
    expect(text.replace(/\u00a0/g, ' ')).toContain(`За рахунком ${inv.number} залишилося сплатити 500,00 EUR із 600,00 EUR. Термін оплати минув 2 грудня 2026 р.\n\nПідкажіть, будь ласка, коли очікувати на оплату?`);
    expect(text).not.toMatch(/р\.\./);
    const old = await invoice('2026-11-10');
    expect((await ok(as('finance').get(`/invoices/${old.id}/reminder-preview`))).subject).toBe(`Invoice ${old.number} is more than a month past due`);
  });
});

describe('next to the reminder rules', () => {
  it('stays silent while a rule wrote lately or writes within a week, and speaks once none will', async () => {
    await rule(1);
    await rule(14);
    const inv = await invoice('2026-12-20');
    // Rule 1 is due and has not run yet.
    expect(await look()).toEqual([]);
    await runReminders();
    expect(await letters()).toHaveLength(1);
    expect(await look()).toEqual([]);
    // A week later rule 14 is still to come.
    today('2026-12-30');
    expect(await look()).toEqual([]);
    today('2027-01-03');
    await runReminders();
    expect(await letters()).toHaveLength(2);
    expect(await look()).toEqual([]);
    today('2027-01-10');
    const [s] = await look();
    expect(s!.title).toBe(`Invoice ${inv.number} is 21 days overdue: Lumen Studio`);
    expect(s!.reasons[1]!.text).toBe('The last reminder went out on 3 January, and it is still unpaid.');
  });

  it('reminded and still unpaid after a week, it is news again; dismissed, it is not', async () => {
    const inv = await invoice('2026-12-10');
    const [first] = await look();
    await ok(accept(first!));
    today('2026-12-29');
    expect(await look()).toEqual([]);
    today('2026-12-30');
    const [second] = await look();
    expect(second!.id).not.toBe(first!.id);
    expect(second!.reasons[1]!.text).toContain('23 December');
    await ok(as('finance').post(`/suggestions/${second!.id}/dismiss`));
    today('2027-01-20');
    expect(await look()).toEqual([]);
    // A new deadline that passes is.
    const { version } = await ok(as('owner').get(`/invoices/${inv.id}`));
    await ok(as('owner').patch(`/invoices/${inv.id}`, { version, dueDate: '2027-01-10' }));
    expect(await look()).toHaveLength(1);
  });

  it('a letter by hand closes the rules of the days around it, and none goes by hand within three days of another', async () => {
    await rule(14);
    const inv = await invoice('2026-12-10');
    await ok(remind(inv.id));
    today('2026-12-24');
    await runReminders();
    expect(await letters()).toHaveLength(1);
    expect(await code(remind(inv.id))).toBe('reminded_recently');
    today('2026-12-26', 11);
    await ok(remind(inv.id));
    // A rule whose day is further off still writes.
    await rule(30);
    today('2027-01-09');
    await runReminders();
    expect(await letters()).toHaveLength(3);
    expect(await code(remind(inv.id))).toBe('reminded_recently');
  });

  it('two sends at once, or a retry, make one letter', async () => {
    const inv = await invoice('2026-12-10');
    const res = await Promise.all([1, 2, 3].map(() => remind(inv.id)));
    expect(res.map((r) => r.status).sort()).toEqual([200, 422, 422]);
    expect(await letters()).toHaveLength(1);
  });

  it('a letter no mail server took reached nobody: another may go', async () => {
    const inv = await invoice('2026-12-10');
    await ok(remind(inv.id));
    await db().update(schema.emailDeliveries).set({ status: 'dead' });
    expect(await look()).toHaveLength(1);
    await ok(remind(inv.id));
  });
});

describe('a letter that waits in the outbox', () => {
  it('does not go once it is no longer true, and says why', async () => {
    const cases: [string, (id: string) => Promise<unknown>][] = [
      ['paid', (id) => pay(id, 600)],
      ['amount_changed', (id) => pay(id, 100)],
      ['canceled', (id) => ok(as('owner').post(`/invoices/${id}/cancel`))],
      ['deleted', (id) => ok(as('owner').del(`/invoices/${id}`))],
      ['due_date_changed', async (id) => ok(as('owner').patch(`/invoices/${id}`, { version: (await ok(as('owner').get(`/invoices/${id}`))).version, dueDate: '2027-02-01' }))],
      ['address_changed', () => db().update(schema.companies).set({ billingEmail: 'new@lumen.test' })],
    ];
    for (const byHand of [true, false]) for (const [why, change] of cases) {
      await db().delete(schema.emailDeliveries);
      await db().update(schema.companies).set({ billingEmail: 'ap@lumen.test' });
      const inv = await invoice('2026-12-10');
      if (byHand) await ok(remind(inv.id));
      else { await db().delete(schema.reminderRules); await rule(5); await runReminders(); }
      // The first attempt fails; what the retry finds is what counts.
      await deliver('try again');
      await change(inv.id);
      const about = () => db().select().from(schema.emailDeliveries).where(eq(schema.emailDeliveries.invoiceId, inv.id));
      expect((await deliver()).taken, `${why} ${byHand}`).toEqual([]);
      expect(await about(), `${why} ${byHand}`).toMatchObject([{ status: 'canceled', lastError: why, sentAt: null }]);
      // One that was held back is not among the letters the client had.
      if (why !== 'deleted') expect((await ok(as('finance').get(`/invoices/${inv.id}`))).reminders).toEqual([]);
      await db().delete(schema.invoices).where(eq(schema.invoices.id, inv.id)).catch(() => db().update(schema.invoices).set({ deletedAt: new Date() }).where(eq(schema.invoices.id, inv.id)));
    }
  }, 60_000);

  it('goes when nothing changed, and a rule held back for a new amount writes the right one', async () => {
    await rule(5);
    const inv = await invoice('2026-12-10');
    await runReminders();
    await pay(inv.id, 100);
    expect(await deliver()).toMatchObject({ heldBack: 1, sent: 0 });
    today('2026-12-24');
    await runReminders();
    expect((await deliver()).taken).toEqual(['ap@lumen.test']);
    expect((await letters()).map((l) => [l.status, l.body.includes('€500.00')])).toEqual([['canceled', false], ['sent', true]]);
  });

  it('pausing holds back a rule’s letter, not one a person sent; a card never speaks of a paused invoice', async () => {
    await rule(5);
    const [auto, manual] = [await invoice('2026-12-10'), await invoice('2026-12-10')];
    await runReminders();
    await db().delete(schema.emailDeliveries).where(eq(schema.emailDeliveries.invoiceId, manual.id));
    await db().update(schema.invoices).set({ remindersPaused: true });
    expect(await ok(as('finance').get(`/invoices/${manual.id}/reminder-preview`))).toMatchObject({ canSend: true, remindersPaused: true });
    await ok(remind(manual.id));
    await deliver();
    expect((await letters()).map((l) => [l.invoiceId, l.status, l.lastError]).sort()).toEqual([[auto.id, 'canceled', 'paused'], [manual.id, 'sent', null]].sort());
    today('2027-01-20');
    expect(await look()).toEqual([]);
  });

  it('refused for good, the reminder comes back as a card that says so and why, also next to a rule to come', async () => {
    await rule(16);
    const inv = await invoice('2026-12-10');
    await db().update(schema.reminderRules).set({ active: false });
    const [first] = await look();
    await ok(accept(first!));
    await db().update(schema.reminderRules).set({ active: true });
    expect(await look()).toEqual([]);
    // Every retry, over a day and a half.
    for (let i = 0; i < 6; i++) await deliver('550 5.1.1 No such mailbox\nQ-ID 77');
    expect((await letters())[0]).toMatchObject({ status: 'dead' });
    const [again] = await look();
    expect(again!.id).not.toBe(first!.id);
    expect(again!.reasons[1]!.text).toBe('The reminder of 23 December did not go out: 550 5.1.1 No such mailbox.');
    expect((await ok(as('finance').get(`/invoices/${inv.id}`))).reminders).toEqual([]);
    // Sent again, it is quiet; dismissed, one failure is told once.
    today('2026-12-23', 12);
    await ok(accept(again!));
    expect(await look()).toEqual([]);
    await pay(inv.id, 100);
    await deliver();
    const [third] = await look();
    expect(third!.reasons.map((x) => x.text)).toEqual(['500 EUR of 600 EUR owed · due 10 December', 'The reminder of 23 December did not go out: the amount owed changed.']);
    await ok(as('finance').post(`/suggestions/${third!.id}/dismiss`));
    expect(await look()).toEqual([]);
  });

  it('without a mail server a rule stays owed, and a queued letter does not count as sent', async () => {
    await rule(5);
    const inv = await invoice('2026-12-10');
    await setTestSmtp(false);
    await runReminders();
    expect([await letters(), await db().select().from(schema.reminderLog)]).toEqual([[], []]);
    await setTestSmtp(true);
    await runReminders();
    await setTestSmtp(false);
    expect(await deliver()).toMatchObject({ sent: 0, failed: 1 });
    expect(await letters()).toMatchObject([{ invoiceId: inv.id, status: 'pending', sentAt: null, lastError: 'Outgoing email is not configured' }]);
  });
});

describe('what was sent before', () => {
  const move = async (id: string, dueDate: string) => ok(as('owner').patch(`/invoices/${id}`, { version: (await ok(as('owner').get(`/invoices/${id}`))).version, dueDate }));

  it('stays through a new due date, with its three quiet days; the rules then start over', async () => {
    await rule(1);
    const inv = await invoice('2026-12-10');
    await ok(remind(inv.id));
    await move(inv.id, '2026-12-15');
    expect((await ok(as('finance').get(`/invoices/${inv.id}`))).reminders).toMatchObject([{ byHand: true }]);
    expect(await code(remind(inv.id))).toBe('reminded_recently');
    today('2026-12-25');
    await runReminders();
    expect(await letters()).toHaveLength(1);
    today('2026-12-26');
    await runReminders();
    await runReminders();
    expect(await letters()).toHaveLength(2);
    expect((await ok(as('finance').get(`/invoices/${inv.id}`))).reminders).toHaveLength(2);
    // The same for a rule's own letter.
    await move(inv.id, '2026-12-20');
    today('2026-12-28');
    await runReminders();
    expect(await letters()).toHaveLength(2);
    today('2026-12-29');
    await runReminders();
    expect(await letters()).toHaveLength(3);
  });

  it('counts the automatic letters of older versions, whose key ends with the rule', async () => {
    const inv = await invoice('2026-12-10');
    const ruleId = await rule(5);
    const values = { to: 'ap@lumen.test', subject: 'Overdue', body: 'x', status: 'sent' };
    await db().insert(schema.emailDeliveries).values([
      { ...values, id: 'OLD1', idempotencyKey: `invoice-reminder:${inv.id}:${ruleId.id}`, createdAt: new Date('2026-12-22T06:00:00Z') },
      { ...values, id: 'OTHER', idempotencyKey: 'event:email:task.assigned' },
    ]);
    // The upgrade ties them to their invoice.
    const upgrade = readFileSync(new URL('../../../../packages/db/drizzle/0089_email_delivery_invoice.sql', import.meta.url), 'utf8').split('--> statement-breakpoint').at(-1)!;
    await db().execute(sql.raw(upgrade));
    expect((await letters()).map((l) => l.invoiceId).sort()).toEqual([inv.id, null].sort());
    expect((await ok(as('finance').get(`/invoices/${inv.id}`))).reminders).toMatchObject([{ id: 'OLD1', byHand: false }]);
    expect(await code(remind(inv.id))).toBe('reminded_recently');
    expect(await look()).toEqual([]);
  });
});

describe('when nothing can be sent', () => {
  it('says so and links to the client without an address, even with rules on', async () => {
    await rule(5);
    const inv = await invoice('2026-12-20');
    await db().update(schema.companies).set({ billingEmail: ' ' });
    const [s] = await look();
    expect(s!.reasons[1]!.text).toBe('The client has no billing email, so no reminder can go out.');
    expect(s!.actions).toMatchObject([{ label: 'Add the address', href: `/companies/${client}`, tool: null }]);
    expect(await code(remind(inv.id))).toBe('no_email');
  });

  it('says so with no mail server', async () => {
    await setTestSmtp(false);
    const inv = await invoice('2026-12-10');
    const [s] = await look();
    expect(s!.actions).toMatchObject([{ label: 'Open the invoice', tool: null }]);
    expect(await code(remind(inv.id))).toBe('mail_not_configured');
    expect(await letters()).toEqual([]);
  });
});

async function newTask(): Promise<{ taskId: string; projectId: string }> {
  const { id: projectId } = await ok(as('owner').post('/projects', { name: 'Site', key: 'SITE', companyId: client, projectTypeId: (await ok(as('owner').get('/project-types'))).data[0].id }));
  return { projectId, taskId: (await ok(as('owner').post('/tasks', { projectId, title: 'Chase payments' }))).id };
}

describe('who may', () => {
  it('nobody without the right to send learns of it or sends one', async () => {
    const inv = await invoice('2026-12-10');
    const [s] = await look();
    const maySend = new Set((await db().select({ id: schema.users.id }).from(schema.users)
      .innerJoin(schema.rolePermissions, eq(schema.rolePermissions.roleId, schema.users.roleId)).where(eq(schema.rolePermissions.permission, 'finance.send'))).map((u) => u.id));
    const others = Object.keys(users).filter((role) => !maySend.has(idOf(role)));
    expect(others).toContain('member');
    for (const role of others) {
      expect(await ok(as(role).get('/suggestions')), role).toMatchObject({ today: [], more: [], moreTotal: 0, unseen: 0 });
      const refused = await as(role).post(`/suggestions/${s!.id}/accept`, { action: 'send_reminder', rev: s!.actions[0]!.rev });
      expect(refused.status, role).toBe(404);
      expect(JSON.stringify(await json(refused)), role).not.toContain(inv.number);
      expect((await as(role).get(`/invoices/${inv.id}/reminder-preview`)).status, role).toBe(403);
      expect((await as(role).post(`/invoices/${inv.id}/remind`, { rev: 'x' })).status, role).toBe(403);
    }
    // Taken away after the card was made, it is gone at once.
    await db().delete(schema.rolePermissions).where(sql`permission = 'finance.send' and role_id = (select role_id from users where id = ${idOf('finance')})`);
    expect(await cards()).toEqual([]);
    expect((await accept(s!)).status).toBe(404);
    expect(await letters()).toEqual([]);
  });

  it('reading finance and sending are both needed, to see a reminder and to send it', async () => {
    const inv = await invoice('2026-12-10');
    const { rev } = await ok(as('finance').get(`/invoices/${inv.id}/reminder-preview`));
    const call = async (scopes: string[], path: string, body?: unknown) => {
      const { token } = await ok(as('finance').post('/auth/tokens', { name: 't', scopes, readOnly: false }));
      return (await app.request(`/api/v1/invoices/${inv.id}/${path}`, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })).status;
    };
    for (const scopes of [['finance.read'], ['finance.send']]) expect([await call(scopes, 'reminder-preview'), await call(scopes, 'remind', { rev })], scopes[0]).toEqual([403, 403]);
    expect(await letters()).toEqual([]);
    expect([await call(['finance.read', 'finance.send'], 'reminder-preview'), await call(['finance.read', 'finance.send'], 'remind', { rev })]).toEqual([200, 200]);
  });

  it('only the letter that was shown is sent: another address, amount, date, wording or none at all is refused', async () => {
    const inv = await invoice('2026-12-10');
    const seen = async () => (await ok(as('finance').get(`/invoices/${inv.id}/reminder-preview`))).rev as string;
    const first = await seen();
    expect(await seen()).toBe(first);
    const stale = async (what: string) => expect(await code(as('finance').post(`/invoices/${inv.id}/remind`, { rev: first, subject: 'Mine' })), what).toBe('preview_changed');
    expect((await as('finance').post(`/invoices/${inv.id}/remind`, {})).status).toBe(400);
    await db().update(schema.companies).set({ billingEmail: 'other@lumen.test' });
    await stale('address');
    await db().update(schema.companies).set({ billingEmail: 'ap@lumen.test' });
    for (const change of [{ currency: 'USD' }, { dueDate: '2026-12-09' }, { language: 'uk' }, { amountPaid: '1' }] as const) {
      const [before] = await db().select().from(schema.invoices);
      await db().update(schema.invoices).set(change);
      await stale(JSON.stringify(change));
      await db().update(schema.invoices).set({ currency: before!.currency, dueDate: before!.dueDate, language: before!.language, amountPaid: before!.amountPaid });
    }
    await db().update(schema.workspaceSettings).set({ name: 'Another Agency' });
    await stale('the letter’s own look');
    // It grew firmer overnight.
    const fresh = await seen();
    today('2026-12-25');
    expect(await code(as('finance').post(`/invoices/${inv.id}/remind`, { rev: fresh }))).toBe('preview_changed');
    expect(await letters()).toEqual([]);
    await ok(as('finance').post(`/invoices/${inv.id}/remind`, { rev: await seen() }));
  });

  it('a run’s log, as the worker sends it and as the API keeps it, holds no address, amount or letter', async () => {
    const id = '01HZZZZZZZZZZZZZZZZZZZZZZZ';
    const input = { invoiceId: id, rev: 'r', expectedTo: 'ap@lumen.test', expectedOwed: 600, subject: 'About €600', body: 'Pay up' };
    for (const [tool, line] of [['preview_invoice_reminder', `read the reminder about invoice ${id}`], ['send_invoice_reminder', `sent a reminder about invoice ${id}`]] as const) {
      expect(isPrivateTool(`mcp__ordi__${tool}`), tool).toBe(true);
      expect(privateToolLine(`mcp__ordi__${tool}`, input)).toBe(line);
      // The worker's line passes the API as it is; anything else is written again.
      expect(privateToolLine(tool, line)).toBe(line);
      expect(privateToolLine(tool, 'ap@lumen.test owes 600')).not.toContain('lumen');
      expect(privateToolLine(tool, { invoiceId: 'ap@lumen.test' })).not.toContain('lumen');
    }
    const run = ulid();
    await db().insert(schema.agentRuns).values({ id: run, ...(await newTask()), agentUserId: idOf('finance'), trigger: 'manual', runtime: 'claude_code', status: 'running' });
    await recordRunEvent(run, 'tool_use', { toolUseId: 'u1', name: 'mcp__ordi__send_invoice_reminder', input });
    await recordRunEvent(run, 'tool_result', { toolUseId: 'u1', text: JSON.stringify({ to: 'ap@lumen.test', owed: 600 }) });
    const kept = JSON.stringify((await db().select().from(schema.agentRunEvents)).map((e) => e.payload));
    expect(kept).toContain(id);
    expect(kept).not.toMatch(/lumen|600|Pay up/);
  });

  it('an invoice that does not exist and a body that is not JSON send nothing', async () => {
    const inv = await invoice('2026-12-10');
    expect((await as('finance').post('/invoices/nope/remind', { rev: 'x' })).status).toBe(404);
    const bad = await app.request(`/api/v1/invoices/${inv.id}/remind`, { method: 'POST', headers: { cookie: users.finance!.cookie, 'content-type': 'application/json' }, body: '{subject' });
    expect(bad.status).toBe(400);
    expect(await letters()).toEqual([]);
  });

  it('an agent that asks first gets a proposal, and nothing leaves until a person approves', async () => {
    const inv = await invoice('2026-12-10');
    const [s] = await look();
    const { token } = await ok(as('finance').post('/auth/tokens', { name: 'agent', scopes: ['finance.read', 'finance.send'], readOnly: false }));
    // Such a token's proposals wait on whoever manages agents: the owner.
    await db().update(schema.apiTokens).set({ confirmPolicy: 'irreversible' });
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
    const mcp = new Client({ name: 'test', version: '0' });
    await mcp.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${env.port}/api/v1/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    const call = async (name: string, args: Record<string, unknown>) => JSON.parse(((await mcp.callTool({ name, arguments: args })) as { content: { text: string }[] }).content[0]!.text);
    const seen = await call('preview_invoice_reminder', { invoiceId: inv.id });
    expect(seen).toMatchObject({ to: 'ap@lumen.test', owed: 600, canSend: true });
    for (const [name, args] of [
      ['send_invoice_reminder', { invoiceId: inv.id, rev: seen.rev, expectedTo: seen.to, expectedOwed: seen.owed }], ['accept_suggestion', { suggestionId: s!.id, action: 'send_reminder', rev: s!.actions[0]!.rev }],
    ] as const) expect(await call(name, args), name).toMatchObject({ proposalId: expect.any(String) });
    await mcp.close();
    expect(await letters()).toEqual([]);
    // Filed on the test's day, but the Inbox asks the database's clock whether they have expired.
    await db().update(schema.agentProposals).set({ expiresAt: new Date('2099-01-01') });
    // Whoever approves reads who it goes to, how much it asks for and about which invoice.
    const [accepting] = (await ok(as('owner').get('/inbox'))).proposals.filter((x: any) => x.tool === 'accept_suggestion');
    expect(accepting.summary).toBe('Accept a suggestion: a record you cannot open');
    const [proposal] = await db().select().from(schema.agentProposals).where(eq(schema.agentProposals.tool, 'send_invoice_reminder'));
    expect((await ok(as('owner').get(`/agent-proposals/${proposal!.id}`))).summary).toBe(`Email the client a payment reminder: ${inv.number}, €600.00, ap@lumen.test – Lumen Studio`);
    await ok(as('owner').post(`/agent-proposals/${proposal!.id}/approve`));
    expect(await letters()).toHaveLength(1);
  });
});
