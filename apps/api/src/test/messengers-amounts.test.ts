/**
 * What a turn held in a messenger may read (plan 2026-12-24-006, KD7, KTD8,
 * AE9): no secrets ever, and no amounts of money while "Show amounts in
 * messengers" is off. The walk below fills every money column of the database
 * with one marked figure and calls every read tool with a real turn's token,
 * so a tool or a field added later that lets an amount through is noticed here.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { getDb, schema, eq, desc, sql } from '@ordi/db';
import { ulid } from 'ulid';
import { AMOUNTS_HIDDEN_NOTE, isMoneyKey, MCP_AUTOMATION_TOOLS, MCP_FINANCE_TOOLS, MCP_PAY_TOOLS, MCP_SECRET_TOOLS, MCP_TOOLS, PRIVATE_HIDDEN_NOTE } from '@ordi/shared';
import { app, json } from './helpers';
import { ANN, as, clean, connectBot, conversationsOf, idOf, link, messagesIn, playing, runTurn, say, startSuite, stopSuite, telegram, ws } from './messengers-helpers';
import { outcomeWithoutAmounts, outcomeWithoutSecrets } from '../domains/assistant/channel';
import { runSuggestions } from '../domains/suggestions/engine';
import { workOnce } from '../domains/messengers/worker';

const db = () => getDb().db;
/** The marked figure, however it is written: 73310.42, 73 310, 73,310. */
const FIGURE = 73310.42;
const SHOWN = /73[\s.,'\u00a0\u202f]?310/;
/** What somebody earns, in what an hour of theirs costs, and in the salary booked as an expense. */
const PAY = 64821.37;
const PAY_SHOWN = /64[\s.,'\u00a0\u202f]?821/;
/** What an HR record says that a messenger is never told. */
const PRIVATE = { reason: 'Surgery on Monday', type: 'Sickness kind', comment: 'Get well soon', birthday: 'birthday', probation: 'probation' };
const PASSWORD = ['Fake', '-Pass-', '7781xq'].join('');

const ids: Record<string, string> = {};
type Column = { table: string; column: string; type: string };
const camel = (s: string) => s.replace(/_(\w)/g, (_m, c: string) => c.toUpperCase());

/** Numeric columns that hold no money, or that no tool of a messenger turn can reach. Anything new has to be put on one side. */
const NOT_MONEY: Record<string, string> = {
  'allocations.hours_per_week': 'hours', 'cycle_snapshots.open_estimate': 'hours', 'expenses.markup': 'a percentage, read with finance permissions',
  'project_budgets.hours': 'hours', 'quotes.hours': 'hours', 'invoice_items.position': 'order', 'invoice_items.quantity': 'a count', 'quote_items.position': 'order', 'quote_items.quantity': 'a count',
  'kb_pages.position': 'order', 'tasks.position': 'order', 'tasks.estimate': 'hours',
  'leave_balances.allocated': 'days', 'leave_balances.carried': 'days', 'leave_balances.used': 'days', 'leave_types.annual_quota': 'days', 'leave_types.carry_forward_limit': 'days',
  'messenger_updates.place': 'order', 'overhead_settings.working_hours_per_week': 'hours', 'overhead_settings.monthly_base': 'money, on the finance settings page only',
};

async function numericColumns(): Promise<Column[]> {
  return await db().execute(sql`select table_name as "table", column_name as "column", data_type as "type" from information_schema.columns
    where table_schema = 'public' and data_type in ('numeric', 'double precision', 'real', 'money') order by 1, 2`) as unknown as Column[];
}

/** Rows of every kind a tool reads, with the figure wherever money is kept. */
async function seed(): Promise<void> {
  const owner = as('owner');
  const made = async (path: string, body: unknown): Promise<any> => {
    const res = await owner.post(path, body);
    if (res.status >= 300) throw new Error(`${path}: ${res.status} ${await res.text()}`);
    return json(res);
  };
  ids.company = (await made('/companies', { name: 'Acme' })).id;
  ids.contact = (await made('/contacts', { companyId: ids.company, firstName: 'Jo', lastName: 'Doe', email: 'jo@acme.test' })).id;
  ids.lead = (await made('/leads', { title: 'New site', companyId: ids.company })).id;
  const stages = (await json(owner.get('/deal-stages'))).data as Array<{ id: string; isWon?: boolean }>;
  const stageIds = stages.length ? stages : [];
  if (!stageIds.length) {
    const id = ulid();
    await db().insert(schema.dealStages).values({ id, name: 'Won', position: 1, isWon: true } as never);
    stageIds.push({ id, isWon: true });
  }
  ids.deal = ulid();
  await db().insert(schema.deals).values({
    id: ids.deal, title: 'Website', companyId: ids.company, stageId: (stageIds.find((s) => s.isWon) ?? stageIds[0]!).id, amount: String(FIGURE), currency: 'EUR', ownerId: idOf('owner'), createdBy: idOf('owner'),
  } as never);
  ids.note = (await made('/notes', { companyId: ids.company, body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Called them' }] }] } }).catch(() => ({ id: '' }))).id;
  await made(`/tasks/${ws.taskId}/comments`, { body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'A comment' }] }] } });
  const space = await made('/spaces', { name: 'Handbook' });
  ids.space = space.id;
  ids.page = (await made('/pages', { spaceId: space.id, title: 'How we work' }).catch(async () => made(`/spaces/${space.id}/pages`, { title: 'How we work' }))).id;
  ids.brand = (await made('/content/brands', { projectId: ws.projectId, name: 'Acme Brand' })).id;
  ids.invoice = ulid();
  await db().insert(schema.invoices).values({ id: ids.invoice, companyId: ids.company, number: 'INV-0001', issueDate: '2026-11-01', dueDate: '2026-11-10', status: 'sent', currency: 'EUR', publicToken: ulid(), total: String(FIGURE) } as never);
  await db().insert(schema.timeEntries).values({ id: ulid(), userId: idOf('member'), projectId: ws.projectId, taskId: ws.taskId, startedAt: new Date(Date.now() - 86_400_000), endedAt: new Date(Date.now() - 82_800_000), durationSeconds: 3600, billable: true, hourlyRate: String(FIGURE) } as never);
  await db().insert(schema.jobOpenings).values({ id: ulid(), title: 'Designer', status: 'open', publicToken: ulid(), salaryRange: { min: FIGURE, max: FIGURE, currency: 'EUR' } });
  // What people name a budget field themselves, by a name that says it and one that does not.
  const custom = JSON.stringify({ budget: FIGURE, obsyah: FIGURE, note: 'plain' });
  for (const table of ['companies', 'contacts', 'leads', 'deals', 'projects', 'tasks']) await db().execute(sql.raw(`update ${table} set custom_fields = '${custom}'::jsonb`));
  // Every column that is money, in every row there is.
  for (const c of await numericColumns()) {
    if (NOT_MONEY[`${c.table}.${c.column}`]) continue;
    if (['agent_profiles', 'agent_runs', 'assistant_settings', 'tax_rates', 'ledger_postings'].includes(c.table) || c.column === 'exchange_rate') continue;
    await db().execute(sql.raw(`update ${c.table} set ${c.column} = ${FIGURE}`));
  }
  await seedBudgets();
  await seedPeople();
  await runSuggestions(new Date());
  ids.suggestion = (await db().select().from(schema.suggestions).where(eq(schema.suggestions.kind, 'deal_won_no_project')))[0]?.id ?? '';
}

/** What came with budgets, scopes and skills: the figure in the project's budget, the agreed scope's quote and the won deal's draft. */
async function seedBudgets(): Promise<void> {
  const owner = as('owner');
  const ok = async (res: Response) => { if (res.status >= 300) throw new Error(`${res.status} ${await res.text()}`); return json(res); };
  await ok(await owner.put(`/projects/${ws.projectId}/budget`, { amount: FIGURE, currency: 'EUR', hours: 1, period: 'total' }));
  await ok(await owner.patch(`/projects/${ws.projectId}/scope`, { lines: [{ kind: 'included', text: 'Up to 5 pages' }], revisions: 2 }));
  ids.request = (await ok(await owner.post(`/projects/${ws.projectId}/client-requests`, { text: 'One more page, please', title: 'A page', requester: 'Jo' }))).id;
  ids.skill = (await ok(await owner.post('/skills', { name: 'Weekly review', instruction: `Read my tasks.\npassword: ${PASSWORD}` }))).id;
  await db().insert(schema.quotes).values({
    id: ulid(), companyId: ids.company, dealId: ids.deal, number: 'Q-0001', status: 'accepted', acceptedAt: new Date(), currency: 'EUR', total: String(FIGURE), subtotal: String(FIGURE), publicToken: ulid(), issueDate: '2026-11-01',
  } as never);
}

const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

/** Pay and private data, in every place the tools read from. */
async function seedPeople(): Promise<void> {
  const [leaveType, employee, category, account] = [ulid(), ulid(), ulid(), 'ACC000000000PAYROLL0000000'];
  await db().insert(schema.leaveTypes).values({ id: leaveType, name: PRIVATE.type, annualQuota: '1' });
  await db().insert(schema.employees).values({ id: employee, firstName: 'Mira', lastName: 'Away', userId: idOf('member'), status: 'active', birthday: `1988${inDays(4).slice(4)}`, joinDate: `2020${inDays(5).slice(4)}`, probationEnd: inDays(6) });
  const leave = { employeeId: employee, leaveTypeId: leaveType, reason: PRIVATE.reason, createdBy: idOf('member') };
  ids.leave = ulid();
  await db().insert(schema.leaveRequests).values([
    { ...leave, id: ids.leave, fromDate: inDays(20), toDate: inDays(30), status: 'pending', approverId: idOf('owner'), decisionComment: PRIVATE.comment },
    { ...leave, id: ulid(), fromDate: inDays(1), toDate: inDays(3), status: 'approved', approverId: idOf('owner'), decisionComment: PRIVATE.comment },
  ]);
  await db().insert(schema.compensation).values({ id: ulid(), employeeId: employee, compType: 'salary', amount: String(PAY), currency: 'EUR', effectiveFrom: '2026-01-01' });
  await db().update(schema.timeEntries).set({ costRate: String(PAY), costCurrency: 'EUR', overheadRate: String(PAY), overheadCurrency: 'EUR' });
  await db().insert(schema.accounts).values({ id: account, code: '5000', name: 'Payroll', type: 'expense' } as never).onConflictDoNothing();
  const [payroll] = await db().select().from(schema.accounts).where(eq(schema.accounts.code, '5000'));
  await db().insert(schema.expenseCategories).values({ id: category, name: 'Salaries', accountId: payroll!.id } as never);
  await db().insert(schema.expenses).values([
    { id: ulid(), date: inDays(-1), description: 'Mira, December', amount: String(PAY), currency: 'EUR', categoryId: category, createdBy: idOf('owner') },
    { id: ulid(), date: inDays(-1), description: 'Desk', amount: String(FIGURE), currency: 'EUR', createdBy: idOf('owner') },
  ] as never);
}

/** The arguments every read tool is called with. A new read tool needs a line here: what does it return? */
const READS = (): Record<string, Record<string, unknown> | null> => ({
  search: { query: 'Website' }, list_users: {}, list_custom_fields: { entityType: 'deals' }, list_projects: {}, get_project_schema: { project: ws.projectId },
  get_project_status: { projectId: ws.projectId }, list_project_resources: { project: ws.projectId }, list_tasks: { project: ws.projectId }, list_my_tasks: {}, get_task: { taskId: ws.taskId },
  list_answered: {}, get_code_review_settings: { projectId: ws.projectId }, list_pull_requests: { projectId: ws.projectId },
  list_companies: {}, get_company: { companyId: ids.company }, get_company_overview: { companyId: ids.company }, list_contacts: { companyId: ids.company }, get_contact: { contactId: ids.contact },
  list_notes: { companyId: ids.company }, list_leads: {}, get_lead: { leadId: ids.lead }, list_deals: {}, get_deal: { dealId: ids.deal }, list_deal_stages: {},
  get_sales_work: {}, list_sales_activities: { leadId: ids.lead }, list_sales_playbooks: {}, list_kb_spaces: {}, list_kb_pages: { spaceId: ids.space }, find_kb_page: { query: 'work' }, get_kb_page: { pageId: ids.page },
  get_project_draft: { dealId: ids.deal }, get_project_budget: { project: ws.projectId }, get_scope: { projectId: ws.projectId }, list_client_requests: { projectId: ws.projectId }, get_scope_check: { requestId: ids.request }, get_client_note: { project: ws.projectId },
  list_skills: {}, get_skill: { skillId: ids.skill }, get_team_availability: {}, list_pending_leave: {}, get_recruitment_pipeline: {}, list_brands: {}, get_brand: { brand: ids.brand }, list_networks: {}, list_content: {}, list_to_publish: {},
  get_writing_brief: null, list_review_links: { brand: ids.brand }, list_ideas: { brand: ids.brand }, get_rubric_balance: { brand: ids.brand, from: '2026-12-01', to: '2026-12-31' },
  list_lead_touches: { leadId: ids.lead }, list_assets: { brand: ids.brand }, list_suggestions: {}, get_suggestion: { suggestionId: ids.suggestion }, get_suggestion_settings: {},
  // Need a record this suite does not make; their fields are held by the column walk below.
  get_cycle_progress: null, get_pull_request_review: null, get_pull_request_build: null, get_content: null,
});

const textOf = (res: any): string => (res.content ?? []).map((b: any) => b.text ?? '').join('\n');
/** One turn from Telegram that does this with its own token. */
async function turn(play: (mcp: Client, prompt: string) => Promise<string | void>, key = 'owner'): Promise<{ system: string; prompt: string }> {
  let failed: unknown = null;
  const seen = playing(async (input, mcp) => {
    try { return (await play(mcp, input.prompt)) ?? 'Done.'; } catch (e) { failed = e; return 'Failed.'; }
  });
  await say(ANN, 'A question');
  await runTurn();
  if (failed) throw failed;
  expect(seen, key).toHaveLength(1);
  return { system: seen[0]!.systemAppend ?? '', prompt: seen[0]!.prompt };
}
const lastToken = async () => (await db().select().from(schema.apiTokens).where(eq(schema.apiTokens.purpose, 'assistant')).orderBy(desc(schema.apiTokens.createdAt)).limit(1))[0]!;
const names = async (mcp: Client): Promise<string[]> => {
  const out: string[] = [];
  let cursor: string | undefined;
  do { const page = await mcp.listTools(cursor ? { cursor } : {}); out.push(...page.tools.map((t) => t.name)); cursor = page.nextCursor; } while (cursor);
  return out;
};

beforeAll(async () => { await startSuite('MSA'); await seed(); }, 60_000);
afterAll(stopSuite);
beforeEach(async () => { await clean(); await connectBot(); await link('owner', ANN); });

describe('the catalog of a messenger turn', () => {
  it('has no finance and no secrets tools while amounts are off, and none can be proposed either', async () => {
    await turn(async (mcp) => {
      const listed = await names(mcp);
      expect(listed.length).toBeGreaterThan(20);
      expect(listed.filter((n) => [...MCP_FINANCE_TOOLS, ...MCP_SECRET_TOOLS].includes(n as never))).toEqual([]);
      for (const name of ['send_invoice', 'list_invoices', 'check_project_secret']) {
        const res = await mcp.callTool({ name, arguments: { invoiceId: ids.invoice } }).catch((e: Error) => ({ isError: true, content: [{ type: 'text', text: e.message }] }));
        expect(res.isError, name).toBe(true);
      }
    });
    expect(await db().select().from(schema.agentProposals)).toEqual([]);
    const token = await lastToken();
    expect(token.restriction).toBe('messenger_no_amounts');
    const scopes = token.scopes as string[];
    expect(scopes).toContain('deals.read');
    expect(scopes.filter((s) => /^(secrets|finance)\.|^people\.read_(sensitive|compensation|documents)$|^(settings|users|roles)\.manage$/.test(s))).toEqual([]);
  });

  it('has the finance tools once amounts are shown, and still no secrets', async () => {
    await as('owner').patch('/messengers/settings', { showAmounts: true });
    const { system } = await turn(async (mcp) => {
      const invoices = textOf(await mcp.callTool({ name: 'list_invoices', arguments: {} }));
      expect(invoices).toMatch(SHOWN);
      expect(textOf(await mcp.callTool({ name: 'get_deal', arguments: { dealId: ids.deal } }))).toMatch(SHOWN);
      expect((await names(mcp)).filter((n) => MCP_SECRET_TOOLS.includes(n as never))).toEqual([]);
    });
    expect(system).not.toContain('amounts of money');
    const token = await lastToken();
    expect(token.restriction).toBe('messenger');
    expect((token.scopes as string[]).some((s) => s.startsWith('finance.'))).toBe(true);
    expect((token.scopes as string[]).filter((s) => s.startsWith('secrets.') || s === 'people.read_compensation')).toEqual([]);
  });

  it('returns no amount from any read tool (the walk)', async () => {
    const reads = READS();
    const known = Object.entries(MCP_TOOLS).filter(([name, t]) => t.kind === 'read' && ![...MCP_FINANCE_TOOLS, ...MCP_SECRET_TOOLS, ...MCP_AUTOMATION_TOOLS].includes(name as never)).map(([name]) => name);
    expect(known.filter((n) => !(n in reads)), 'new read tools: add them to READS and see that they return no amount').toEqual([]);
    const cleaned: string[] = [];
    const failed: string[] = [];
    await turn(async (mcp) => {
      for (const name of known) {
        const args = reads[name];
        if (!args) continue;
        const res: any = await mcp.callTool({ name, arguments: args });
        const text = textOf(res);
        if (res.isError) failed.push(`${name}: ${text.slice(0, 200)}`);
        expect(text, name).not.toMatch(SHOWN);
        if (text.includes(AMOUNTS_HIDDEN_NOTE)) cleaned.push(name);
        // Hours are no secret here: the budget of them stays, and nothing says there is one of money.
        if (name === 'get_project_budget') expect(JSON.parse(text)).toMatchObject({ hours: { budget: 1 } });
        if (name === 'get_project_budget') expect(JSON.parse(text)).not.toHaveProperty('money');
        if (name === 'get_skill') { expect(text).toContain('Read my tasks.'); expect(text).not.toContain(PASSWORD); }
      }
    });
    expect(failed).toEqual([]);
    // The figure really was there to be taken out.
    expect(cleaned).toEqual(expect.arrayContaining(['get_deal', 'list_deals', 'get_company', 'get_lead', 'get_project_status', 'get_suggestion', 'get_project_draft']));
  }, 60_000);

  it('never reads what people are paid, though amounts are shown', async () => {
    await as('owner').patch('/messengers/settings', { showAmounts: true });
    const shown: string[] = [];
    await turn(async (mcp) => {
      const listed = await names(mcp);
      expect(listed.filter((n) => MCP_PAY_TOOLS.includes(n as never))).toEqual([]);
      const month = { from: inDays(-60), to: inDays(0) };
      const finance: Record<string, Record<string, unknown>> = {
        get_project_budget: { project: ws.projectId }, get_money_by_month: month, get_finance_summary: {}, list_expenses: {}, list_unbilled_time: {}, preview_invoice_from_time: { companyId: ids.company, ...month }, get_project_rates: { projectId: ws.projectId },
      };
      for (const [name, args] of [...Object.entries(READS()), ...Object.entries(finance)]) {
        if (!args) continue;
        const text = textOf(await mcp.callTool({ name, arguments: args }));
        expect(text, name).not.toMatch(PAY_SHOWN);
        if (SHOWN.test(text)) shown.push(name);
        if (name === 'get_project_budget') for (const key of ['costs', 'margin']) expect(JSON.parse(text)).not.toHaveProperty(key);
        if (name === 'list_expenses' || name === 'get_money_by_month') expect(text, name).toMatch(/payroll/i);
      }
      for (const name of MCP_PAY_TOOLS) {
        const res = await mcp.callTool({ name, arguments: { projectId: ws.projectId } }).catch((e: Error) => ({ isError: true, content: [{ type: 'text', text: e.message }] }));
        expect(res.isError, name).toBe(true);
      }
    });
    expect(shown).toEqual(expect.arrayContaining(['get_project_budget', 'list_expenses', 'get_money_by_month', 'get_deal']));
    expect((await lastToken()).scopes).not.toContain('finance.read_costs');
    // It is there for the person themselves, in the app.
    expect(JSON.stringify(await json(as('owner').get('/expenses')))).toMatch(PAY_SHOWN);
  }, 60_000);

  it.each([false, true])('never reads why somebody is away, a birthday or a probation, amounts shown: %s', async (showAmounts) => {
    await as('owner').patch('/messengers/settings', { showAmounts });
    // They are there: the same person reads them in the app.
    const app = JSON.stringify([await json(as('owner').get('/leave-requests?status=pending')), await json(as('owner').get('/people/dashboard'))]);
    for (const text of Object.values(PRIVATE)) expect(app).toContain(text);
    const said: string[] = [];
    await turn(async (mcp) => {
      for (const [name, args] of Object.entries(READS())) {
        if (!args) continue;
        const text = textOf(await mcp.callTool({ name, arguments: args })).replace(PRIVATE_HIDDEN_NOTE, () => { said.push(name); return ''; });
        for (const secret of Object.values(PRIVATE)) expect(text.toLowerCase(), name).not.toContain(secret.toLowerCase());
        if (name === 'list_pending_leave') expect(JSON.parse(text)).toMatchObject({ data: [{ id: ids.leave, employeeName: 'Mira Away', fromDate: inDays(20), toDate: inDays(30) }] });
        if (name === 'get_recruitment_pipeline') expect(JSON.parse(text)).toMatchObject({ awayThisWeek: [{ name: 'Mira Away', fromDate: inDays(1) }], pendingLeave: [{ name: 'Mira Away' }] });
      }
      // Ten days asked for and one left: the refusal names the kind of leave.
      const refused: any = await mcp.callTool({ name: 'approve_leave', arguments: { requestId: ids.leave } });
      expect(refused.isError).toBe(true);
      expect(textOf(refused)).toContain('Not enough leave left');
      expect(textOf(refused)).not.toContain(PRIVATE.type);
    });
    expect(said.sort()).toEqual(['get_recruitment_pipeline', 'list_pending_leave']);
  }, 60_000);

  it('returns none from the writes that answer with the record, nor from an error', async () => {
    await turn(async (mcp) => {
      for (const [name, args] of [
        ['update_deal', { dealId: ids.deal, title: 'Website 2' }], ['update_company', { companyId: ids.company, name: 'Acme 2' }], ['update_lead', { leadId: ids.lead, title: 'New site 2' }],
      ] as const) {
        const text = textOf(await mcp.callTool({ name, arguments: args }));
        expect(text, name).not.toMatch(SHOWN);
      }
    });
  });

  it('knows every money column of the database by its name', async () => {
    const columns = await numericColumns();
    const withCurrency = new Set((await db().execute(sql`select table_name as t from information_schema.columns where table_schema = 'public' and column_name like '%currency'`) as unknown as { t: string }[]).map((r) => r.t));
    const unknown = columns.filter((c) => !NOT_MONEY[`${c.table}.${c.column}`] && !isMoneyKey(camel(c.column), withCurrency.has(c.table))).map((c) => `${c.table}.${c.column}`);
    expect(unknown, 'a new number: money (packages/shared/src/amounts.ts) or not (NOT_MONEY here)?').toEqual([]);
  });
});

describe('what stays restricted', () => {
  it('a conversation from the messenger goes on in the app under the same restrictions; the person\'s other ones have none', async () => {
    await turn(async () => 'First.');
    const [conversation] = await conversationsOf('owner');
    playing(async (_i, mcp) => {
      expect(textOf(await mcp.callTool({ name: 'get_deal', arguments: { dealId: ids.deal } }))).not.toMatch(SHOWN);
      return 'Second.';
    });
    await as('owner').post(`/assistant/conversations/${conversation!.id}/messages`, { text: 'And the amount?' });
    await runTurn();
    expect((await messagesIn(conversation!.id)).at(-1)).toMatchObject({ role: 'assistant', text: 'Second.', status: 'sent' });
    expect((await lastToken()).restriction).toBe('messenger_no_amounts');

    // Left behind by the messenger, it keeps them.
    await as('owner').del('/messengers/telegram/link');
    await as('owner').post(`/assistant/conversations/${conversation!.id}/messages`, { text: 'Now?' });
    await runTurn();
    expect((await lastToken()).restriction).toBe('messenger_no_amounts');

    playing(async (_i, mcp) => {
      expect(textOf(await mcp.callTool({ name: 'get_deal', arguments: { dealId: ids.deal } }))).toMatch(SHOWN);
      return 'Open.';
    });
    await as('owner').post('/assistant/conversations', { text: 'How much is the deal?' });
    await runTurn();
    expect((await lastToken()).restriction).toBeNull();
  });

  it('the outcome of an approved action brings back neither amounts nor a pasted secret', async () => {
    const doc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: `password: ${PASSWORD}` }] }] };
    const task = await json(as('owner').post('/tasks', { projectId: ws.projectId, title: 'Old name', statusId: ws.todoStatusId, description: doc }));
    await db().update(schema.tasks).set({ customFields: { budget: FIGURE, portal_password: PASSWORD } }).where(eq(schema.tasks.id, task.id));
    for (const showAmounts of [false, true]) {
      await as('owner').patch('/messengers/settings', { showAmounts });
      await turn(async (mcp) => {
        const read = textOf(await mcp.callTool({ name: 'get_task', arguments: { taskId: task.id } }));
        expect(read).not.toContain(PASSWORD);
        expect(SHOWN.test(read)).toBe(showAmounts);
        const res: any = await mcp.callTool({ name: 'update_task', arguments: { taskId: task.id, title: `New name ${String(showAmounts)}` } });
        expect(JSON.parse(res.content[0].text).proposed).toBe(true);
      });
      const [proposal] = await db().select().from(schema.agentProposals).where(eq(schema.agentProposals.status, 'pending'));
      const approved = await as('owner').post(`/agent-proposals/${proposal!.id}/approve`, {});
      expect(approved.status, await approved.clone().text()).toBeLessThan(300);
      const conversation = (await conversationsOf('owner')).at(-1)!;
      const notice = (await messagesIn(conversation.id)).find((m) => m.role === 'notice')!;
      expect(notice.text).toContain('New name');
      expect(notice.text).not.toContain(PASSWORD);
      if (!showAmounts) expect(notice.text).not.toMatch(SHOWN);
      await db().update(schema.agentRuns).set({ status: 'cancelled' }).where(eq(schema.agentRuns.status, 'queued'));
      await say(ANN, '/new');
    }
  });

  it('an outcome too long to be kept whole is left out rather than read as a sentence', () => {
    const result = JSON.stringify({ title: 'Deal', amount: FIGURE, text: 'x'.repeat(5000) }).slice(0, 4096);
    const outcome = { decidedBy: 'Ann', title: 'Edit', summary: 'Edit', status: 'executed', result, error: null, reason: null } as never;
    expect(outcomeWithoutSecrets(outcome).result).toBeNull();
    expect(outcomeWithoutAmounts('update_deal', outcome).result).not.toMatch(SHOWN);
  });

  it('the token opens nothing of it over the API either', async () => {
    let bearer = '';
    playing(async (input) => {
      bearer = (input.mcpServers.ordi as { headers: Record<string, string> }).headers.Authorization ?? (input.mcpServers.ordi as { headers: Record<string, string> }).headers.authorization!;
      for (const path of ['/invoices', `/projects/${ws.projectId}/secrets`, '/messengers', '/users/roles']) {
        const res = await app.request(`/api/v1${path}`, { headers: { Authorization: bearer } });
        expect([403, 404], path).toContain(res.status);
      }
      return 'Ok.';
    });
    await say(ANN, 'Try');
    await runTurn();
    await workOnce('telegram');
    expect(telegram.sent()).toEqual(['Ok.']);
    expect((await app.request('/api/v1/me', { headers: { Authorization: bearer } })).status).toBe(401);
  });
});
