/**
 * Trying an automation (plan 2026-12-24-003, R24): a run on real data that
 * changes nothing. Every tool that is not a read is called with arguments
 * that would work, and every table is compared, row by row, before and
 * after; the run's token is sent to every write route of the API; and the
 * connectors, the limits, the Inbox, the events and who may read it.
 *
 * A fake runtime plays the model through the real hosted MCP endpoint, so
 * the app listens on a real port for this file.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve, type ServerType } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { getDb, schema, eq, and, desc, inArray, sql } from '@ordi/db';
import { MCP_TOOLS, MCP_AUTOMATION_TOOLS, mcpToolsOfKind, type AutomationDryRunView, type McpToolMeta, type McpToolName, type McpWriteToolName } from '@ordi/shared';
import { ulid } from 'ulid';
import { app, resetDb, seedRolesAndUsers, reqAs, json } from './helpers';
import { addCredential, addProjectMember, createAgent, drainOutbox, setupWorkspace, startTestMcpServer, type TestMcpServer, type Workspace } from './agents-helpers';
import { setRuntimeAdapter, type RuntimeOutcome, type RuntimeRunInput, type RuntimeUsage } from '../domains/agents/runtime';
import { setGitRunner } from '../domains/agents/workspace';
import { executeRun } from '../workers/agent-runs';
import { agentActor, localRunBackend, toClaimedRun } from '../domains/agents/run-service';
import { publicRoutes } from '../domains/public/routes';
import { mcpInternalHeaders } from '../core/mcp-internal';
import { generateToken, sha256 } from '../lib/crypto';
import { env } from '../env';
import type { Actor } from '../context';
import { buildAccessContext } from '../core/access';
import { describeCalls } from '../domains/automations/dry-run-view';

let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;
let ws: Workspace;
let http: ServerType;
let upstream: TestMcpServer;
let agent: { id: string };
let workDir = '';
const saved = { port: env.port, workDir: env.agentWorkDir };
let restore: (() => void) | null = null;

const usage: RuntimeUsage = { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0, costUsd: 0.03, turns: 2, durationMs: 4_000 };
const as = (key: string) => reqAs(users[key]!.cookie);
const { agentRuns, agentAutomations, agentDryRunCalls, apiTokens, events } = schema;

type Connect = (name?: string, query?: Record<string, string>) => Promise<Client>;
type Play = (input: RuntimeRunInput, mcp: Client, connect: Connect) => Promise<Partial<RuntimeOutcome>>;

const report = (summary: string, nothingToReport = false): Partial<RuntimeOutcome> => ({
  message: summary, report: { status: 'done', summary, verification: null, risks: null, prUrl: null, branch: null, question: null, nothingToReport } as never,
});

/** Plays the model: `mcp` is ordi's server, `connect` opens another the run was given, or ordi's in another mode. */
function playing(play: Play) {
  const seen: RuntimeRunInput[] = [];
  restore = setRuntimeAdapter({
    runtime: 'claude_code',
    available: async () => ({ ok: true, version: 'test', error: null }),
    verify: async () => ({ ok: true, error: null, model: 'test' }),
    suggestBranchSlug: async () => null,
    run: async (input) => {
      seen.push(input);
      const open: Client[] = [];
      const connect: Connect = async (name = 'ordi', query = {}) => {
        const server = input.mcpServers[name] as { url: string; headers: Record<string, string> };
        const url = new URL(server.url);
        for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
        const client = new Client({ name: 'fake-model', version: '0' });
        await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: server.headers } }));
        open.push(client);
        return client;
      };
      try {
        return { status: 'succeeded', sessionId: 's', message: '', error: null, usage, retryAt: null, report: null, ...await play(input, await connect(), connect) } satisfies RuntimeOutcome;
      } finally { for (const c of open) await c.close(); }
    },
  });
  return seen;
}

async function execute(runId: string): Promise<void> {
  const [row] = await getDb().db.update(agentRuns).set({ status: 'claimed', workerId: 'dry-run-test', claimedAt: new Date(), attempts: 1 })
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.status, 'queued'))).returning();
  if (!row) throw new Error(`run ${runId} is not queued`);
  await executeRun(localRunBackend, toClaimedRun(row));
}

const DRAFT = { name: 'Morning check', instruction: 'Do it.', runAs: 'me' as const, schedule: { kind: 'weekly', days: [1], time: '09:00' } };

async function tried(key: string, body: Record<string, unknown>): Promise<AutomationDryRunView> {
  const res = await as(key).post('/automations/dry-runs', body);
  if (res.status !== 201) throw new Error(`not tried: ${res.status} ${await res.text()}`);
  const { id } = await json(res);
  await execute(id);
  const view = await json(as(key).get(`/automations/dry-runs/${id}`));
  expect(view.error).toBeNull();
  return view;
}
const textOf = (res: any): string => res.content?.[0]?.text ?? '';
const call = async (mcp: Client, name: string, args: Record<string, unknown>) => mcp.callTool({ name, arguments: args });

/* ── Everything there is, to compare ── */

/** What the run machinery writes about the run itself; everything else must stay as it was. */
const MACHINERY = new Set(['agent_runs', 'agent_run_events', 'agent_dry_run_calls', 'agent_workers']);

/** Every table's rows, as one number each: an edit counts, not only a new row. */
async function everything(): Promise<Record<string, string>> {
  const { db } = getDb();
  const tables = (await db.execute(sql`select table_name as name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by 1`)) as unknown as { name: string }[];
  const out: Record<string, string> = {};
  for (const { name } of tables) {
    if (MACHINERY.has(name)) continue;
    // The run's own token, and when any token was last used, are the machinery's too.
    const row = name === 'api_tokens' ? sql.raw(`(to_jsonb(t) - 'last_used_at' - 'updated_at')::text`) : sql.raw('t::text');
    const where = name === 'api_tokens' ? sql.raw('where not dry_run') : sql.raw('');
    const [r] = (await db.execute(sql`select count(*)::int as n, coalesce(md5(string_agg(${row}, '|' order by ${row})), '') as h from ${sql.raw(`"${name}"`)} t ${where}`)) as unknown as { n: number; h: string }[];
    out[name] = `${r!.n} ${r!.h}`;
  }
  return out;
}

/* ── Arguments that would work ── */

let args: Record<McpWriteToolName, Record<string, unknown>>;
let ids: Record<string, string>;

async function made(path: string, body: unknown): Promise<any> {
  const res = await as('owner').post(path, body);
  if (res.status >= 300) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  return json(res);
}

async function fixtures(): Promise<void> {
  const owner = as('owner');
  const none = ulid();
  const company = await made('/companies', { name: 'Acme', status: 'active', billingEmail: 'billing@acme.test' });
  const contact = await made('/contacts', { companyId: company.id, firstName: 'Ann', lastName: 'Lee' });
  const stage = await made('/deal-stages', { name: 'Qualified', position: 1 });
  const won = await made('/deal-stages', { name: 'Won', position: 2 });
  const deal = await made('/deals', { companyId: company.id, stageId: stage.id, title: 'Site rebuild', amount: 500 });
  const lead = await made('/leads', { companyId: company.id, title: 'Retrofit survey' });
  const note = await made('/notes', { companyId: company.id, body: { type: 'doc', content: [] } });
  const space = await made('/spaces', { name: 'Handbook', visibility: 'workspace' });
  const page = await made('/pages', { spaceId: space.id, title: 'Onboarding' });
  const invoice = await made('/invoices', { companyId: company.id, issueDate: '2026-12-01', dueDate: '2026-12-30', items: [{ description: 'Work', quantity: 1, unitPrice: 100 }] });
  await made(`/invoices/${invoice.id}/mark-sent`, {});
  const payment = await made(`/invoices/${invoice.id}/payments`, { amount: 10, currency: 'USD', date: '2026-12-10' });
  const credit = await made(`/invoices/${invoice.id}/credit-notes`, { amount: 5, reason: 'Late', date: '2026-12-11' });
  const quote = await made('/quotes', { companyId: company.id, issueDate: '2026-12-01', items: [{ description: 'Work', quantity: 1, unitPrice: 100 }] });
  const recurring = await made('/recurring-invoices', { companyId: company.id, itemsTemplate: [{ description: 'Hosting', quantity: 1, unitPrice: 10 }], frequency: 'monthly', nextIssueDate: '2027-01-01', currency: 'EUR' });
  const expense = await made('/expenses', { amount: 12, currency: 'EUR', date: '2026-12-01', description: 'Fonts' });
  const rule = await made('/reminder-rules', { offsetDays: 45, active: true });
  const milestone = await made(`/projects/${ws.projectId}/milestones`, { name: 'Launch' });
  const cycle = await made('/cycles', { projectId: ws.projectId, name: 'Week 1', startDate: '2026-12-01', endDate: '2026-12-14' });
  const brand = await made('/content/brands', { projectId: ws.projectId, name: 'Lumen' });
  const account = await made(`/content/brands/${brand.id}/accounts`, { networkId: 'cnet_x', handle: '@lumen' });
  const item = await made('/content/items', { accountId: account.id, topic: 'Launch post', parts: [{ body: 'We are live.' }] });
  const idea = await made('/content/ideas', { brandId: brand.id, topic: 'Behind the scenes' });
  const skill = await made('/skills', { name: 'Weekly review', instruction: 'Sum up.' });
  const statuses = (await json(owner.get(`/projects/${ws.projectId}/task-statuses`))).data as { id: string; name: string; category: string }[];
  const done = statuses.find((s) => s.category === 'done')!;
  const task = await json(owner.get(`/tasks/${ws.taskId}`));
  const member = users.member!.userId;
  ids = { company: company.id, contact: contact.id, deal: deal.id, lead: lead.id, invoice: invoice.id, invoiceNumber: (await json(owner.get(`/invoices/${invoice.id}`))).number, brand: brand.id, item: item.id, page: page.id, ref: `AUT-${task.number}`, done: done.id, doneName: done.name, won: won.id, skill: skill.id };
  const p = ws.projectId;
  args = {
    create_custom_field: { entityType: 'companies', key: 'tier', label: 'Tier', type: 'text' }, update_custom_field: { fieldId: none, label: 'Tier' },
    create_project: { name: 'New site', key: 'NEW' }, update_project: { project: 'AUT', name: 'Renamed' }, set_project_rate: { project: 'AUT', hourlyRate: 50 },
    set_project_budget: { project: 'AUT', amount: 5000, currency: 'EUR' }, remove_project_budget: { project: 'AUT' },
    set_scope: { projectId: p, lines: [{ kind: 'included', text: 'Up to 5 pages' }], revisions: 2 }, create_client_request: { projectId: p, text: 'Add a blog' }, set_request_verdict: { requestId: none, basis: 'person', verdict: 'inside' },
    create_change_order: { project: 'AUT', description: 'Price page', price: 960, currency: 'EUR' },
    set_client_note: { project: 'AUT', note: 'The photos look great.' },
    set_person_rate: { project: 'AUT', userId: member, hourlyRate: 60 }, apply_rate_to_unbilled_time: { project: 'AUT' }, pin_project: { project: 'AUT' },
    update_code_review_settings: { projectId: p, instructions: 'Look at the tests.' }, request_pull_request_review: { projectId: p, number: 7 }, send_review_to_author: { reviewId: none },
    create_workflow_status: { project: 'AUT', name: 'Blocked', category: 'in_progress' }, update_workflow_status: { project: 'AUT', status: done.name, name: 'Shipped' },
    delete_workflow_status: { project: 'AUT', status: done.name, moveTasksTo: statuses[0]!.name },
    create_milestone: { project: 'AUT', name: 'Beta' }, update_milestone: { milestoneId: milestone.id, done: true },
    create_cycle: { project: 'AUT', name: 'Week 2', startDate: '2026-12-15', endDate: '2026-12-28' }, complete_cycle: { cycleId: cycle.id },
    add_project_resource: { project: 'AUT', kind: 'link', url: 'https://example.test', label: 'Docs' }, update_project_link: { resourceId: none, label: 'X' }, remove_project_resource: { resourceId: none },
    create_task: { projectId: p, title: 'Call Acme', text: 'Ask about the invoice.' }, update_task: { taskId: ws.taskId, text: 'Rewritten' },
    upsert_task: { project: 'AUT', key: 'k1', title: 'Keyed' }, update_task_status: { taskId: ws.taskId, statusId: done.id },
    assign_task: { taskId: ws.taskId, assigneeIds: [member] }, add_task_link: { taskId: ws.taskId, url: 'https://example.test/pr' },
    comment_on_task: { taskId: ids.ref, text: 'Is it on staging?', mentionUserIds: [member] }, ask_for_input: { task: ws.taskId, question: 'Ship it?', addressee: member },
    log_time: { taskId: ws.taskId, durationSeconds: 3600, note: 'Review' },
    upload_attachment: { filename: 'notes.txt', data: Buffer.from('hello').toString('base64'), mimeType: 'text/plain' }, rename_attachment: { id: none, filename: 'b.txt' },
    create_company: { name: 'Globex' }, update_company: { companyId: company.id, name: 'Acme Ltd' }, set_client_portal: { companyId: company.id, enabled: true }, renew_client_portal_link: { companyId: company.id },
    create_contact: { companyId: company.id, firstName: 'Bob' }, update_contact: { contactId: contact.id, firstName: 'Anna' },
    create_note: { companyId: company.id, text: 'Called.' }, update_note: { noteId: note.id, text: 'New' },
    create_lead: { companyId: company.id, title: 'Second site' }, update_lead: { leadId: lead.id, title: 'Renamed' }, convert_lead: { leadId: lead.id },
    create_deal: { companyId: company.id, title: 'Support', stageId: stage.id }, update_deal: { dealId: deal.id, amount: 900 }, move_deal: { dealId: deal.id, stageId: won.id },
    schedule_sales_activity: { leadId: lead.id, type: 'follow_up', dueAt: '2026-12-28T09:00:00Z', subject: 'Call' }, update_sales_activity: { activityId: none, subject: 'X' },
    complete_sales_activity: { activityId: none }, cancel_sales_activity: { activityId: none },
    save_sales_message_template: { name: 'Intro', activityType: 'outreach', body: 'Hello' }, save_sales_sequence: { name: 'Seq', steps: [{ activityType: 'outreach', delayDays: 0 }] }, manage_sales_sequence: { action: 'enroll', sequenceId: none, leadId: lead.id },
    create_kb_page: { spaceId: space.id, title: 'Policy', text: 'Text' }, update_kb_page: { pageId: page.id, text: 'New' },
    create_invoice_from_time: { companyId: company.id, from: '2026-12-01', to: '2026-12-31', projectIds: [p] }, create_invoice_from_project: { projectId: p, issueDate: '2026-12-01', dueDate: '2026-12-30' },
    send_invoice: { invoiceId: invoice.id }, mark_invoice_sent: { invoiceId: invoice.id }, record_payment: { invoiceId: invoice.id, amount: 10, currency: 'EUR', date: '2026-12-20' },
    create_invoice: { companyId: company.id, currency: 'EUR', issueDate: '2026-12-01', items: [{ description: 'Work', quantity: 1, unitPrice: 10 }] }, update_invoice: { invoiceId: invoice.id, notes: 'Thanks' },
    duplicate_invoice: { invoiceId: invoice.id }, cancel_invoice: { invoiceId: invoice.id }, delete_invoice: { invoiceId: invoice.id },
    send_invoice_reminder: { invoiceId: invoice.id, rev: 'r', expectedTo: 'billing@acme.test', expectedOwed: 100 },
    update_payment: { paymentId: payment.id, amount: 20 }, delete_payment: { paymentId: payment.id },
    create_credit_note: { invoiceId: invoice.id, amount: 5, reason: 'Late', date: '2026-12-20' }, delete_credit_note: { creditNoteId: credit.id },
    create_quote: { companyId: company.id, issueDate: '2026-12-01', items: [{ description: 'Work', quantity: 1, unitPrice: 10 }] }, update_quote: { quoteId: quote.id, notes: 'New' },
    send_quote: { quoteId: quote.id, to: 'billing@acme.test', message: 'Here it is.' }, mark_quote_sent: { quoteId: quote.id }, mark_quote_accepted: { quoteId: quote.id }, convert_quote_to_invoice: { quoteId: quote.id }, delete_quote: { quoteId: quote.id },
    create_recurring_invoice: { companyId: company.id, items: [{ description: 'Hosting', unitPrice: 10 }], frequency: 'monthly', nextIssueDate: '2027-01-01', currency: 'EUR' },
    update_recurring_invoice: { recurringInvoiceId: recurring.id, status: 'paused' }, delete_recurring_invoice: { recurringInvoiceId: recurring.id },
    create_expense: { amount: 12, currency: 'EUR', date: '2026-12-01', description: 'Fonts' }, update_expense: { expenseId: expense.id, amount: 13 }, delete_expense: { expenseId: expense.id },
    create_expense_category: { name: 'Travel' }, set_document_numbering: { document: 'invoice', pattern: 'INV-{seq}' }, set_reminder_rule: { ruleId: rule.id, active: false }, delete_reminder_rule: { ruleId: rule.id },
    request_leave: { leaveTypeId: none, fromDate: '2027-01-04', toDate: '2027-01-05' }, approve_leave: { requestId: none }, create_job_opening: { title: 'Designer' }, move_applicant: { applicantId: none, stageId: none },
    create_brand: { project: 'AUT', name: 'Second' }, update_brand: { brand: brand.id, name: 'Lumen Studio' }, delete_brand: { brand: brand.id },
    create_network: { kind: 'x', name: 'X 2' }, update_network: { network: 'cnet_x', charLimit: 200 }, add_brand_account: { brand: brand.id, network: 'cnet_x', handle: '@two' },
    update_brand_account: { account: account.id, handle: '@three' }, set_rubrics: { brand: brand.id, rubrics: [{ name: 'News' }] },
    create_content: { brand: brand.id, account: '@lumen', topic: 'New post', parts: ['Hello'] }, update_content: { id: item.id, version: item.version, parts: ['Changed'] },
    upsert_content: { key: 'c1', account: '@lumen', parts: ['Keyed'] }, submit_for_review: { id: item.id, version: item.version },
    mark_published: { id: item.id, url: 'https://x.test/1', snapshotHash: 'x' }, duplicate_content: { id: item.id, account: '@lumen' }, approve_content: { items: [{ id: item.id, version: item.version }] },
    return_content: { id: item.id, version: item.version, reason: 'Tone' }, pause_content: { id: item.id, version: item.version }, comment_on_content: { id: item.id, text: 'Nice' }, delete_content: { id: item.id },
    create_idea: { brand: brand.id, topic: 'Team day' }, update_idea: { id: idea.id, version: idea.version, topic: 'X' }, delete_idea: { id: idea.id, version: idea.version }, idea_to_content: { id: idea.id, version: idea.version, account: '@lumen' },
    connect_channel: { account: account.id, channel: '@lumen', botToken: '123456:dry-run-bot-token' }, disconnect_channel: { account: account.id }, publish_content_now: { id: item.id, snapshotHash: 'x' },
    settle_content_delivery: { id: item.id, outcome: 'missing', attempt: none }, create_review_link: { publications: [item.id] }, revoke_review_link: { id: none },
    link_content_to_lead: { id: item.id, leadId: lead.id }, log_lead_reply: { leadId: lead.id, channel: 'email', text: 'Yes' },
    upload_asset: { filename: 'a.png', data: Buffer.from('png').toString('base64'), brand: brand.id }, update_asset: { id: none, version: 1, title: 'X' }, reject_asset_version: { assetVersionId: none, reason: 'Blurry' }, delete_asset: { id: none },
    attach_asset_to_content: { id: item.id, version: item.version, asset: none }, detach_asset_from_content: { id: item.id, version: item.version, assetVersionId: none },
    edit_suggestion: { suggestionId: none, edits: {} }, accept_suggestion: { suggestionId: none, action: 'a', rev: 'r' }, snooze_suggestion: { suggestionId: none, until: 'tomorrow' }, dismiss_suggestion: { suggestionId: none },
    reopen_suggestion: { suggestionId: none }, update_suggestion_settings: { scope: 'mine', enabled: false },
    create_skill: { name: 'New one', instruction: 'Do it.' }, update_skill: { skillId: skill.id, instruction: 'X' }, delete_skill: { skillId: skill.id },
    create_automation: { name: 'New one', instruction: 'Look.', schedule: { kind: 'interval', minutes: 60 } }, update_automation: { automationId: none, enabled: true }, delete_automation: { automationId: none },
    run_automation: { automationId: none }, try_automation: { automationId: none }, stop_automation_trial: { trialId: none },
  };
}

const WRITES = mcpToolsOfKind('write', 'destructive') as McpWriteToolName[];
/** What a run of an automation is refused, dry or real. */
const AUTOMATION: readonly string[] = MCP_AUTOMATION_TOOLS;

beforeAll(async () => {
  await resetDb();
  workDir = await mkdtemp(join(tmpdir(), 'ordi-dry-run-'));
  env.agentWorkDir = workDir;
  users = await seedRolesAndUsers();
  ws = await setupWorkspace(users, 'AUT');
  await addCredential(users, { label: 'Primary', secret: 'sk-ant-dry-run-primary-key', slot: 'primary' });
  setGitRunner(async () => ({ stdout: '', stderr: '' }));
  expect((await as('owner').patch('/assistant/settings', { enabled: true })).status).toBe(200);
  upstream = await startTestMcpServer({ bearer: 'upstream-secret-abc' });
  const connector = await made('/mcp-connectors/custom', { name: 'Tracker', url: upstream.url, authMode: 'bearer', bearer: 'upstream-secret-abc' });
  agent = await createAgent(users, { name: 'Pipeline Bot', connectorIds: [connector.id] });
  await addProjectMember(users, ws.projectId, agent.id);
  http = serve({ fetch: app.fetch, port: 0 });
  await new Promise<void>((resolve) => (http.listening ? resolve() : http.once('listening', () => resolve())));
  env.port = (http.address() as AddressInfo).port;
  await fixtures();
  await drainOutbox();
});

afterEach(async () => {
  restore?.();
  restore = null;
  vi.restoreAllMocks();
  await getDb().db.update(agentRuns).set({ status: 'cancelled' }).where(inArray(agentRuns.status, ['queued', 'claimed', 'running', 'waiting_quota']));
  await getDb().db.update(agentAutomations).set({ enabled: false });
  await drainOutbox();
});

afterAll(async () => {
  env.port = saved.port;
  env.agentWorkDir = saved.workDir;
  await upstream.close();
  await new Promise<void>((resolve) => http.close(() => resolve()));
  await rm(workDir, { recursive: true, force: true });
});

describe('a dry run changes nothing', () => {
  it.each([
    ['a personal automation, every tool called directly', 'direct', 'me'],
    ['a team agent that never asks, every tool through tool_call', 'tool_call', 'agent'],
  ] as const)('%s: each call is recorded and no table differs', async (_name, how, runAs) => {
    if (runAs === 'agent') expect((await as('owner').patch(`/agents/${agent.id}`, { confirmIrreversible: false, version: (await json(as('owner').get(`/agents/${agent.id}`))).version })).status).toBe(200);
    expect(Object.keys(args).sort()).toEqual([...WRITES].sort());
    const outside: string[] = [];
    const real = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (!['localhost', '127.0.0.1'].includes(url.hostname)) outside.push(url.href);
      return real(input, init);
    });
    const answers = new Map<string, any>();
    const refused: string[] = [];
    playing(async (_input, mcp, connect) => {
      const client = how === 'direct' ? mcp : await connect('ordi', { tools: 'on-demand' });
      for (const name of WRITES) {
        const res = how === 'direct' ? await call(client, name, args[name]) : await call(client, 'tool_call', { name, arguments: args[name] });
        if (res.isError) refused.push(`${name}: ${textOf(res)}`);
        else answers.set(name, JSON.parse(textOf(res)));
      }
      return report('Done.');
    });
    const before = await everything();
    const view = await tried('owner', { draft: { ...DRAFT, runAs, agentUserId: runAs === 'agent' ? agent.id : null } });
    await drainOutbox();
    expect(refused).toEqual([]);
    expect(await everything()).toEqual(before);
    expect(outside).toEqual([]);
    for (const [i, name] of WRITES.entries()) expect(answers.get(name), name).toMatchObject({ dryRun: true, ...(AUTOMATION.includes(name) ? { refused: true } : { placeholder: `dry-run-${i + 1}` }) });
    // What a real run may not do is said to be refused, and never to wait for somebody.
    expect(view.calls.filter((c) => AUTOMATION.includes(c.tool)).map((c) => c.approval)).toEqual(WRITES.filter((n) => AUTOMATION.includes(n)).map(() => 'never'));
    expect(view.calls.filter((c) => c.refused).map((c) => c.tool)).toEqual(WRITES.filter((n) => AUTOMATION.includes(n)));
    expect(view.calls.map((c) => c.tool)).toEqual(WRITES);
    expect(view).toMatchObject({ status: 'succeeded', summary: 'Done.', wouldReport: true });
    // Whose approval a real run would wait for is the identity's: a person's always, this agent's never.
    expect(view.calls.find((c) => c.tool === 'send_invoice')!.approval).toBe(runAs === 'me' ? 'always' : 'never');
    expect(answers.get('send_invoice').proposed).toBe(runAs === 'me' ? true : undefined);
  }, 120_000);

  it('the comparison sees a write: the same comment from Run now is there', async () => {
    const before = await everything();
    playing(async (_i, mcp) => { await call(mcp, 'comment_on_task', args.comment_on_task); return report('Asked.'); });
    const { id } = await made('/automations', { ...DRAFT, name: 'Real' });
    const { runId } = await made(`/automations/${id}/run`, {});
    await execute(runId);
    const after = await everything();
    const changed = Object.keys(after).filter((t) => after[t] !== before[t]);
    expect(changed).toEqual(expect.arrayContaining(['comments', 'activity_log', 'events']));
  });

  it('reading runs, on the data of the moment, and changes nothing either', async () => {
    const reads = mcpToolsOfKind('read');
    const given: Partial<Record<McpToolName, Record<string, unknown>>> = {
      search: { query: 'Acme' }, get_task: { taskId: ws.taskId }, get_company: { companyId: ids.company }, get_company_overview: { companyId: ids.company }, list_contacts: { companyId: ids.company },
      get_contact: { contactId: ids.contact }, get_deal: { dealId: ids.deal }, get_lead: { leadId: ids.lead }, get_brand: { brand: ids.brand }, get_content: { id: ids.item }, get_kb_page: { pageId: ids.page }, get_skill: { skillId: ids.skill },
      get_project_schema: { project: 'AUT' }, get_project_status: { projectId: ws.projectId }, list_tasks: { projectId: ws.projectId }, list_project_resources: { project: 'AUT' }, list_project_secrets: { project: 'AUT' },
      find_kb_page: { title: 'Onboarding' }, list_lead_touches: { leadId: ids.lead }, get_rubric_balance: { brand: ids.brand }, get_project_rates: { project: 'AUT' }, list_sales_activities: { leadId: ids.lead },
    };
    const worked: string[] = [];
    playing(async (_i, mcp) => {
      const brand = JSON.parse(textOf(await call(mcp, 'get_brand', { brand: ids.brand })));
      given.get_writing_brief = { action: 'draft', account_id: brand.accounts[0].id, about: 'The launch' };
      for (const name of reads) if (!(await call(mcp, name, given[name] ?? {}).catch(() => ({ isError: true }))).isError) worked.push(name);
      return report('Read.', true);
    });
    const before = await everything();
    const view = await tried('owner', { draft: DRAFT });
    await drainOutbox();
    expect(await everything()).toEqual(before);
    expect(view.calls).toEqual([]);
    // Enough of them answered to mean something, the one that is a POST among them.
    expect(worked).toEqual(expect.arrayContaining(['get_task', 'get_company', 'get_deal', 'get_content', 'get_writing_brief', 'list_skills', 'search']));
    expect(worked.length).toBeGreaterThan(35);
    // It found nothing: under "when there is something to report" that report would not arrive.
    expect(view.wouldReport).toBe(false);
  }, 60_000);

  it('a tool wrongly marked a read still writes nothing', async () => {
    const meta = (MCP_TOOLS as unknown as Record<string, { kind: McpToolMeta['kind'] }>);
    const kinds = Object.fromEntries(WRITES.map((n) => [n, meta[n]!.kind]));
    try {
      for (const name of WRITES) meta[name]!.kind = 'read';
      const wrote: string[] = [];
      playing(async (_i, mcp) => {
        for (const name of WRITES) {
          const res = await call(mcp, name, args[name]).catch((e) => ({ isError: true, content: [{ text: String(e) }] }));
          if (!res.isError && !/not_found|skipped/.test(textOf(res))) wrote.push(name);
        }
        return report('Tried.');
      });
      const before = await everything();
      const view = await tried('owner', { draft: DRAFT });
      expect(await everything()).toEqual(before);
      expect(view.calls).toEqual([]);
      expect(wrote).toEqual([]);
    } finally { for (const name of WRITES) meta[name]!.kind = kinds[name]!; }
  }, 120_000);
});

describe('its token', () => {
  /** The owner's token of a dry run, held to nothing else: what is refused is refused for the dry run. */
  async function token(dryRun: boolean, confirmPolicy = 'none'): Promise<string> {
    const raw = `ordi_${generateToken(24)}`;
    const scopes = ((await getDb().db.select({ p: schema.rolePermissions.permission }).from(schema.rolePermissions)
      .innerJoin(schema.users, eq(schema.users.roleId, schema.rolePermissions.roleId)).where(eq(schema.users.id, users.owner!.userId)))).map((r) => r.p);
    await getDb().db.insert(apiTokens).values({ id: ulid(), userId: users.owner!.userId, name: 't', hash: sha256(raw), prefix: raw.slice(0, 12), scopes, dryRun, confirmPolicy, purpose: 'assistant' });
    return raw;
  }
  const send = (raw: string, method: string, path: string, body = '{}') => app.request(path, {
    method, headers: { authorization: `Bearer ${raw}`, 'content-type': 'application/json', ...mcpInternalHeaders() }, ...(method === 'GET' ? {} : { body }),
  });

  it('is refused by every write route there is but the two that only read', async () => {
    const raw = await token(true);
    // These take no person's token at all: they check their own credentials, or none.
    const elsewhere = ['/api/v1/oauth/', '/api/v1/mcp', '/api/v1/agent-worker/', '/api/v1/messengers/telegram/webhook', '/api/v1/integrations/slack/events', '/api/v1/integrations/slack/interactivity'];
    const open = new Set(publicRoutes().routes.flatMap((r) => [`${r.method} ${r.path}`, `${r.method} /api/v1${r.path}`]));
    const routes = [...new Set(app.routes.filter((r) => !['GET', 'ALL'].includes(r.method)).map((r) => `${r.method} ${r.path}`))]
      .filter((r) => !open.has(r) && !elsewhere.some((p) => r.split(' ')[1]!.startsWith(p)));
    expect(routes.length).toBeGreaterThan(300);
    const before = await everything();
    const passed: string[] = [];
    for (const route of routes) {
      const [method, path] = route.split(' ') as [string, string];
      const res = await send(raw, method, path.replace(/:\w+(\{[^}]*\})?/g, ids.company!));
      if (res.status !== 403 || !/dry run/.test(await res.text())) passed.push(route);
    }
    expect(passed.sort()).toEqual(['POST /api/v1/automations/matching-events', 'POST /api/v1/content/writing-brief']);
    expect(await everything()).toEqual(before);
  }, 120_000);

  it('reads what its person reads; the same writes from a token of theirs that is no dry run\'s go through', async () => {
    const dry = await token(true);
    const real = await token(false);
    expect((await send(dry, 'GET', `/api/v1/companies/${ids.company}`)).status).toBe(200);
    const body = JSON.stringify({ name: 'By REST', status: 'active' });
    expect((await send(dry, 'POST', '/api/v1/companies', body)).status).toBe(403);
    expect((await send(real, 'POST', '/api/v1/companies', body)).status).toBe(201);
    // Spelled otherwise, it is no writing brief.
    for (const path of ['/api/v1/content/writing-brief/', '/api/v1/content/items?x=/content/writing-brief']) expect((await send(dry, 'POST', path)).status, path).not.toBe(200);
  });

  it('as a run holds it, works through ordi\'s MCP server alone and ends with the run', async () => {
    let raw = '';
    playing(async (input) => {
      raw = (input.mcpServers.ordi as { headers: Record<string, string> }).headers.Authorization!.slice(7);
      const direct = (method: string, path: string) => app.request(path, { method, headers: { authorization: `Bearer ${raw}`, 'content-type': 'application/json' }, ...(method === 'GET' ? {} : { body: '{"text":"x"}' }) });
      expect((await direct('GET', '/api/v1/companies')).status).toBe(403);
      expect((await direct('POST', `/api/v1/tasks/${ws.taskId}/comments`)).status).toBe(403);
      return report('Done.');
    });
    await tried('owner', { draft: DRAFT });
    const [row] = await getDb().db.select().from(apiTokens).where(eq(apiTokens.hash, sha256(raw)));
    expect(row).toMatchObject({ dryRun: true, confirmPolicy: 'irreversible' });
    expect(row!.revokedAt).not.toBeNull();
  });
});

describe('a connector\'s tool', () => {
  it('runs only when the connector marks it read-only; any other is recorded, listed first or not', async () => {
    const answers: string[] = [];
    playing(async (_i, _mcp, connect) => {
      const tracker = await connect('tracker');
      answers.push(textOf(await call(tracker, 'boom', {})), textOf(await call(tracker, 'echo', { text: 'hi' })), textOf(await call(tracker, 'no_such_tool', { a: 1 })));
      return report('Done.');
    });
    const before = upstream.calls.length;
    const view = await tried('owner', { draft: { ...DRAFT, runAs: 'agent', agentUserId: agent.id } });
    const called = upstream.calls.slice(before).map((c) => c.body as { method?: string; params?: { name?: string } }).filter((b) => b?.method === 'tools/call').map((b) => b.params!.name);
    expect(called).toEqual(['echo']);
    expect(JSON.parse(answers[0]!)).toMatchObject({ dryRun: true });
    expect(answers[1]).toBe('echo:hi');
    expect(view.calls.map((c) => [c.connector, c.tool, c.target, c.arguments])).toEqual([['tracker', 'boom', null, {}], ['tracker', 'no_such_tool', null, { a: 1 }]]);
  });
});

describe('what the person sees', () => {
  it('what it would do, by the records\' names and in order, beside the report', async () => {
    playing(async (_i, mcp) => {
      const t = JSON.parse(textOf(await call(mcp, 'create_task', args.create_task)));
      await call(mcp, 'comment_on_task', { taskId: t.placeholder, text: 'Started' });
      await call(mcp, 'comment_on_task', args.comment_on_task);
      await call(mcp, 'send_invoice', args.send_invoice);
      await call(mcp, 'move_deal', args.move_deal);
      await call(mcp, 'assign_task', args.assign_task);
      await call(mcp, 'assign_task', { taskId: ws.taskId, addAssigneeIds: args.assign_task.assigneeIds, removeAssigneeIds: [users.owner!.userId] });
      await call(mcp, 'update_company', { companyId: ulid(), name: 'Nobody' });
      return report('Asked about the task.');
    });
    const { calls, summary } = await tried('owner', { draft: DRAFT });
    expect(summary).toBe('Asked about the task.');
    expect(calls.map((c) => [c.tool, c.target?.label, c.target?.context, c.becomes, c.text, c.approval])).toEqual([
      ['create_task', 'Call Acme', 'Project AUT', null, 'Ask about the invoice.', 'never'],
      ['comment_on_task', 'Call Acme', 'Project AUT', null, 'Started', 'never'],
      ['comment_on_task', `${ids.ref} Fix the flaky login test`, 'Project AUT', null, 'Is it on staging?', 'never'],
      ['send_invoice', ids.invoiceNumber, 'Acme', null, null, 'always'],
      ['move_deal', 'Site rebuild', 'Acme', 'Won', null, 'never'],
      ['assign_task', `${ids.ref} Fix the flaky login test`, 'Project AUT', 'Member', null, 'never'],
      ['assign_task', `${ids.ref} Fix the flaky login test`, 'Project AUT', '+Member, −Owner', null, 'never'],
      ['update_company', null, null, null, null, 'never'],
    ]);
    expect(calls[2]!.target!.link).toBe(`/projects/${ws.projectId}/tasks/${ws.taskId}`);
    // Not there: said so, with what it was called with, since the run was their own.
    expect(calls[7]!.arguments).toMatchObject({ name: 'Nobody' });
  });

  it('of a team agent\'s calls, only what they may read themselves, whatever the call leaves out', async () => {
    const rows = WRITES.map((tool, i) => ({ id: ulid(), seq: i + 1, tool, connector: null, arguments: { ...args[tool], reason: 'SECRET', text: 'SECRET' }, approval: 'never' }));
    const reader = await agentActor(users.owner!.userId);
    const all = await describeCalls(reader, rows, false);
    // The records there are read by name; the ids made up for this test name nothing, so those stay closed.
    expect(all.filter((c) => c.arguments).length).toBeGreaterThan(105);
    // What a client asked for is the team's: a guest reads none of it, though they open the project and its scope.
    const [request] = await getDb().db.insert(schema.clientRequests).values({ projectId: ws.projectId, source: 'manual', sourceId: ulid(), title: 'Add a blog', text: 'Please' }).returning();
    const about = [{ tool: 'create_client_request', arguments: args.create_client_request }, { tool: 'set_request_verdict', arguments: { requestId: request!.id, basis: 'person', verdict: 'outside', reason: 'SECRET' } }, { tool: 'set_scope', arguments: args.set_scope }]
      .map((r, i) => ({ id: ulid(), seq: i + 1, connector: null, approval: 'never', ...r }));
    await getDb().db.insert(schema.projectMembers).values({ projectId: ws.projectId, userId: users.member!.userId, role: 'member' }).onConflictDoNothing();
    const guest: Actor = { ...await agentActor(users.member!.userId), access: await buildAccessContext(users.member!.userId, new Set(['agents.manage']), false, 'user') };
    expect((await describeCalls(reader, about, false)).map((c) => c.target?.label)).toEqual(['Project AUT', 'Add a blog', 'Project AUT']);
    expect((await describeCalls(guest, about, false)).map((c) => [c.target?.label ?? null, c.text, !!c.arguments])).toEqual([[null, null, false], [null, null, false], ['Project AUT', null, true]]);
    // Somebody in no project, with no part of the workspace to read. Made afresh: a request's actor carries what it has already looked up.
    const none: Actor = { ...await agentActor(users.sales!.userId), access: await buildAccessContext(users.sales!.userId, new Set(['agents.manage']), false, 'user') };
    // What is nobody's record: the workspace's own vocabulary and settings, and what is for whoever manages agents.
    const open = ['create_custom_field', 'update_custom_field', 'update_suggestion_settings', 'create_skill', 'create_automation', 'stop_automation_trial'].sort();
    const seen = await describeCalls(none, rows, false);
    expect(seen.filter((c) => c.arguments).map((c) => c.tool).sort()).toEqual(open);
    expect(seen.filter((c) => c.text || c.becomes || c.target?.label).map((c) => c.tool).sort()).toEqual(open);

    // A call that builds on one they may not read, a brand by its name, and one that names no record.
    const chain = [
      { id: '1', seq: 1, tool: 'create_task', connector: null, arguments: args.create_task, approval: 'never' },
      { id: '2', seq: 2, tool: 'comment_on_task', connector: null, arguments: { taskId: 'dry-run-1', text: 'SECRET' }, approval: 'never' },
      { id: '3', seq: 3, tool: 'update_brand', connector: null, arguments: { brand: 'Lumen', name: 'SECRET' }, approval: 'never' },
      { id: '4', seq: 4, tool: 'a_newer_tool', connector: null, arguments: { text: 'SECRET' }, approval: 'never' },
    ];
    expect((await describeCalls(none, chain, false)).map((c) => [c.target, c.text, c.arguments])).toEqual(chain.map(() => [{ label: null, context: null, link: null }, null, null]));
    expect((await describeCalls(reader, chain, false)).map((c) => c.target?.label)).toEqual(['Call Acme', 'Call Acme', 'Lumen', null]);
  });

  it('money and deals only with their own permission, however well they know the client or the project', async () => {
    const rows = [...WRITES.map((tool) => ({ tool, arguments: args[tool] })),
      // The same tools about a deal, a project with a budget in money, and a file for a kind of record there is not.
      { tool: 'create_project', arguments: { name: 'SECRET', key: 'SEC', dealId: ids.deal, companyId: ids.company } }, { tool: 'manage_sales_sequence', arguments: { action: 'enroll', dealId: ids.deal, contactId: ids.contact } },
      { tool: 'create_project', arguments: { name: 'SECRET', key: 'SEC', companyId: ids.company, budget: { amount: 900, currency: 'EUR' } } },
      { tool: 'create_note', arguments: { dealId: ids.deal, text: 'SECRET' } }, { tool: 'schedule_sales_activity', arguments: { dealId: ids.deal, type: 'call', subject: 'SECRET' } },
      { tool: 'upload_attachment', arguments: { filename: 'SECRET.pdf', entityType: 'constructor', entityId: ids.company } },
    ].map((r, i) => ({ id: ulid(), seq: i + 1, connector: null, approval: 'never', ...r }));
    const reads = async (without: RegExp) => {
      const all = await agentActor(users.owner!.userId);
      const permissions = new Set([...all.access.permissions].filter((p) => !without.test(p)));
      const reader: Actor = { ...await agentActor(users.sales!.userId), access: await buildAccessContext(users.sales!.userId, permissions, false, 'user') };
      return new Set((await describeCalls(reader, rows, false)).filter((c) => c.arguments || c.text || c.becomes || c.target?.label).map((c) => c.seq));
    };
    const everythingRead = await reads(/^$/);
    const withoutMoney = await reads(/^(finance|deals)\.|^time\.read_all$|^projects\.write$/);
    const closed = rows.filter((r) => everythingRead.has(r.seq) && !withoutMoney.has(r.seq)).map((r) => (r.seq > WRITES.length ? `${r.tool} with money` : r.tool));
    const money = /invoice|quote|payment|expense|credit_note|numbering|reminder_rule|_rate(_|$)|set_project_budget|change_order|client_portal|deal|log_time|convert_lead/;
    expect(closed.sort()).toEqual([
      ...WRITES.filter((t) => money.test(t)), 'create_project with money', 'create_project with money', 'manage_sales_sequence with money', 'create_note with money', 'schedule_sales_activity with money',
    ].sort());
    expect(everythingRead.has(rows.length)).toBe(false);
    // Each on its own: finance opens no deal, a deal no invoice, and an address needs the right to send.
    const seen = async (without: RegExp) => { const s = await reads(without); return new Set(rows.filter((r) => s.has(r.seq)).map((r) => r.tool)); };
    const noDeals = await seen(/^deals\./);
    expect(['create_quote', 'create_invoice', 'send_quote'].map((t) => noDeals.has(t as never))).toEqual([true, true, true]);
    expect(['create_deal', 'move_deal', 'convert_lead'].map((t) => noDeals.has(t as never))).toEqual([false, false, false]);
    const noSend = await seen(/^finance\.send$/);
    expect(['send_quote', 'send_invoice_reminder', 'update_quote'].map((t) => noSend.has(t as never))).toEqual([false, false, true]);
    // A project's own admin reads its rates without time.read_all, as GET /time/rates has it.
    const admin: Actor = { ...await agentActor(users.owner!.userId), access: await buildAccessContext(users.owner!.userId, new Set(['projects.read', 'agents.manage']), false, 'user') };
    const rates = rows.filter((r) => r.tool === 'set_project_rate' || r.tool === 'set_person_rate');
    expect((await describeCalls(admin, rates, false)).map((c) => !!c.arguments)).toEqual([true, true]);
  });

  it('never the content of a file, or a secret the run holds', async () => {
    playing(async (_i, mcp) => {
      await call(mcp, 'upload_attachment', { filename: 'big.txt', data: 'A'.repeat(60_000) });
      await call(mcp, 'comment_on_task', { ...args.comment_on_task, text: 'key sk-ant-dry-run-primary-key' });
      await call(mcp, 'connect_channel', args.connect_channel);
      return report('Done.');
    });
    const { calls } = await tried('owner', { draft: DRAFT });
    expect((calls[0]!.arguments!.data as string).length).toBeLessThan(9_000);
    expect(JSON.stringify(calls)).not.toContain('sk-ant-dry-run-primary-key');
    expect(calls[2]!.arguments).toMatchObject({ channel: '@lumen' });
    expect(JSON.stringify(calls)).not.toContain('dry-run-bot-token');
  });

  it('is theirs alone, from a signed-in session; a team agent\'s, only while they manage agents', async () => {
    playing(async () => report('Private.'));
    const mine = await tried('member', { draft: DRAFT });
    expect((await as('owner').get(`/automations/dry-runs/${mine.id}`)).status).toBe(404);
    expect((await as('owner').post(`/automations/dry-runs/${mine.id}/stop`)).status).toBe(404);
    expect((await as('member').post('/automations/dry-runs', { draft: { ...DRAFT, runAs: 'agent', agentUserId: agent.id } })).status).toBe(403);
    const made = await json(as('member').post('/automations', DRAFT));
    expect((await as('owner').post('/automations/dry-runs', { automationId: made.id })).status).toBe(404);
    const minted = await json(as('member').post('/auth/tokens', { name: 'cli', scopes: ['assistant.use'] }));
    expect((await app.request('/api/v1/automations/dry-runs', { method: 'POST', headers: { authorization: `Bearer ${minted.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ draft: DRAFT }) })).status).toBe(403);
  });
});

describe('the automation it tries', () => {
  it('saved: with the form\'s changes or as it is, as whoever it runs as, and with nothing left on it', async () => {
    const team = await made('/automations', { ...DRAFT, name: 'Team one', instruction: 'Saved text.', runAs: 'agent', agentUserId: agent.id });
    const seen = playing(async () => report('Done.'));
    expect((await json(as('owner').get(`/automations/${team.id}/dry-run`))).data).toBeNull();
    const asSaved = await tried('owner', { automationId: team.id });
    // Who it runs as is the automation's own, whatever the form says.
    const edited = await tried('owner', { automationId: team.id, draft: { ...DRAFT, instruction: 'Edited text.' } });
    expect(seen.map((s) => s.prompt.split('\n').at(-1))).toEqual(['Saved text.', 'Edited text.']);
    for (const s of seen) expect(s.systemAppend).toMatch(/You are Pipeline Bot[\s\S]*This is a dry run/);
    // Told it as its schedule would have.
    expect(seen[0]!.prompt).toContain('Started by: the schedule');
    const runs = await getDb().db.select().from(agentRuns).where(inArray(agentRuns.id, [asSaved.id, edited.id]));
    expect(runs.map((r) => r.agentUserId)).toEqual([agent.id, agent.id]);
    for (const r of runs) expect(r.automationId).not.toBe(team.id);

    const after = await json(as('owner').get(`/automations/${team.id}`));
    expect(after).toEqual(team);
    expect((await json(as('owner').get(`/automations/${team.id}/runs`))).data).toEqual([]);
    expect((await as('owner').get(`/automations/${team.id}/runs/${edited.id}`)).status).toBe(404);
    expect(JSON.stringify(await json(as('owner').get('/inbox')))).not.toContain(edited.id);
    // To come back to: the one of the automation as it is saved, not of changes that were tried and dropped.
    const latest = async () => (await json(as('owner').get(`/automations/${team.id}/dry-run`))).data as AutomationDryRunView;
    expect(await latest()).toMatchObject({ id: asSaved.id, automationId: team.id, name: 'Team one', tried: { instruction: 'Saved text.', agentUserId: agent.id, eventId: null } });
    expect((await as('owner').patch(`/automations/${team.id}`, { instruction: 'Edited text.', version: team.version })).status).toBe(200);
    expect((await latest()).id).toBe(edited.id);
    // Of no version tried: the last there is, which says itself what it was of.
    expect((await as('owner').patch(`/automations/${team.id}`, { instruction: 'A third text.', version: team.version + 1 })).status).toBe(200);
    expect(await latest()).toMatchObject({ id: edited.id, tried: { instruction: 'Edited text.' } });
  });

  it('started afresh after a crash, lists its calls once; resumed, it keeps them', async () => {
    const { id } = await json(as('owner').post('/automations/dry-runs', { draft: DRAFT }));
    const attempts: [session: string, crash: boolean][] = [['first', true], ['second', true], ['second', false]];
    for (const [session, crash] of attempts) {
      playing(async (input, mcp) => {
        await input.onEvent?.({ type: 'init', sessionId: session, model: 'm', mcpServers: [] });
        await call(mcp, 'comment_on_task', args.comment_on_task);
        return { ...report('Done.'), sessionId: session };
      });
      // The worker dies: the run goes back to the queue as it stands (requeueStaleRuns).
      if (crash) {
        await execute(id);
        await getDb().db.update(agentRuns).set({ status: 'queued', workerId: null, tokenId: null, finishedAt: null }).where(eq(agentRuns.id, id));
      } else await execute(id);
      restore?.();
      restore = null;
      const { calls } = await json(as('owner').get(`/automations/dry-runs/${id}`));
      expect(calls.map((c: { seq: number }) => c.seq), session).toEqual(crash ? [1] : [1, 2]);
    }
  });

  it('counts towards the month\'s limit, and does not start past it, or beside another', async () => {
    playing(async () => report('Done.'));
    await tried('sales', { draft: DRAFT });
    expect((await as('owner').patch('/assistant/settings', { monthlyTurnLimit: 2 })).status).toBe(200);
    try {
      const { id } = await json(as('sales').post('/automations/dry-runs', { draft: DRAFT }));
      const busy = await as('sales').post('/automations/dry-runs', { draft: DRAFT });
      expect(busy.status).toBe(422);
      expect((await json(busy)).error.details).toMatchObject({ reason: 'busy', runId: id });
      await execute(id);
      const over = await as('sales').post('/automations/dry-runs', { draft: DRAFT });
      expect(over.status).toBe(422);
      expect((await json(over)).error.details).toMatchObject({ skip: 'turn_limit' });
    } finally { await as('owner').patch('/assistant/settings', { monthlyTurnLimit: null }); }
  });

  it('two presses at once are one run, and one waiting can be stopped', async () => {
    const both = await Promise.all([1, 2].map(() => as('manager').post('/automations/dry-runs', { draft: DRAFT })));
    expect(both.map((r) => r.status).sort()).toEqual([201, 422]);
    const { id } = await json(both.find((r) => r.status === 201)!);
    expect(await json(as('manager').post(`/automations/dry-runs/${id}/stop`))).toMatchObject({ status: 'cancelled' });
    expect((await as('manager').post('/automations/dry-runs', { draft: DRAFT })).status).toBe(201);
  });

  it('refuses what saving would: no agent, a disabled one, placeholders its trigger has not', async () => {
    expect((await as('owner').post('/automations/dry-runs', {})).status).toBe(400);
    expect((await as('owner').post('/automations/dry-runs', { draft: { ...DRAFT, runAs: 'agent' } })).status).toBe(400);
    expect((await as('owner').post('/automations/dry-runs', { draft: { ...DRAFT, instruction: 'About {{event.ref}}' } })).status).toBe(400);
    const off = await createAgent(users, { name: 'Off Bot' });
    await getDb().db.update(schema.agentProfiles).set({ enabled: false }).where(eq(schema.agentProfiles.userId, off.id));
    const res = await as('owner').post('/automations/dry-runs', { draft: { ...DRAFT, runAs: 'agent', agentUserId: off.id } });
    expect((await json(res)).error.details).toMatchObject({ stop: 'agent_disabled' });
    // Not named yet, a date that has passed: neither is a reason not to try it.
    expect((await as('owner').post('/automations/dry-runs', { draft: { ...DRAFT, name: '', schedule: { kind: 'once', date: '2020-01-01', time: '09:00' } } })).status).toBe(201);
  });
});

describe('an event automation', () => {
  const onTask = (projectId?: string) => ({ ...DRAFT, instruction: 'Look at {{event.ref}}.', schedule: undefined, event: { type: 'task.created', filters: projectId ? { projectId } : {} } });

  it('is tried with its latest matching event, or the one picked, which starts nothing else', async () => {
    const [first, second] = [await made('/tasks', { projectId: ws.projectId, title: 'First' }), await made('/tasks', { projectId: ws.projectId, title: 'Second' })];
    await drainOutbox();
    const list = (await json(as('owner').post('/automations/matching-events', { event: onTask(ws.projectId).event }))).data;
    expect(list.slice(0, 2).map((e: { label: string }) => e.label)).toEqual([`AUT-${second.number} Second`, `AUT-${first.number} First`]);
    expect(list[0].actorName).toBe('Owner');
    // Another automation listens for comments: the dry run's comment does not wake it.
    await made('/automations', { ...DRAFT, name: 'Listener', schedule: undefined, event: { type: 'comment.created', filters: {} } });
    const seen = playing(async (_i, mcp) => { await call(mcp, 'comment_on_task', args.comment_on_task); return report('Done.'); });
    await tried('owner', { draft: onTask(ws.projectId) });
    await tried('owner', { draft: onTask(ws.projectId), eventId: list[1].id });
    expect(seen.map((s) => s.prompt.split('\n').at(-1))).toEqual([`Look at AUT-${second.number}.`, `Look at AUT-${first.number}.`]);
    expect(seen[1]!.prompt).toContain('Started by: an event in the workspace, caused by Owner');
    await drainOutbox();
    expect(await getDb().db.select().from(agentRuns).where(and(eq(agentRuns.trigger, 'event'), sql`${agentRuns.dryRun} is null`))).toEqual([]);
  });

  it('only with one that would have started it: heard by whoever it runs as, and by the person', async () => {
    const type = await made('/project-types', { name: 'Private type', revenueSource: 'none' });
    const closed = await made('/projects', { name: 'Closed', key: 'CLS', projectTypeId: type.id, visibility: 'private' });
    await made('/tasks', { projectId: closed.id, title: 'Hidden' });
    await drainOutbox();
    const [ev] = await getDb().db.select().from(events).where(eq(events.type, 'task.created')).orderBy(desc(events.occurredAt)).limit(1);
    // The member cannot open the project, nor can the agent.
    for (const [key, who] of [['member', {}], ['owner', { runAs: 'agent', agentUserId: agent.id }]] as const) {
      const event = onTask(closed.id).event;
      expect((await json(as(key).post('/automations/matching-events', { event, ...who }))).data, key).toEqual([]);
      expect((await as(key).post('/automations/dry-runs', { draft: { ...onTask(closed.id), ...who }, eventId: ev!.id })).status, key).toBe(404);
      const none = await as(key).post('/automations/dry-runs', { draft: { ...onTask(closed.id), ...who } });
      expect((await json(none)).error.details, key).toMatchObject({ reason: 'no_event' });
    }
    expect((await json(as('owner').post('/automations/matching-events', { event: onTask(closed.id).event }))).data).toHaveLength(1);
    // One they may hear of is found behind any number they may not, and tried when none is picked.
    const [visible] = await getDb().db.select().from(events).where(and(eq(events.type, 'task.created'), sql`${events.payload}->>'projectId' = ${ws.projectId}`)).orderBy(desc(events.occurredAt)).limit(1);
    const hidden = Array.from({ length: 450 }, (_x, i) => ({ ...ev!, id: ulid(), occurredAt: new Date(Date.now() + i) }));
    await getDb().db.insert(events).values(hidden);
    const found = (await json(as('member').post('/automations/matching-events', { event: onTask().event }))).data as { id: string }[];
    expect(found[0]?.id).toBe(visible!.id);
    const latest = await json(as('member').post('/automations/dry-runs', { draft: onTask() }));
    expect(latest.tried.eventId).toBeNull();
    expect((await getDb().db.select({ eventId: agentRuns.eventId }).from(agentRuns).where(eq(agentRuns.id, latest.id)))[0]!.eventId).toBe(visible!.id);
    await getDb().db.delete(events).where(inArray(events.id, hidden.map((e) => e.id)));
    // A pull request from a fork is an event only for an automation that allows forks, as for a real run.
    const forked = { ...visible!, id: ulid(), type: 'pull_request.opened', payload: { projectId: ws.projectId, fork: true } };
    await getDb().db.insert(events).values(forked);
    const onPulls = (extra: object) => as('owner').post('/automations/matching-events', { event: { type: 'pull_request.opened', filters: {}, ...extra } });
    expect((await json(onPulls({}))).data).toEqual([]);
    expect((await json(onPulls({ forks: true }))).data).toMatchObject([{ id: forked.id }]);
    // An event of another type, or one a run wrote, starts nothing.
    expect((await as('owner').post('/automations/dry-runs', { draft: { ...onTask(), instruction: 'Look.', event: { type: 'invoice.paid', filters: {} } }, eventId: ev!.id })).status).toBe(404);
    await getDb().db.update(events).set({ originRunId: ulid() }).where(eq(events.id, ev!.id));
    expect((await json(as('owner').post('/automations/matching-events', { event: onTask(closed.id).event }))).data).toEqual([]);
  });
});

describe('what it keeps', () => {
  it('goes with the run, numbered once however many come at once', async () => {
    playing(async (_i, mcp) => { await Promise.all(Array.from({ length: 6 }, () => call(mcp, 'comment_on_task', args.comment_on_task))); return report('Done.'); });
    const { id, calls } = await tried('owner', { draft: DRAFT });
    expect(calls.map((c) => c.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    await getDb().db.delete(agentRuns).where(eq(agentRuns.id, id));
    expect(await getDb().db.select().from(agentDryRunCalls).where(eq(agentDryRunCalls.runId, id))).toEqual([]);
  });
});
