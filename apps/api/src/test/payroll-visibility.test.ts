/**
 * Payroll in Finance is for people who may see costs (finance.read_costs).
 * For everyone else with finance.read the entries are not there, in any read,
 * and no total or balance gives an amount away.
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { getDb, schema, eq } from '@ordi/db';
import { ulid } from 'ulid';
import { seedChartOfAccounts } from '../seed-baseline';
import { runRecurringPayments } from '../workers/scheduled';
import { PAYROLL_ROOTS } from '../domains/finance/payroll';
import { budgetRunningOut } from '../domains/suggestions/checks/budget-running-out';
import { runSuggestions } from '../domains/suggestions/engine';
import { dismissSuggestion } from '../domains/suggestions/service';
import { describeCalls } from '../domains/automations/dry-run-view';
import { buildAccessContext } from '../core/access';
import { resetDb, seedRolesAndUsers, reqAs, json, userWith } from './helpers';

vi.mock('../lib/s3', () => import('./s3-mock'));

type Person = ReturnType<typeof reqAs>;
let owner: Person;
let accounts: Record<string, string>;
let reader: Person; // finance.read, finance.write
let costs: Person; // finance.read, finance.read_costs
let settings: Person; // finance.read, finance.write, finance.settings
let auditor: Person; // finance.read, audit.read
let hr: Person; // finance.read, people.read_compensation
let salaries: string;
let hosting: string;

/** Every other amount in these tests is under a thousand, so a sum with this one in it shows too. */
const PAY = 7317.31;
const NAME = 'Olena Sicret';

const DAY = '2026-03-10';

/** All it says, without ids and the budget's `rev`: a random one may hold any figure. */
const wordsOf = (value: unknown): string => JSON.stringify(value, (k, v) => (k === 'rev' ? undefined : v)).replace(/\b[0-9A-HJKMNP-TV-Z]{26}\b/g, '');

beforeAll(async () => {
  await resetDb();
  await seedChartOfAccounts(getDb().db);
  owner = reqAs((await seedRolesAndUsers()).owner!.cookie);
  reader = await userWith(['finance.read', 'finance.write']);
  costs = await userWith(['finance.read', 'finance.read_costs']);
  settings = await userWith(['finance.read', 'finance.write', 'finance.settings']);
  auditor = await userWith(['finance.read', 'audit.read']);
  hr = await userWith(['finance.read', 'people.read_compensation']);
  accounts = Object.fromEntries((await json(owner.get('/ledger/accounts'))).data.map((a: any) => [a.code, a.id]));
});

// Every test has the books to itself.
beforeEach(async () => {
  const { db } = getDb();
  for (const table of [schema.expenses, schema.recurringPayments, schema.expenseCategories, schema.ledgerTransactions, schema.activityLog, schema.suggestions, schema.timeEntries, schema.tasks, schema.projects]) await db.delete(table);
  salaries = await category('Salaries', accounts['5000']);
  hosting = await category('Hosting', accounts['5100']);
});

async function ok(res: Response | Promise<Response>): Promise<any> {
  const r = await res;
  expect(r.status, await r.clone().text()).toBeLessThan(300);
  return r.json();
}
const category = async (name: string, accountId?: string) => (await ok(owner.post('/expense-categories', { name, accountId }))).id as string;
const account = async (body: object) => (await ok(owner.post('/ledger/accounts', body))).id as string;
const expense = async (amount: number, description: string, categoryId: string | null, more: object = {}, who = owner) =>
  (await ok(who.post('/expenses', { amount, currency: 'USD', date: DAY, description, categoryId, ...more }))).id as string;
/** A manual entry: [account, amount]; a debit when positive. */
const manual = async (description: string, lines: [string, number][], who = owner) => (await ok(who.post('/ledger/transactions', {
  date: DAY, description, postings: lines.map(([accountId, n]) => ({ accountId, direction: n > 0 ? 'debit' : 'credit', amount: Math.abs(n), currency: 'USD' })),
}))).id as string;
const subscription = async (name: string, amount: number, cat: string, more: object = {}) =>
  (await ok(owner.post('/recurring-payments', { name, amount, currency: 'USD', interval: 'monthly', nextDate: new Date().toISOString().slice(0, 10), category: cat, ...more }))).id as string;

const balance = async (who: Person, id = accounts['1000']!) => (await ok(who.get(`/ledger/accounts/${id}/balance`))).balance as number;
const journal = async (who: Person, query = '') => (await ok(who.get(`/ledger/transactions?limit=200${query}`))).data as any[];
const names = async (who: Person) => (await journal(who)).map((t) => t.description).sort();
const listed = async (who: Person) => (await ok(who.get('/expenses'))).data.map((e: any) => e.id) as string[];
const months = (who: Person) => ok(who.get('/finance/months?from=2026-03-01&to=2026-03-31'));
const moneyOut = async (who: Person) => (await months(who)).months[0]?.moneyOut ?? 0;

/** Every read a person can make, refused ones too. */
async function everything(who: Person): Promise<{ path: string; text: string }[]> {
  const { db } = getDb();
  const records = [
    ...(await db.select({ id: schema.expenses.id }).from(schema.expenses)).map((r) => `expense/${r.id}`),
    ...(await db.select({ id: schema.recurringPayments.id }).from(schema.recurringPayments)).map((r) => `recurring_payment/${r.id}`),
    ...(await db.select({ id: schema.ledgerTransactions.id }).from(schema.ledgerTransactions)).map((r) => `ledger_transaction/${r.id}`),
  ];
  const paths = [
    '/ledger/transactions?limit=200', '/ledger/transactions?sourceType=reversal', '/ledger/accounts',
    ...(await db.select({ id: schema.accounts.id }).from(schema.accounts)).flatMap(({ id }) => [`/ledger/accounts/${id}/balance`, `/ledger/transactions?accountId=${id}`]),
    '/expenses', `/expenses?categoryId=${salaries}`, '/expenses?categoryId=none', '/expense-categories', '/recurring-payments', '/recurring-payments?active=true', '/recurring-payments/summary',
    '/finance/months?from=2026-03-01&to=2026-03-31', '/finance/months', '/finance/dashboard', '/dashboard', '/search?q=Sicret',
    '/audit', '/audit?entityType=expense', ...records.map((r) => `/audit/entity/${r}`),
  ];
  return Promise.all(paths.map(async (path) => {
    const res = await who.get(path);
    expect([200, 403], path).toContain(res.status);
    return { path, text: await res.text() };
  }));
}
/** The reads that hold the name, the amount or a sum with it. */
const traces = async (who: Person) => (await everything(who)).filter(({ text }) => /\d{4,}\.\d|Sicret/.test(text)).map(({ path }) => path);
const expectNoTrace = async (who: Person) => expect(await traces(who)).toEqual([]);
const restricted = () => [reader, settings, auditor, hr];

describe('an expense in a payroll category', () => {
  it('leaves no trace in any read without finance.read_costs, whatever else the person may see', async () => {
    const id = await expense(PAY, NAME, salaries);
    await ok(owner.patch(`/expenses/${id}`, { description: `${NAME}, March` }));
    await expense(20, 'Servers', hosting);
    await manual(`Bonus ${NAME}`, [[accounts['5000']!, PAY], [accounts['1000']!, -PAY]]);
    await subscription(NAME, PAY, ' salaries ');
    for (const who of restricted()) await expectNoTrace(who);

    // The same reads do show it to those who may see it.
    const shown = await traces(owner);
    for (const path of ['/ledger/transactions?limit=200', `/ledger/accounts/${accounts['5000']}/balance`, '/expenses', '/recurring-payments', '/recurring-payments/summary', '/dashboard', '/audit', `/audit/entity/expense/${id}`]) expect(shown).toContain(path);
    for (const who of [owner, costs]) {
      expect(await listed(who)).toContain(id);
      expect((await ok(who.get('/expenses'))).payrollHidden).toBe(false);
      expect((await ok(who.get('/recurring-payments'))).data).toHaveLength(1);
      expect(await balance(who)).toBe(-(PAY * 2 + 20));
      expect(await months(who)).toMatchObject({ payrollHidden: false, months: [{ moneyOut: PAY * 2 + 20 }] });
    }
    for (const who of restricted()) {
      expect(await names(who)).toEqual(['Servers']);
      // The bank differs by exactly the payroll, and says that it does.
      expect(await ok(who.get(`/ledger/accounts/${accounts['1000']}/balance`))).toMatchObject({ balance: -20, payrollHidden: true });
      expect(await months(who)).toMatchObject({ payrollHidden: true, months: [{ moneyOut: 20 }] });
      expect((await ok(who.get('/audit/entity/expense/' + id)))).toEqual({ data: [] });
    }
  });

  it('is not there to correct or delete either', async () => {
    const id = await expense(PAY, NAME, salaries);
    for (const who of [reader, settings]) {
      expect((await who.patch(`/expenses/${id}`, { description: 'x' })).status).toBe(404);
      expect((await who.del(`/expenses/${id}`)).status).toBe(404);
    }
    expect((await ok(owner.get('/expenses'))).data[0]).toMatchObject({ id, description: NAME });
  });

  it('can still be recorded by a person who does not see it afterwards', async () => {
    const id = await expense(PAY, NAME, salaries, {}, reader);
    await manual(NAME, [[accounts['5000']!, PAY], [accounts['1000']!, -PAY]], reader);
    // Their own actions included.
    await expectNoTrace(reader);
    expect(await listed(owner)).toEqual([id]);
    expect((await ok(reader.get('/expense-categories'))).data.map((c: any) => [c.name, c.payroll])).toEqual([['Hosting', false], ['Salaries', true]]);
  });

  it('stays hidden with every entry it had when it comes in, when it is deleted and when the category is booked elsewhere', async () => {
    const id = await expense(PAY, NAME, hosting);
    expect(await listed(reader)).toEqual([id]);
    // Moved in by the person themselves: the answer is not empty, and does not repeat what is hidden now.
    expect(await ok(reader.patch(`/expenses/${id}`, { categoryId: salaries }))).toEqual({ id, payrollHidden: true });
    await expectNoTrace(reader);
    expect(await balance(reader)).toBe(0);

    await ok(owner.del(`/expenses/${id}`));
    for (const who of restricted()) await expectNoTrace(who);
    expect(await balance(owner)).toBe(0);

    await expense(PAY, NAME, salaries);
    await ok(owner.patch(`/expense-categories/${salaries}`, { accountId: accounts['5900'] }));
    for (const who of restricted()) await expectNoTrace(who);
  });

  it('shows again once moved out, without the entry it had as payroll and that entry’s activity', async () => {
    const id = await expense(PAY, NAME, salaries);
    await ok(owner.patch(`/expenses/${id}`, { categoryId: hosting, amount: 55, description: 'Servers' }));
    await expectNoTrace(reader);
    await expectNoTrace(auditor);
    expect(await listed(reader)).toEqual([id]);
    expect((await journal(reader)).map((t) => [t.description, t.status])).toEqual([['Servers', 'posted']]);
    expect([await balance(reader), await moneyOut(reader)]).toEqual([-55, 55]);
    expect((await ok(reader.get('/expenses'))).payrollHidden).toBe(false);
    // The journal still holds the old entry and its reversal.
    expect((await ok(reader.get('/ledger/transactions'))).payrollHidden).toBe(true);
    await ok(reader.patch(`/expenses/${id}`, { amount: 60 }));
    await ok(reader.del(`/expenses/${id}`));
  });
});

describe('what is payroll', () => {
  it('is the Payroll account under any name or code, and every account under it', async () => {
    const { db } = getDb();
    const team = await account({ name: 'Team', type: 'expense', parentId: accounts['5000'] });
    const design = await account({ name: 'Design', type: 'expense', parentId: team });
    await ok(owner.patch(`/ledger/accounts/${accounts['5000']}`, { code: '6000', name: 'People' }));
    try {
      await expense(PAY, NAME, salaries);
      await expense(PAY, NAME, await category('Designers', design));
      await manual(NAME, [[team, PAY], [accounts['1000']!, -PAY]]);
      await expectNoTrace(reader);
      expect(await balance(costs)).toBeCloseTo(-3 * PAY, 2);
    } finally {
      await db.update(schema.accounts).set({ code: '5000', name: 'Payroll' }).where(eq(schema.accounts.id, accounts['5000']!));
    }
    // An account of the workspace's own under the code counts too.
    const own = await account({ name: 'Wages', type: 'expense', code: '5000' });
    await manual(NAME, [[own, PAY], [accounts['1000']!, -PAY]]);
    await expectNoTrace(reader);
    await db.update(schema.accounts).set({ code: null }).where(eq(schema.accounts.id, own));
  });

  it('is an entry as a whole, what else it holds included', async () => {
    await manual(`${NAME} and a fee`, [[accounts['5000']!, PAY], [accounts['5900']!, 3], [accounts['1000']!, -(PAY + 3)]]);
    await manual('Fee', [[accounts['5900']!, 4], [accounts['1000']!, -4]]);
    await expectNoTrace(reader);
    expect([await balance(reader), await balance(reader, accounts['5900']), await moneyOut(reader)]).toEqual([-4, 4, 4]);
    expect(await moneyOut(owner)).toBe(PAY + 7);
  });

  it('is pay owed on a liability and paid from it, one step and no further', async () => {
    const payable = await account({ name: 'Salaries payable', type: 'liability', code: '2100' });
    const loan = await account({ name: 'Loan', type: 'liability', code: '2200' });
    await manual(`Accrued ${NAME}`, [[accounts['5000']!, PAY], [payable, -PAY]]);
    const paid = await manual(`Paid ${NAME}`, [[payable, PAY], [accounts['1000']!, -PAY]]);
    // Paid from a loan: this entry is payroll, the loan's own entries are not.
    await manual(`Lent ${NAME}`, [[payable, PAY], [loan, -PAY]]);
    await manual('Loan repaid', [[loan, 100], [accounts['1000']!, -100]]);
    // An expense filed on the liability is the same payment.
    await expense(PAY, NAME, await category('Payouts', payable));
    for (const who of restricted()) await expectNoTrace(who);
    expect(await names(reader)).toEqual(['Loan repaid']);
    expect([await balance(reader), await balance(reader, payable), await balance(reader, loan)]).toEqual([-100, 0, -100]);
    expect(await balance(costs)).toBeCloseTo(-(100 + 2 * PAY), 2);

    await ok(owner.post(`/ledger/transactions/${paid}/void`));
    await expectNoTrace(reader);
  });

  it('is not Contractors, an advance on an asset account, or an expense nothing files as payroll', async () => {
    expect(PAYROLL_ROOTS.map((r) => r.code)).toEqual(['5000']);
    const advances = await account({ name: 'Advances', type: 'asset', code: '1300' });
    const seen = [await expense(11, 'Contractor', await category('Contractors', accounts['5200'])), await expense(12, 'Salary, no category', null)];
    await manual('Advance', [[advances, 13], [accounts['1000']!, -13]]);
    expect((await listed(reader)).sort()).toEqual(seen.sort());
    expect(await balance(reader)).toBe(-36);
    expect((await ok(reader.get('/ledger/transactions'))).payrollHidden).toBe(false);
  });
});

describe('the journal', () => {
  it('fills a page with what can be seen, hidden entries in between or not', async () => {
    for (let i = 1; i <= 5; i++) {
      await expense(PAY, NAME, salaries);
      await expense(i, `Servers ${i}`, hosting);
    }
    const page = await ok(reader.get('/ledger/transactions?limit=3'));
    expect(page.data.map((t: any) => t.description)).toEqual(['Servers 5', 'Servers 4', 'Servers 3']);
    expect(page.nextCursor).toBeTruthy();
    expect((await ok(reader.get('/ledger/transactions?limit=5'))).nextCursor).toBeNull();
  });

  it('voids no payroll entry for someone who does not see it', async () => {
    const id = await manual(NAME, [[accounts['5000']!, PAY], [accounts['1000']!, -PAY]]);
    expect((await settings.post(`/ledger/transactions/${id}/void`)).status).toBe(404);
    const other = await manual('Fee', [[accounts['5900']!, 4], [accounts['1000']!, -4]]);
    await ok(settings.post(`/ledger/transactions/${other}/void`));
    await ok(owner.post(`/ledger/transactions/${id}/void`));
    await expectNoTrace(settings);
    expect(await names(settings)).toEqual(['Fee', 'Reversal – Fee voided']);
  });
});

it('says that payroll is left out whatever the filters, so they cannot be used to find it', async () => {
  const flags = async () => Promise.all([
    '/ledger/transactions', '/ledger/transactions?from=2030-01-01', '/ledger/transactions?sourceType=income', `/ledger/transactions?accountId=${accounts['1100']}`, `/ledger/transactions?projectId=${ulid()}`,
    `/ledger/accounts/${accounts['1000']}/balance`, `/ledger/accounts/${accounts['1100']}/balance?from=2030-01-01`,
    '/expenses', '/expenses?from=2030-01-01', `/expenses?categoryId=${hosting}`, `/expenses?projectId=${ulid()}`,
    '/recurring-payments', '/recurring-payments?active=false', '/recurring-payments/summary',
  ].map(async (path) => (await ok(reader.get(path))).payrollHidden));
  expect(new Set(await flags())).toEqual(new Set([false]));
  await expense(PAY, NAME, salaries);
  await subscription(NAME, PAY, 'Salaries');
  expect(new Set(await flags())).toEqual(new Set([true]));
});

describe('a subscription in a payroll category', () => {
  it('is left out of the list, the monthly total and what is coming, and so are the expenses it makes', async () => {
    await subscription('Figma', 30, 'Hosting');
    const id = await subscription(NAME, PAY, 'SALARIES', { autoCreateExpense: true });
    await runRecurringPayments();
    for (const who of restricted()) {
      await expectNoTrace(who);
      expect((await ok(who.get('/recurring-payments'))).data.map((s: any) => s.name)).toEqual(['Figma']);
      expect((await ok(who.get('/recurring-payments/summary'))).monthlyTotal).toEqual({ USD: 30 });
    }
    expect((await ok(costs.get('/recurring-payments/summary'))).monthlyTotal).toEqual({ USD: PAY + 30 });
    expect((await reader.patch(`/recurring-payments/${id}`, { notes: 'x', version: 99 })).status).toBe(404);
    expect((await reader.del(`/recurring-payments/${id}`)).status).toBe(404);
  });

  it('answers a person who moves one there', async () => {
    const id = await subscription(NAME, PAY, 'Hosting');
    expect(await ok(reader.patch(`/recurring-payments/${id}`, { category: 'Salaries' }))).toEqual({ id, payrollHidden: true });
    await expectNoTrace(reader);
  });

  it('is found by its category with any blanks around the name', async () => {
    await subscription(NAME, PAY, '\t\u00a0Salaries\n', { autoCreateExpense: true });
    await runRecurringPayments();
    for (const who of restricted()) await expectNoTrace(who);
    expect((await ok(owner.get('/expenses'))).data[0]).toMatchObject({ categoryId: salaries });
  });

  it('shows again once moved out, without what its activity says of it as payroll', async () => {
    const id = await subscription(NAME, PAY, 'Salaries');
    await ok(owner.patch(`/recurring-payments/${id}`, { category: 'Hosting', name: 'Servers', amount: 55 }));
    const hrFiles = await userWith(['finance.read', 'people.read_sensitive']);
    for (const who of [...restricted(), hrFiles]) await expectNoTrace(who);
    expect((await ok(reader.get('/recurring-payments'))).data.map((s: any) => s.name)).toEqual(['Servers']);
  });
});

describe('a receipt', () => {
  it('does not open through a payroll expense, and does through another one that names it', async () => {
    const form = new FormData();
    form.append('file', new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], 'payslip.pdf', { type: 'application/pdf' }));
    const { id: attachmentId } = await ok(owner.postForm('/attachments', form));
    await expense(PAY, NAME, salaries, { attachmentId });
    const open = async (who: Person) => (await who.get(`/attachments/${attachmentId}/url`)).status;
    expect([await open(reader), await open(hr), await open(costs)]).toEqual([404, 404, 200]);
    await expense(5, 'Servers', hosting, { attachmentId });
    expect(await open(reader)).toBe(200);
  });
});

it('a proposal to delete a payroll expense names neither it nor its arguments', async () => {
  const id = await expense(PAY, NAME, salaries);
  const seen = async (who: Person) => {
    const me = (await ok(who.get('/me'))).user.id;
    const [row] = await getDb().db.insert(schema.agentProposals)
      .values({ agentUserId: me, waitingOn: me, tool: 'delete_expense', arguments: { expenseId: id }, expiresAt: new Date(Date.now() + 3600_000) }).returning();
    return ok(who.get(`/agent-proposals/${row!.id}`));
  };
  expect(await seen(reader)).toMatchObject({ summary: 'Delete an expense: a record you cannot open', arguments: null, target: { label: null, context: null, link: null } });
  expect(await seen(costs)).toMatchObject({ summary: `Delete an expense: ${NAME} – ${PAY} USD, ${DAY}`, arguments: { expenseId: id } });
});

describe('settings that would show payroll again', () => {
  const refused = async (res: Response | Promise<Response>) => {
    const r = await res;
    return [r.status, (await r.json() as any).error.details?.requiredPermission];
  };
  const NO = [403, 'finance.read_costs'];

  it('the account keeps its place and code without finance.read_costs', async () => {
    const team = await account({ name: 'Developers', type: 'expense', code: '5010', parentId: accounts['5000'] });
    expect(await refused(settings.patch(`/ledger/accounts/${team}`, { parentId: null }))).toEqual(NO);
    expect(await refused(settings.patch(`/ledger/accounts/${team}`, { code: '5300' }))).toEqual(NO);
    expect(await refused(settings.patch(`/ledger/accounts/${accounts['5000']}`, { code: '5001' }))).toEqual(NO);
    // Its name is only words, and what stays the same changes nothing.
    await ok(settings.patch(`/ledger/accounts/${team}`, { name: 'Devs', parentId: accounts['5000'], code: '5010' }));
    await ok(settings.patch(`/ledger/accounts/${accounts['5100']}`, { code: '5100' }));
    await ok(owner.patch(`/ledger/accounts/${team}`, { parentId: null }));
  });

  it('so do its categories, and no other one takes their name', async () => {
    const older = await category('Older');
    await getDb().db.update(schema.expenseCategories).set({ id: '0'.repeat(26) }).where(eq(schema.expenseCategories.id, older));
    await subscription(NAME, PAY, 'Salaries');
    expect(await refused(settings.patch(`/expense-categories/${salaries}`, { accountId: null }))).toEqual(NO);
    expect(await refused(settings.patch(`/expense-categories/${salaries}`, { name: 'Pay' }))).toEqual(NO);
    expect(await refused(settings.del(`/expense-categories/${salaries}`))).toEqual(NO);
    expect(await refused(settings.patch(`/expense-categories/${'0'.repeat(26)}`, { name: 'salaries' }))).toEqual(NO);
    await expectNoTrace(settings);
    await ok(settings.patch(`/expense-categories/${hosting}`, { name: 'Servers' }));
    await ok(settings.del(`/expense-categories/${hosting}`));
    await ok(owner.del(`/expense-categories/${salaries}`));
  });
});

describe('the budget of a project', () => {
  const TODAY = new Date().toISOString().slice(0, 10);
  let project: string;
  let boss: Person; // finance.read, finance.read_costs, finance.write, projects.read
  let lead: Person; // finance.read, projects.read
  let doer: Person; // projects.read
  const id = async (who: Person) => (await ok(who.get('/me'))).user.id as string;

  beforeAll(async () => {
    boss = await userWith(['finance.read', 'finance.read_costs', 'finance.write', 'projects.read']);
    lead = await userWith(['finance.read', 'projects.read']);
    doer = await userWith(['projects.read']);
  });
  beforeEach(async () => { project = await made(await id(lead)); });

  async function made(leadId: string, period: 'total' | 'month' = 'total'): Promise<string> {
    const { db } = getDb();
    const [typeId, projectId] = [ulid(), ulid()];
    await db.insert(schema.projectTypes).values({ id: typeId, name: typeId, requiresClient: false });
    await db.insert(schema.projects).values({ id: projectId, name: 'Site', key: projectId.slice(-5).replace(/\d/g, 'X'), projectTypeId: typeId, leadId, createdBy: leadId });
    await db.insert(schema.projectBudgets).values({ projectId, amount: '1000', currency: 'USD', period });
    return projectId;
  }
  const spend = (amount: number, categoryId = hosting, more: object = {}) => expense(amount, NAME, categoryId, { projectId: project, date: TODAY, ...more });
  const budget = (who: Person) => ok(who.get(`/projects/${project}/budget`));
  const cards = async () => {
    const people = Object.fromEntries(await Promise.all(Object.entries({ boss, lead, doer }).map(async ([name, who]) => [await id(who), name])));
    return (await budgetRunningOut.find({ db: getDb().db as any, now: new Date() })).map((m) => ({
      to: people[m.people[0]!] ?? 'other', permissions: m.permissions, state: m.facts.state,
      said: budgetRunningOut.describe(m.facts, { locale: 'en', timezone: 'UTC', today: TODAY }), whole: wordsOf([m.facts, m.fingerprint, m.score]),
    }));
  };

  it.each(['total', 'month'] as const)('is used, forecast and worded without payroll, for a period of: %s', async (period) => {
    project = await made(await id(lead), period);
    await spend(200);
    await spend(PAY, salaries);
    await spend(PAY, salaries, { currency: 'EUR' });
    const all = await budget(boss);
    expect(all.money).toMatchObject({ used: 200 + PAY, expenses: 200 + PAY, state: 'used_up', otherCurrencies: [{ currency: 'EUR', amount: PAY }] });
    expect(all).not.toHaveProperty('payrollHidden');
    const seen = await budget(lead);
    expect(seen).toMatchObject({ payrollHidden: true, money: { used: 200, expenses: 200, share: 0.2, state: 'ok', otherCurrencies: [] } });
    expect(wordsOf(seen)).not.toMatch(/7[35]17/);
    // A budget they set answers the same way.
    const answer = await ok(owner.get(`/projects/${project}/budget`));
    expect(answer.rev).toBe(seen.rev);
    // Hours only: neither the money nor that something is left out of it.
    const hours = await budget(doer);
    expect(hours).not.toHaveProperty('money');
    expect(hours).not.toHaveProperty('payrollHidden');
  });

  it('says that payroll is left out of every project alike, so it does not tell which has any', async () => {
    const other = await made(await id(lead));
    expect(await budget(lead)).not.toHaveProperty('payrollHidden');
    await spend(PAY, salaries);
    const flags = await Promise.all([project, other].map(async (p) => (await ok(lead.get(`/projects/${p}/budget`))).payrollHidden));
    expect(flags).toEqual([true, true]);
  });

  it('warns each person by what they see: payroll that used it up is told only to who may see costs', async () => {
    await spend(200);
    await spend(PAY, salaries);
    const [card, ...more] = await cards();
    expect(more).toEqual([]);
    expect(card).toMatchObject({ state: 'used_up', permissions: ['finance.read', 'finance.read_costs'] });
    expect(['boss', 'other']).toContain(card!.to);

    // Without payroll 80% is used: the lead hears that, and who sees costs hears that it is gone.
    await spend(600);
    const [first, second, ...rest] = await cards();
    expect(rest).toEqual([]);
    expect(first).toMatchObject({ to: 'lead', state: 'high', permissions: ['finance.read'], said: { title: '80% of the budget used: Site' } });
    expect(first!.said.reasons.map((r) => r.text)).toEqual(['800 of 1,000 USD used', 'Payroll is not counted here: you have no access to costs']);
    expect(first!.whole).not.toMatch(/8117|8,117|used_up/);
    expect(second).toMatchObject({ state: 'used_up', permissions: ['finance.read', 'finance.read_costs'] });
    expect(second!.said.reasons.map((r) => r.text)).toEqual(['8,117 of 1,000 USD used']);

    await runSuggestions(new Date());
    const rows = await getDb().db.select().from(schema.suggestions).where(eq(schema.suggestions.kind, 'budget_running_out'));
    const own = rows.filter((r) => r.permissions.includes('finance.read_costs') === false);
    expect(own.map((r) => r.userId)).toEqual([await id(lead)]);
    // Nobody without costs reads the other one, whoever it was given to.
    expect(rows).toHaveLength(2);
    expect(wordsOf(own)).not.toMatch(/8117|used_up/);
  });

  it('is one card when the lead sees costs, and needs them only when payroll is in it', async () => {
    await getDb().db.update(schema.projects).set({ leadId: await id(boss) }).where(eq(schema.projects.id, project));
    await spend(900);
    expect(await cards()).toMatchObject([{ to: 'boss', state: 'high', permissions: ['finance.read'] }]);
    await spend(PAY, salaries);
    expect(await cards()).toMatchObject([{ to: 'boss', state: 'used_up', permissions: ['finance.read', 'finance.read_costs'] }]);
  });

  it('is over for who sees no payroll when payroll is all that is booked of late', async () => {
    const longAgo = new Date(Date.now() - 60 * 86_400_000).toISOString().slice(0, 10);
    await spend(1200, hosting, { date: longAgo });
    expect(await cards()).toEqual([]);
    await spend(PAY, salaries);
    expect((await cards()).map((c) => c.permissions)).toEqual([['finance.read', 'finance.read_costs']]);
    // Hours alone say it as well: only a salary brought this card.
    await getDb().db.update(schema.projectBudgets).set({ amount: null, currency: null, hours: '1' }).where(eq(schema.projectBudgets.projectId, project));
    const [statusId, taskId] = [ulid(), ulid()];
    await getDb().db.insert(schema.taskStatuses).values({ id: statusId, projectId: project, name: 'Done', category: 'done' });
    await getDb().db.insert(schema.tasks).values({ id: taskId, projectId: project, number: 0, title: 'Work', statusId, createdBy: await id(lead) });
    await getDb().db.insert(schema.timeEntries).values({ id: ulid(), taskId, projectId: project, userId: await id(lead), startedAt: new Date(`${longAgo}T10:00:00Z`), durationSeconds: 7200 });
    expect(await cards()).toMatchObject([{ state: 'used_up', permissions: ['finance.read_costs'] }]);
  });

  it('a card put away with payroll in its numbers keeps needing costs', async () => {
    const { db } = getDb();
    const me = await id(boss);
    await db.update(schema.projects).set({ leadId: me }).where(eq(schema.projects.id, project));
    await spend(800);
    await runSuggestions(new Date());
    const stored = async () => (await db.select().from(schema.suggestions).where(eq(schema.suggestions.userId, me)))[0]!;
    expect((await stored()).permissions).not.toContain('finance.read_costs');
    // Booked after the last pass: the card shows it, and what is stored has to say what it takes to read.
    await expense(100, NAME, salaries, { projectId: project, date: TODAY });
    await dismissSuggestion(await actorOf(boss), (await stored()).id);
    expect(await stored()).toMatchObject({ status: 'dismissed', facts: { parts: [{ percent: 90 }] } });
    expect((await stored()).permissions).toContain('finance.read_costs');
  });

  async function actorOf(who: Person): Promise<any> {
    const me = (await ok(who.get('/me'))).user;
    const [u] = await getDb().db.select().from(schema.users).where(eq(schema.users.id, me.id));
    const granted = await getDb().db.select().from(schema.rolePermissions).where(eq(schema.rolePermissions.roleId, u!.roleId));
    const permissions = new Set(granted.map((g) => g.permission)) as any;
    return { userId: u!.id, actorType: 'user', roleId: u!.roleId, roleName: 'Custom', email: u!.email, name: u!.name, locale: 'en', timezone: 'UTC', readOnly: false, tokenScopes: null, access: await buildAccessContext(u!.id, permissions, false, 'user') };
  }

  it('what an agent on trial would book as payroll is not read without costs, by the category’s name or id', async () => {
    const other = await expense(5, 'Servers', hosting);
    const rows = [
      ['create_expense', { amount: PAY, description: NAME, category: ' salaries' }], ['create_expense', { amount: PAY, description: NAME, category: salaries }],
      ['update_expense', { expenseId: other, amount: PAY, description: NAME, category: 'Salaries' }], ['create_expense', { amount: 7, description: 'Fonts', category: 'Hosting' }],
    ].map(([tool, args], seq) => ({ id: ulid(), seq, tool, connector: null, arguments: args, approval: null })) as any;
    const seen = await describeCalls(await actorOf(lead), rows, false);
    expect(seen.map((c) => c.arguments && (c.arguments as any).amount)).toEqual([null, null, null, 7]);
    expect(JSON.stringify(seen)).not.toContain(NAME);
    expect((await describeCalls(await actorOf(boss), rows, false)).map((c) => (c.arguments as any).amount)).toEqual([PAY, PAY, PAY, 7]);
  });
});
