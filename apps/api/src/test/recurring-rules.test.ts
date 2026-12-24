/** The rules behind recurring invoices, as the screen and agents keep them: what the list says, and edits that meet the daily job. */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { getDb, schema, eq } from '@ordi/db';
import { resetDb, seedRolesAndUsers, reqAs, json, setTestSmtp, userWith } from './helpers';
import { runRecurringInvoices } from '../workers/scheduled';

let owner: ReturnType<typeof reqAs>;
let companyId: string;
let otherCompanyId: string;
let vat: string;

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

beforeAll(async () => {
  await resetDb();
  owner = reqAs((await seedRolesAndUsers()).owner!.cookie);
  companyId = (await json(owner.post('/companies', { name: 'Retainer Ltd', status: 'active', billingEmail: 'ap@retainer.test', paymentTermsDays: 30 }))).id;
  otherCompanyId = (await json(owner.post('/companies', { name: 'Other Ltd', status: 'active' }))).id;
  vat = (await json(owner.post('/tax-rates', { name: 'VAT', ratePercent: 20 }))).id;
});
afterAll(async () => { await setTestSmtp(false); });
beforeEach(async () => {
  await getDb().db.delete(schema.recurringInvoices);
  await getDb().db.delete(schema.invoices);
});

const input = (extra: Record<string, unknown> = {}) => ({
  companyId, frequency: 'monthly', nextIssueDate: day(0), currency: 'EUR', language: 'uk',
  itemsTemplate: [{ description: 'Retainer', quantity: 2, unitPrice: 100, taxRateId: vat }, { description: 'Hosting', quantity: 1, unitPrice: 9.99 }], ...extra,
});
async function rule(extra: Record<string, unknown> = {}): Promise<string> {
  const res = await owner.post('/recurring-invoices', input(extra));
  expect(res.status, await res.clone().text()).toBe(201);
  return (await json(res)).id;
}
const list = async (as = owner) => json(as.get('/recurring-invoices'));
async function project(extra: Record<string, unknown>): Promise<string> {
  const type = (await json(owner.get('/project-types'))).data.find((x: any) => x.revenueSource === 'client_billing');
  const res = await owner.post('/projects', { projectTypeId: type.id, companyId, ...extra });
  expect(res.status).toBe(201);
  return (await json(res)).id;
}

describe('the list of recurring invoices', () => {
  it('names the client and project, says what one invoice comes to and where it goes', async () => {
    const projectId = await project({ name: 'Website', key: 'WEB' });
    await rule({ projectId });
    await setTestSmtp(false);
    const res = await list();
    expect(res.mailConfigured).toBe(false);
    expect(res.data).toHaveLength(1);
    expect(res.data[0]).toMatchObject({
      companyName: 'Retainer Ltd', billingEmail: 'ap@retainer.test', paymentTermsDays: 30, projectName: 'Website', projectDeleted: false,
      total: 249.99, currency: 'EUR', status: 'active', lastInvoice: null,
    });
    await setTestSmtp(true);
    expect((await list()).mailConfigured).toBe(true);
  });

  it('links the invoice made last, until it is deleted', async () => {
    const id = await rule();
    await runRecurringInvoices();
    const [inv] = (await json(owner.get(`/invoices?companyId=${companyId}`))).data;
    expect((await json(owner.get(`/recurring-invoices/${id}`))).lastInvoice).toEqual({ id: inv.id, number: inv.number, status: 'draft', issueDate: day(0) });
    expect((await owner.del(`/invoices/${inv.id}`)).status).toBe(200);
    expect((await list()).data[0].lastInvoice).toBeNull();
  });

  it('does not name a private project to someone who cannot open it', async () => {
    const projectId = await project({ name: 'Secret merger', key: 'SEC', visibility: 'private' });
    await rule({ projectId });
    const reader = await userWith(['finance.read']);
    const text = JSON.stringify(await list(reader));
    expect(text).toContain('Retainer Ltd');
    expect(text).not.toContain('Secret merger');
  });

  it('puts running rules first, by date', async () => {
    const later = await rule({ nextIssueDate: day(9) });
    const paused = await rule({ nextIssueDate: day(1) });
    const sooner = await rule({ nextIssueDate: day(3) });
    await owner.patch(`/recurring-invoices/${paused}`, { status: 'paused' });
    expect((await list()).data.map((r: any) => r.id)).toEqual([sooner, later, paused]);
  });
});

describe('edits that meet the daily job', () => {
  it('a form opened before the job ran cannot put the old date back and bill twice', async () => {
    const id = await rule();
    const open = await json(owner.get(`/recurring-invoices/${id}`));
    await runRecurringInvoices();
    expect((await owner.patch(`/recurring-invoices/${id}`, { nextIssueDate: open.nextIssueDate, currency: 'USD', version: open.version })).status).toBe(409);
    await runRecurringInvoices();
    expect((await json(owner.get(`/invoices?companyId=${companyId}`))).data).toHaveLength(1);
    const now = await json(owner.get(`/recurring-invoices/${id}`));
    expect((await owner.patch(`/recurring-invoices/${id}`, { currency: 'USD', version: now.version })).status).toBe(200);
  });

  it('a resume from a list opened before auto-send was turned on is refused, and nothing starts to be emailed', async () => {
    const id = await rule();
    await owner.patch(`/recurring-invoices/${id}`, { status: 'paused' });
    const seen = await json(owner.get(`/recurring-invoices/${id}`));
    await owner.patch(`/recurring-invoices/${id}`, { autoSend: true });
    expect((await owner.patch(`/recurring-invoices/${id}`, { status: 'active', version: seen.version })).status).toBe(409);
    expect(await json(owner.get(`/recurring-invoices/${id}`))).toMatchObject({ status: 'paused', autoSend: true });
  });

  it('a rule paused, changed or deleted while the job runs makes one invoice or none, never half of one', async () => {
    for (const act of [
      (id: string) => owner.patch(`/recurring-invoices/${id}`, { status: 'paused' }),
      (id: string) => owner.patch(`/recurring-invoices/${id}`, { frequency: 'weekly' }),
      (id: string) => owner.del(`/recurring-invoices/${id}`),
    ]) {
      const id = await rule();
      const [res] = await Promise.all([act(id), runRecurringInvoices()]);
      expect(res.status).toBe(200);
      const { db } = getDb();
      const made = await db.select().from(schema.invoices);
      expect(made.length).toBeLessThanOrEqual(1);
      const [left] = await db.select().from(schema.recurringInvoices).where(eq(schema.recurringInvoices.id, id));
      if (left) expect([left.lastInvoiceId, left.nextIssueDate > day(0)]).toEqual(made.length ? [made[0]!.id, true] : [null, false]);
      await db.delete(schema.recurringInvoices);
      await db.delete(schema.invoices);
    }
  });

  it('deleting a rule keeps the invoices it made; deleting it again is a 404', async () => {
    const id = await rule();
    await runRecurringInvoices();
    expect((await owner.del(`/recurring-invoices/${id}`)).status).toBe(200);
    expect((await owner.del(`/recurring-invoices/${id}`)).status).toBe(404);
    expect((await json(owner.get(`/invoices?companyId=${companyId}`))).data).toHaveLength(1);
  });

  it('a rule past its end goes on only with a later end date', async () => {
    const id = await rule({ nextIssueDate: day(-3), endDate: day(-2) });
    await runRecurringInvoices();
    expect((await json(owner.get(`/recurring-invoices/${id}`))).status).toBe('ended');
    expect((await owner.patch(`/recurring-invoices/${id}`, { status: 'active' })).status).toBe(400);
    const res = await owner.patch(`/recurring-invoices/${id}`, { status: 'active', endDate: null });
    expect(await json(res)).toMatchObject({ status: 'active', endDate: null });
  });
});

describe('what a rule may say', () => {
  it('refuses what the job could not make an invoice of', async () => {
    const theirs = await project({ name: 'Theirs', key: 'THR', companyId: otherCompanyId });
    const refused = async (extra: Record<string, unknown>) => (await owner.post('/recurring-invoices', input(extra))).status;
    expect(await refused({ endDate: day(-1) })).toBe(400);
    expect(await refused({ projectId: theirs })).toBe(422);
    expect(await refused({ itemsTemplate: [{ description: 'x', quantity: 1, unitPrice: 1, taxRateId: '01JNOSUCHRATE0000000000000' }] })).toBe(400);
    const id = await rule({ nextIssueDate: day(5) });
    expect((await owner.patch(`/recurring-invoices/${id}`, { endDate: day(4) })).status).toBe(400);
    expect((await owner.patch(`/recurring-invoices/${id}`, { projectId: theirs })).status).toBe(422);
  });

  it('moves to another project of the client, and to none', async () => {
    const projectId = await project({ name: 'App', key: 'APP' });
    const id = await rule({ nextIssueDate: day(5) });
    expect((await json(owner.patch(`/recurring-invoices/${id}`, { projectId }))).projectName).toBe('App');
    expect((await json(owner.patch(`/recurring-invoices/${id}`, { projectId: null }))).projectName).toBeNull();
  });

  it('a tax rate a rule bills with cannot be deleted', async () => {
    const rate = (await json(owner.post('/tax-rates', { name: 'Reduced', ratePercent: 7 }))).id;
    const id = await rule({ itemsTemplate: [{ description: 'x', quantity: 1, unitPrice: 1, taxRateId: rate }] });
    expect((await owner.del(`/tax-rates/${rate}`)).status).toBe(422);
    await owner.del(`/recurring-invoices/${id}`);
    expect((await owner.del(`/tax-rates/${rate}`)).status).toBe(200);
  });
});
