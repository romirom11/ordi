/** Payment reminders: one letter at a time, about what is still owed, and only for an invoice that still stands. */
import { describe, it, expect, afterAll, beforeAll, beforeEach } from 'vitest';
import { getDb, schema, eq, like } from '@ordi/db';
import { documentDate } from '@ordi/shared';
import { resetDb, seedRolesAndUsers, reqAs, json, setTestSmtp } from './helpers';
import { runOverdueInvoices, runReminders } from '../workers/scheduled';

let owner: ReturnType<typeof reqAs>;
let companyId: string;

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

beforeAll(async () => {
  await resetDb();
  await setTestSmtp(true);
  const users = await seedRolesAndUsers();
  owner = reqAs(users.owner!.cookie);
  companyId = (await json(owner.post('/companies', { name: 'Late Payer', status: 'active', billingEmail: 'ap@late.test' }))).id;
});

afterAll(() => setTestSmtp(false));

beforeEach(async () => {
  const { db } = getDb();
  await db.delete(schema.emailDeliveries);
  await db.delete(schema.reminderRules);
  await db.delete(schema.invoices);
});

const rule = async (offsetDays: number) => (await json(owner.post('/reminder-rules', { offsetDays, active: true }))).id as string;
/** An issued invoice of 100 USD, due and sent on days counted from today. */
async function invoice(due: number, sent: number): Promise<string> {
  const { id } = await json(owner.post('/invoices', { companyId, issueDate: day(sent), dueDate: day(due), currency: 'USD', language: 'en', items: [{ description: 'Work', quantity: 1, unitPrice: 100 }] }));
  expect((await owner.post(`/invoices/${id}/mark-sent`, {})).status).toBe(200);
  await getDb().db.update(schema.invoices).set({ sentAt: new Date(`${day(sent)}T09:00:00Z`) }).where(eq(schema.invoices.id, id));
  return id;
}
const letters = (id: string) => getDb().db.select().from(schema.emailDeliveries).where(like(schema.emailDeliveries.idempotencyKey, `invoice-reminder:${id}:%`));

/** Three days pass for the letters that went out: a new due date is not reminded about sooner. */
const rest = (id: string) => getDb().db.update(schema.emailDeliveries).set({ createdAt: new Date(Date.now() - 3 * 86_400_000) }).where(eq(schema.emailDeliveries.invoiceId, id));

describe('payment reminders', () => {
  it('an old invoice gets one letter, not one per rule, and the next rule writes on its own day', async () => {
    for (const offset of [-3, 1, 7]) await rule(offset);
    const id = await invoice(-10, -30);
    await runReminders();
    await runReminders();
    expect(await letters(id)).toHaveLength(1);
    // A rule added later for a day before the last letter has nothing to add.
    await rule(3);
    await runReminders();
    expect(await letters(id)).toHaveLength(1);
    await rule(10);
    await runReminders();
    expect(await letters(id)).toHaveLength(2);
  });

  it('two workers at once write one letter', async () => {
    await rule(1);
    const id = await invoice(-5, -30);
    await Promise.all([runReminders(), runReminders()]);
    expect(await letters(id)).toHaveLength(1);
  });

  it('asks for what is still owed after a payment and a credit note', async () => {
    await rule(1);
    const id = await invoice(-5, -30);
    await owner.post(`/invoices/${id}/payments`, { amount: 30, currency: 'USD', date: day(-1), method: 'bank' });
    await owner.post(`/invoices/${id}/credit-notes`, { amount: 10, reason: 'Goodwill', date: day(-1) });
    await runReminders();
    const [letter] = await letters(id);
    expect(letter!.body).toContain('$60.00 of it is still outstanding');
    expect(letter!.body).toContain('$100.00 in total');
  });

  it('writes to the client in the language of the invoice: words, amounts and dates', async () => {
    const uk = async (id: string) => {
      await getDb().db.update(schema.invoices).set({ language: 'uk', currency: 'UAH', total: '33120', dueDate: day(-5) }).where(eq(schema.invoices.id, id));
      await runReminders();
      return (await letters(id))[0]!.body.replace(/\u00a0/g, ' ');
    };
    await rule(1);
    const due = documentDate(day(-5), 'uk').replace(/\u00a0/g, ' ');
    expect(await uk(await invoice(-5, -30))).toContain(`на суму 33 120,00 грн мав бути сплачений до ${due} і досі не оплачений.`);
    const partly = await invoice(-5, -30);
    await owner.post(`/invoices/${partly}/payments`, { amount: 20, currency: 'USD', date: day(-1), method: 'bank' });
    // The date ends in a full stop of its own.
    expect(await uk(partly)).toContain(`(усього 33 120,00 грн) мав бути сплачений до ${due} Залишок 33 100,00 грн досі не оплачено.`);
  });

  it('a deleted invoice is neither reminded about nor announced as overdue', async () => {
    await rule(1);
    const id = await invoice(-5, -30);
    expect((await owner.del(`/invoices/${id}`)).status).toBe(200);
    await runReminders();
    await runOverdueInvoices();
    expect(await letters(id)).toHaveLength(0);
    const { db } = getDb();
    const events = await db.select({ type: schema.events.type }).from(schema.events).where(eq(schema.events.aggregateId, id));
    expect(events.map((e) => e.type)).not.toContain('invoice.overdue');
  });

  it('does not write on the day the invoice goes out about a rule already past', async () => {
    await rule(-3);
    await rule(0);
    const id = await invoice(0, -1);
    await getDb().db.update(schema.invoices).set({ sentAt: new Date() }).where(eq(schema.invoices.id, id));
    await runReminders();
    expect(await letters(id)).toHaveLength(0);
  });

  it('a new due date is reminded about anew', async () => {
    await rule(1);
    const id = await invoice(-5, -30);
    await runReminders();
    const { version } = await json(owner.get(`/invoices/${id}`));
    expect((await owner.patch(`/invoices/${id}`, { version, dueDate: day(5) })).status).toBe(200);
    await runReminders();
    expect(await letters(id)).toHaveLength(1);
    await rest(id);
    const later = await json(owner.get(`/invoices/${id}`));
    await owner.patch(`/invoices/${id}`, { version: later.version, dueDate: day(-2) });
    await runReminders();
    expect(await letters(id)).toHaveLength(2);
    await rest(id);
    // Back to the first date: a new deadline all the same.
    await owner.patch(`/invoices/${id}`, { version: (await json(owner.get(`/invoices/${id}`))).version, dueDate: day(-5) });
    await runReminders();
    expect(await letters(id)).toHaveLength(3);
  });

  it('a client without a billing email gets the reminder once there is one', async () => {
    const { db } = getDb();
    await rule(7);
    const id = await invoice(-9, -30);
    await db.update(schema.companies).set({ billingEmail: null }).where(eq(schema.companies.id, companyId));
    await runReminders();
    expect(await letters(id)).toHaveLength(0);
    await db.update(schema.companies).set({ billingEmail: 'ap@late.test' }).where(eq(schema.companies.id, companyId));
    await rule(3);
    await runReminders();
    expect(await letters(id)).toHaveLength(1);
  });

  it('a payment being recorded is in the letter: the worker waits for it', async () => {
    const { db } = getDb();
    await rule(1);
    const id = await invoice(-5, -30);
    let running: Promise<void>;
    await db.transaction(async (tx) => {
      await tx.select().from(schema.invoices).where(eq(schema.invoices.id, id)).for('update');
      running = runReminders();
      await new Promise((r) => setTimeout(r, 200));
      await tx.update(schema.invoices).set({ amountPaid: '75', status: 'partially_paid' }).where(eq(schema.invoices.id, id));
    });
    await running!;
    expect((await letters(id))[0]!.body).toContain('$25.00 of it is still outstanding');
  });
});
