/** Recurring invoices: the job makes the invoice a person would have made, and auto-send really sends it. */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { getDb, schema, eq, and } from '@ordi/db';
import { resetDb, seedRolesAndUsers, reqAs, json, setTestSmtp, userWith } from './helpers';
import { runRecurringInvoices } from '../workers/scheduled';

const sendMail = vi.fn(async (_msg: any) => ({ messageId: '<recurring@ordi.test>' }));
vi.mock('nodemailer', () => ({ default: { createTransport: () => ({ sendMail, verify: async () => true }) } }));

let owner: ReturnType<typeof reqAs>;
let companyId: string;
let vat: string;

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

beforeAll(async () => {
  await resetDb();
  const users = await seedRolesAndUsers();
  owner = reqAs(users.owner!.cookie);
  companyId = (await json(owner.post('/companies', { name: 'Retainer Ltd', status: 'active', billingEmail: 'ap@retainer.test', paymentTermsDays: 30 }))).id;
  vat = (await json(owner.post('/tax-rates', { name: 'VAT', ratePercent: 20 }))).id;
  await setTestSmtp(true);
});
afterAll(async () => { await setTestSmtp(false); });
beforeEach(async () => {
  sendMail.mockClear();
  await getDb().db.delete(schema.recurringInvoices);
  await getDb().db.delete(schema.invoices);
});

async function rule(extra: Record<string, unknown> = {}): Promise<string> {
  const res = await owner.post('/recurring-invoices', {
    companyId, frequency: 'monthly', nextIssueDate: day(0), currency: 'EUR', language: 'uk',
    itemsTemplate: [{ description: 'Retainer', quantity: 2, unitPrice: 100, taxRateId: vat }], ...extra,
  });
  expect(res.status).toBe(201);
  return (await json(res)).id;
}
const made = async () => (await json(owner.get(`/invoices?companyId=${companyId}`))).data as any[];

describe('recurring invoices', () => {
  it('keep the tax of their lines and follow the client’s payment terms', async () => {
    await rule();
    await runRecurringInvoices();
    await runRecurringInvoices();
    const [inv, ...more] = await made();
    expect(more).toEqual([]);
    expect(inv).toMatchObject({ status: 'draft', source: 'recurring', currency: 'EUR', language: 'uk', issueDate: day(0), dueDate: day(30) });
    expect([inv.subtotal, inv.taxTotal, inv.total].map(Number)).toEqual([200, 40, 240]);
    expect((await json(owner.get(`/invoices/${inv.id}`))).items[0].taxRateId).toBe(vat);
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('auto-send emails the invoice with its PDF and books the receivable', async () => {
    await rule({ autoSend: true });
    await runRecurringInvoices();
    expect(sendMail).toHaveBeenCalledOnce();
    expect(sendMail.mock.calls[0]![0]).toMatchObject({ to: 'ap@retainer.test', attachments: [{ contentType: 'application/pdf' }] });
    const [inv] = await made();
    expect(inv.status).toBe('sent');
    expect((await json(owner.get(`/invoices/${inv.id}`))).sends).toMatchObject([{ to: 'ap@retainer.test' }]);
    const { db } = getDb();
    expect((await db.select().from(schema.recurringInvoices))[0]!.sendingInvoiceId).toBeNull();
    const booked = await db.select().from(schema.ledgerTransactions).where(and(eq(schema.ledgerTransactions.sourceType, 'invoice'), eq(schema.ledgerTransactions.sourceId, inv.id)));
    expect(booked).toHaveLength(1);
  });

  it('an email that cannot go out leaves a draft and says why', async () => {
    sendMail.mockRejectedValueOnce(Object.assign(new Error('mailbox unavailable'), { code: 'EENVELOPE' }));
    await rule({ autoSend: true });
    await runRecurringInvoices();
    const [inv] = await made();
    expect(inv.status).toBe('draft');
    const { data } = await json(owner.get('/notifications'));
    const note = (data as any[]).find((x) => x.type === 'invoice.auto_send_failed');
    expect(note).toMatchObject({ entityRef: inv.number, payload: { invoiceId: inv.id } });
    expect(note.payload.reason).toContain('mailbox unavailable');
  });

  it('a send cut off by a restart is reported once, and not repeated', async () => {
    const { db } = getDb();
    const id = await rule({ autoSend: true, nextIssueDate: day(20) });
    const { id: invoiceId } = await json(owner.post('/invoices', { companyId, issueDate: day(0), items: [{ description: 'Retainer', quantity: 1, unitPrice: 5 }] }));
    await db.update(schema.invoices).set({ createdAt: new Date(Date.now() - 2 * 3600_000) }).where(eq(schema.invoices.id, invoiceId));
    await db.update(schema.recurringInvoices).set({ sendingInvoiceId: invoiceId }).where(eq(schema.recurringInvoices.id, id));
    await runRecurringInvoices();
    await runRecurringInvoices();
    expect(sendMail).not.toHaveBeenCalled();
    const { data } = await json(owner.get('/notifications'));
    expect((data as any[]).filter((x) => x.payload.invoiceId === invoiceId)).toHaveLength(1);
  });

  it('two edits at once cannot add up to a rule that sends', async () => {
    const writer = await userWith(['finance.read', 'finance.write']);
    const id = await rule({ nextIssueDate: day(5) });
    await owner.patch(`/recurring-invoices/${id}`, { status: 'paused' });
    const codes = (await Promise.all([writer.patch(`/recurring-invoices/${id}`, { autoSend: true }), writer.patch(`/recurring-invoices/${id}`, { status: 'active' })])).map((r) => r.status).sort();
    expect(codes).toEqual([200, 403]);
  });

  it('two workers at once make one invoice', async () => {
    await rule();
    await Promise.all([runRecurringInvoices(), runRecurringInvoices()]);
    expect(await made()).toHaveLength(1);
  });

  it('the last period is still invoiced when the worker runs after the end date', async () => {
    const id = await rule({ nextIssueDate: day(-3), endDate: day(-2) });
    await runRecurringInvoices();
    await runRecurringInvoices();
    expect(await made()).toHaveLength(1);
    const [r] = await getDb().db.select().from(schema.recurringInvoices).where(eq(schema.recurringInvoices.id, id));
    expect(r!.status).toBe('ended');
  });

  it('a resumed rule goes on from today: the pause is not billed', async () => {
    const id = await rule({ nextIssueDate: day(-100) });
    expect((await owner.patch(`/recurring-invoices/${id}`, { status: 'paused' })).status).toBe(200);
    await runRecurringInvoices();
    expect(await made()).toHaveLength(0);
    expect((await owner.patch(`/recurring-invoices/${id}`, { status: 'active' })).status).toBe(200);
    await runRecurringInvoices();
    const [r] = await getDb().db.select().from(schema.recurringInvoices).where(eq(schema.recurringInvoices.id, id));
    expect(r!.nextIssueDate >= day(0)).toBe(true);
    expect((await made()).length).toBeLessThanOrEqual(1);
  });

  it('auto-send takes the right to send, also to change what it sends; pausing it does not', async () => {
    const writer = await userWith(['finance.read', 'finance.write']);
    const input = { companyId, frequency: 'monthly', nextIssueDate: day(5), itemsTemplate: [{ description: 'Retainer', quantity: 1, unitPrice: 1 }] };
    expect((await writer.post('/recurring-invoices', { ...input, autoSend: true })).status).toBe(403);
    const { id } = await json(writer.post('/recurring-invoices', input));
    expect((await writer.patch(`/recurring-invoices/${id}`, { autoSend: true })).status).toBe(403);
    await owner.patch(`/recurring-invoices/${id}`, { autoSend: true });
    expect((await writer.patch(`/recurring-invoices/${id}`, { nextIssueDate: day(1) })).status).toBe(403);
    expect((await writer.patch(`/recurring-invoices/${id}`, { status: 'paused' })).status).toBe(200);
    expect((await writer.patch(`/recurring-invoices/${id}`, { status: 'active' })).status).toBe(403);
  });

  it('a schedule starts on a real, recent enough day', async () => {
    for (const nextIssueDate of ['', '2026-02-31', '0001-01-01', '2026-02-01T00:00:00Z']) {
      expect((await owner.post('/recurring-invoices', { companyId, frequency: 'weekly', nextIssueDate, itemsTemplate: [{ description: 'x', quantity: 1, unitPrice: 1 }] })).status, nextIssueDate).toBe(400);
    }
  });

  it('a rule’s project is its client’s own, and one the person can open', async () => {
    const types = (await json(owner.get('/project-types'))).data as { id: string; revenueSource: string }[];
    const projectTypeId = types.find((x) => x.revenueSource === 'client_billing')!.id;
    const other = (await json(owner.post('/companies', { name: 'Other Ltd', status: 'active' }))).id;
    const project = async (key: string, extra: Record<string, unknown>) => (await json(owner.post('/projects', { name: key, key, projectTypeId, companyId, ...extra }))).id as string;
    const [own, theirs, secret] = [await project('OWN', {}), await project('THR', { companyId: other }), await project('SEC', { visibility: 'private' })];
    const body = (projectId: string) => ({ companyId, projectId, frequency: 'monthly', nextIssueDate: day(0), currency: 'EUR', itemsTemplate: [{ description: 'Retainer', quantity: 1, unitPrice: 100 }] });
    expect((await owner.post('/recurring-invoices', body(theirs))).status).toBe(422);
    const clerk = await userWith(['finance.read', 'finance.write', 'projects.read']);
    expect((await clerk.post('/recurring-invoices', body(secret))).status).toBe(400);
    expect((await clerk.post('/recurring-invoices', body(own))).status).toBe(201);

    // Moved to another client since: the retainer is still billed, without the project.
    await getDb().db.update(schema.projects).set({ companyId: other }).where(eq(schema.projects.id, own));
    await runRecurringInvoices();
    const invoices = await made();
    expect(invoices).toHaveLength(1);
    expect(invoices[0]).toMatchObject({ projectId: null, source: 'recurring' });
    expect((await getDb().db.select().from(schema.recurringInvoices))[0]!.nextIssueDate > day(0)).toBe(true);
  });

  it('a rule needs at least one line', async () => {
    expect((await owner.post('/recurring-invoices', { companyId, frequency: 'monthly', nextIssueDate: day(0), itemsTemplate: [] })).status).toBe(400);
  });
});
