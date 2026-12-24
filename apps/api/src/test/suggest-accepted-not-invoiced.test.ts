/**
 * accepted_not_invoiced (plan 2026-12-24-005, U4): agreed money with no
 * invoice, who hears of it, and what else may already bill it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, schema } from '@ordi/db';
import { invoicePath, quotePath } from '@ordi/shared';
import { ulid } from 'ulid';
import { acceptedNotInvoiced as check } from '../domains/suggestions/checks/accepted-not-invoiced';
import { accept, cardOf, daysAgo, db, found, foundIds, idOf, listening, listOf, pass, project as bare, speak, start } from './suggestions-helpers';

const server = listening();
beforeAll(() => server.start());
afterAll(() => server.stop());

let company: string;
let project: string;
beforeEach(async () => {
  await start(check);
  company = ulid();
  await db().insert(schema.companies).values({ id: company, name: 'Smile', status: 'active', ownerId: idOf('owner') } as any);
  project = await bare({ companyId: company, name: 'Clinic site' });
});

let n = 0;
/** Accepted on Monday, three working days before the Thursday the tests are on. */
async function accepted(over: Partial<typeof schema.quotes.$inferInsert> = {}): Promise<string> {
  const id = ulid();
  const total = over.total ?? '960';
  await db().insert(schema.quotes).values({
    id, companyId: company, projectId: project, number: `CO-2026-${String(++n).padStart(4, '0')}`, kind: 'change_order', status: 'accepted', currency: 'EUR', issueDate: '2026-12-20',
    subtotal: total, total, publicToken: ulid(), acceptedAt: daysAgo(3), createdBy: idOf('admin'), ...over,
  });
  await db().insert(schema.quoteItems).values({ id: ulid(), quoteId: id, description: 'Price page\nOne page.', quantity: '1', unitPrice: total, amount: total, position: '1000' });
  return id;
}
const invoice = (over: Partial<typeof schema.invoices.$inferInsert> = {}) => {
  const id = ulid();
  return db().insert(schema.invoices).values({
    id, companyId: company, projectId: project, number: `INV-${id}`, status: 'draft', currency: 'EUR', issueDate: '2026-12-22', dueDate: '2027-01-05', total: '960', subtotal: '960',
    publicToken: ulid(), source: 'manual', createdBy: idOf('owner'), createdAt: daysAgo(2), ...over,
  } as any).then(() => id);
};

describe('accepted_not_invoiced', () => {
  it('speaks two working days after the yes, to the client\'s owner, and makes the draft', async () => {
    const id = await accepted();
    await accepted({ acceptedAt: daysAgo(1) });
    // Friday to Sunday is no working day at all.
    expect(await foundIds(check, new Date('2026-12-20T10:00:00Z'))).toEqual([]);
    const card = await cardOf('owner');
    expect(card.title).toBe('Accepted, not invoiced: Smile, 960 EUR');
    expect(card.href).toBe(quotePath(id));
    expect(card.reasons[0]!.text).toMatch(/^Change order CO-2026-\d{4} · Price page · accepted 3 days ago$/);
    // The project may be closed to its reader: the card does not name it.
    expect(JSON.stringify(card)).not.toContain('Clinic site');
    expect(card.actions[0]!.preview).toMatchObject({ kind: 'lines', lines: [{ label: 'Price page', value: '960 EUR' }], total: { value: '960 EUR' } });
    expect((await found(check))[0]!.score).toBeGreaterThanOrEqual(90);
    for (const role of ['member', 'guest', 'admin'] as const) expect(await listOf(role)).toEqual([]);

    const after = await accept('owner', card);
    const [made] = await db().select().from(schema.invoices).where(eq(schema.invoices.quoteId, id));
    expect(made).toMatchObject({ status: 'draft', total: '960.00', projectId: project });
    expect(after.outcome).toMatchObject({ state: 'done', href: invoicePath(made!.id) });
    await pass();
    expect(await foundIds(check)).toEqual([]);
  });

  it('is silent when it is invoiced, by hand too, and one invoice covers one of them', async () => {
    const first = await accepted({ acceptedAt: daysAgo(6) });
    const second = await accepted({ acceptedAt: daysAgo(4) });
    await invoice();
    expect(await foundIds(check)).toEqual([second]);
    await invoice({ quoteId: second, source: 'quote' });
    expect(await foundIds(check)).toEqual([]);
    // Asked about the later one alone, the answer is the same.
    expect((await check.find({ db: db() as any, now: new Date('2026-12-24T10:00:00Z'), subjectIds: [first, second] })).length).toBe(0);
  });

  it('speaks again when the invoice is canceled or deleted, also to somebody who made it from the card', async () => {
    const id = await accepted();
    await accept('owner', await cardOf('owner'));
    await pass();
    expect(await listOf('owner')).toEqual([]);
    const made = () => db().select().from(schema.invoices).where(eq(schema.invoices.quoteId, id)).orderBy(schema.invoices.id);
    await db().update(schema.invoices).set({ status: 'canceled' }).where(eq(schema.invoices.id, (await made())[0]!.id));
    await pass();
    await accept('owner', await cardOf('owner'));
    expect((await made()).map((i) => i.status)).toEqual(['canceled', 'draft']);
    await pass();
    expect(await listOf('owner')).toEqual([]);
    await db().update(schema.invoices).set({ deletedAt: new Date() }).where(eq(schema.invoices.id, (await made())[1]!.id));
    await pass();
    expect((await cardOf('owner')).href).toBe(quotePath(id));
  });

  it('an invoice in another currency, of another project or from before says nothing; a smaller one or one with no project is named', async () => {
    await accepted();
    await invoice({ currency: 'USD' });
    await invoice({ createdAt: daysAgo(10) });
    await invoice({ projectId: await bare({ companyId: company }) });
    await invoice({ status: 'canceled' });
    expect((await cardOf('owner')).reasons).toHaveLength(1);
    const deposit = await invoice({ total: '480', projectId: null });
    const card = await cardOf('owner');
    expect(card.reasons[1]).toMatchObject({ text: `Invoice INV-${deposit} was made since. Check that it does not bill this already.`, href: invoicePath(deposit) });
  });

  it('a quote paid by the hour or by a retainer is billed that way; a change order beside them is not', async () => {
    const quote = await accepted({ kind: 'quote' });
    const change = await accepted();
    expect(await foundIds(check)).toEqual([quote, change].sort());
    await db().insert(schema.recurringInvoices).values({ id: ulid(), companyId: company, projectId: project, frequency: 'monthly', startDate: '2026-12-01', nextIssueDate: '2027-01-01', status: 'active', createdBy: idOf('owner'), currency: 'EUR', items: [] } as any);
    expect(await foundIds(check)).toEqual([change]);
  });

  it('a free one, one from last spring and one of a deleted client are not worth a word', async () => {
    await accepted({ total: '0' });
    await accepted({ acceptedAt: daysAgo(200) });
    await accepted({ deletedAt: new Date() });
    expect(await found(check)).toEqual([]);
  });

  it('speaks Ukrainian', async () => {
    await speak('owner', 'uk');
    await accepted({ kind: 'quote', number: 'QUO-7' });
    const card = await cardOf('owner');
    expect(card.title).toMatch(/^Прийнято, рахунку немає: Smile, 960/);
    expect(card.reasons[0]!.text).toMatch(/^Пропозиція QUO-7 · Price page · прийнято 3 дні тому$/);
    expect(card.actions.map((a) => a.label)).toEqual(['Створити чернетку рахунку', 'Відкрити']);
  });
});
