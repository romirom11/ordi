/**
 * Under the confirm policy `irreversible`, a destructive tool stores its call
 * as a proposal and runs nothing (update_task only when it rewrites the
 * task's text or title), directly and through tool_call alike; every
 * other tool, and every tool without the policy, runs as before.
 */
import { describe, it, expect } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MCP_SOMETIMES_APPROVAL_TOOLS, MCP_TOOLS, mcpApprovalTools, mcpCallNeedsApproval, mcpToolNeedsApproval } from '@ordi/shared';
import { buildServer, type BuildServerOptions, type ConfirmPolicy, type ProposedCall } from './server';
import { OrdiClient } from './client';
import { proposalMessage } from './proposals';

/** An API that records every request and answers each with an empty object. */
const BRAND_ID = '01JBRAND000000000000000001';

function recordingApi() {
  const requests: string[] = [];
  const client = new OrdiClient({ baseUrl: 'http://test', token: 't' });
  const answer = (method: string) => async (path: string): Promise<any> => {
    requests.push(`${method} ${path}`);
    // delete_brand looks its brand up before it proposes (content-brands.ts).
    if (method === 'GET' && path === `/content/brands/${BRAND_ID}`) return { id: BRAND_ID, name: 'Solovei', version: 1, card: { bannedWords: [] } };
    return { data: [] };
  };
  client.get = answer('GET');
  client.post = answer('POST');
  client.patch = answer('PATCH');
  client.del = answer('DELETE');
  client.postForm = answer('POST');
  return { client, requests };
}

function recordingPolicy() {
  const proposed: ProposedCall[] = [];
  const policy: ConfirmPolicy = {
    propose: async (call) => { proposed.push(call); return { proposalId: `p${proposed.length}`, waitingOn: 'Olena Hrytsenko' }; },
  };
  return { policy, proposed };
}

async function connect(api: OrdiClient, options: BuildServerOptions) {
  const server = buildServer(api, options);
  const client = new Client({ name: 'test', version: '0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

const textOf = (res: any): string => res.content[0].text;

describe('which tools wait for approval', () => {
  it('every call: exactly the destructive ones but those that wait only sometimes, and openWorld alone is not enough', () => {
    expect(mcpApprovalTools()).toEqual([
      'update_project', 'remove_project_budget', 'delete_workflow_status', 'remove_project_resource', 'renew_client_portal_link',
      'update_note', 'update_kb_page', 'send_invoice', 'mark_invoice_sent', 'send_invoice_reminder',
      'cancel_invoice', 'delete_invoice', 'create_credit_note', 'delete_credit_note', 'delete_payment',
      'send_quote', 'mark_quote_sent', 'mark_quote_accepted', 'convert_quote_to_invoice', 'delete_quote',
      'delete_expense', 'apply_rate_to_unbilled_time', 'delete_recurring_invoice', 'delete_reminder_rule',
      'delete_brand', 'publish_content_now', 'delete_content', 'delete_idea', 'delete_asset', 'update_skill', 'delete_skill', 'delete_automation',
    ]);
    const sometimes = new Set<string>(MCP_SOMETIMES_APPROVAL_TOOLS);
    for (const [name, meta] of Object.entries(MCP_TOOLS)) expect(mcpToolNeedsApproval(name), name).toBe(meta.kind === 'destructive' && !sometimes.has(name));
    expect(mcpToolNeedsApproval('upload_attachment')).toBe(false);
    expect(mcpToolNeedsApproval('no_such_tool')).toBe(false);
  });

  it('update_task: a rewrite of its text or title, not a move (ORD-47)', () => {
    // Still destructive to a client: a call can replace the body.
    expect(MCP_TOOLS.update_task.kind).toBe('destructive');
    expect(mcpCallNeedsApproval('update_task', { taskId: 't1', title: 'X' })).toBe(true);
    expect(mcpCallNeedsApproval('update_task', { taskId: 't1', text: '' })).toBe(true);
    expect(mcpCallNeedsApproval('update_task', { taskId: 't1', title: 'X', cycle: 'Next' })).toBe(true);
    for (const move of [{ cycle: 'Next' }, { cycle: null }, { status: 'Done' }, { milestone: 'M1' }, { dueDate: '2026-12-01' }, { priority: 'high' }, { labels: ['a'] }, { assigneeIds: ['u1'] }, { parentId: null }, { customFields: { a: 1 } }, { addLinks: [{ url: 'https://x.test' }] }]) {
      expect(mcpCallNeedsApproval('update_task', { taskId: 't1', ...move }), JSON.stringify(move)).toBe(false);
    }
    expect(mcpCallNeedsApproval('send_invoice', { invoiceId: 'i1' })).toBe(true);
    // upsert_task decides in its handler, once it has looked the key up.
    expect(mcpCallNeedsApproval('upsert_task', { project: 'P', key: 'k', title: 'X' })).toBe(false);
  });
});

describe('a destructive call under the confirm policy', () => {
  it('is stored as a proposal with its validated arguments, and nothing reaches the API', async () => {
    const api = recordingApi();
    const { policy, proposed } = recordingPolicy();
    const client = await connect(api.client, { confirm: policy });
    const res = await client.callTool({ name: 'send_invoice', arguments: { invoiceId: 'inv1' } });
    expect(res.isError).toBeFalsy();
    expect(api.requests).toEqual([]);
    expect(proposed).toEqual([{ tool: 'send_invoice', arguments: { invoiceId: 'inv1' } }]);
    expect(JSON.parse(textOf(res))).toEqual({
      proposed: true, proposalId: 'p1', waitingOn: 'Olena Hrytsenko', message: proposalMessage('Olena Hrytsenko'),
    });
  });

  it('tells the agent not to retry and that the action is not done', () => {
    const message = proposalMessage('Olena Hrytsenko');
    expect(message).toContain('Olena Hrytsenko');
    expect(message).toMatch(/do not call the tool again/i);
    expect(message).toMatch(/not done/i);
    expect(proposalMessage(null)).toContain('a person');
  });

  it('holds for every destructive tool', async () => {
    const api = recordingApi();
    const { policy, proposed } = recordingPolicy();
    const client = await connect(api.client, { confirm: policy });
    const args: Record<string, Record<string, unknown>> = {
      update_project: { project: 'CONTENT', name: 'X' },
      remove_project_budget: { project: 'CONTENT' },
      delete_workflow_status: { project: 'CONTENT', status: 'Done', moveTasksTo: 'Todo' },
      remove_project_resource: { resourceId: 'r1' },
      renew_client_portal_link: { companyId: 'c1' },
      update_note: { noteId: 'n1', text: 'X' },
      update_kb_page: { pageId: 'pg1', text: 'X' },
      send_invoice: { invoiceId: 'inv1' },
      send_invoice_reminder: { invoiceId: 'inv1', rev: 'r1', expectedTo: 'ap@acme.test', expectedOwed: 600 },
      mark_invoice_sent: { invoiceId: 'inv1' },
      delete_expense: { expenseId: 'e1' },
      apply_rate_to_unbilled_time: { project: 'CONTENT' },
      cancel_invoice: { invoiceId: 'inv1' },
      delete_invoice: { invoiceId: 'inv1' },
      create_credit_note: { invoiceId: 'inv1', amount: 10, reason: 'Discount', date: '2026-12-01' },
      delete_credit_note: { creditNoteId: 'cn1' },
      delete_payment: { paymentId: 'pay1' },
      send_quote: { quoteId: 'q1' },
      mark_quote_sent: { quoteId: 'q1' },
      mark_quote_accepted: { quoteId: 'q1', note: 'by phone' },
      convert_quote_to_invoice: { quoteId: 'q1' },
      delete_quote: { quoteId: 'q1' },
      delete_recurring_invoice: { recurringInvoiceId: 'rec1' },
      delete_reminder_rule: { ruleId: 'rem1' },
      delete_brand: { brand: BRAND_ID },
      publish_content_now: { id: 'i1', snapshotHash: 'a'.repeat(64) },
      delete_content: { id: 'i1', version: 3 },
      delete_idea: { id: 'd1', version: 2 },
      delete_asset: { id: 'a1' },
      update_skill: { skillId: 's1', instruction: 'X' },
      delete_skill: { skillId: 's1' },
      delete_automation: { automationId: 'a1' },
    };
    for (const name of mcpApprovalTools()) {
      const res = await client.callTool({ name, arguments: args[name]! });
      expect(JSON.parse(textOf(res)).proposed, name).toBe(true);
    }
    expect(proposed.map((p) => p.tool)).toEqual(mcpApprovalTools());
    // delete_brand reads the brand it names first; nothing is written.
    expect(api.requests).toEqual([`GET /content/brands/${BRAND_ID}`]);
  });

  it('update_task rewriting the text or the title is proposed; moving the task runs at once', async () => {
    const requests: string[] = [];
    const api = new OrdiClient({ baseUrl: 'http://test', token: 't' });
    // A task, and empty lists for whatever the handler reads back after the write.
    api.get = async (path: string): Promise<any> => {
      requests.push(`GET ${path}`);
      return /^\/tasks\/[^/?]+(\?|$)/.test(path) ? { id: 't1', projectId: 'p1', version: 3, links: [], assignees: [], labels: [] } : { data: [] };
    };
    api.patch = async (path: string, body?: unknown): Promise<any> => { requests.push(`PATCH ${path} ${JSON.stringify(body)}`); return { id: 't1', version: 4 }; };
    const { policy, proposed } = recordingPolicy();
    const client = await connect(api, { confirm: policy });
    for (const args of [{ taskId: 'CONTENT-1', title: 'X' }, { taskId: 'CONTENT-1', text: 'New body' }, { taskId: 'CONTENT-1', title: 'X', priority: 'high' }]) {
      expect(JSON.parse(textOf(await client.callTool({ name: 'update_task', arguments: args }))).proposed, JSON.stringify(args)).toBe(true);
    }
    expect(proposed.map((p) => p.arguments)).toEqual([{ taskId: 'CONTENT-1', title: 'X' }, { taskId: 'CONTENT-1', text: 'New body' }, { taskId: 'CONTENT-1', title: 'X', priority: 'high' }]);
    expect(requests).toEqual([]);

    // Only a move: no proposal, the patch goes through.
    const moved = await client.callTool({ name: 'update_task', arguments: { taskId: 'CONTENT-1', priority: 'high', dueDate: '2026-12-01' } });
    expect(moved.isError, textOf(moved)).toBeFalsy();
    expect(textOf(moved)).not.toContain('proposed');
    expect(proposed).toHaveLength(3);
    expect(requests).toContainEqual('PATCH /tasks/t1 {"priority":"high","dueDate":"2026-12-01","version":3}');
    // The same through tool_call.
    const viaProxy = await connect(api, { confirm: policy, tools: 'on-demand' });
    const proxied = await viaProxy.callTool({ name: 'tool_call', arguments: { name: 'update_task', arguments: { taskId: 'CONTENT-1', title: 'Y' } } });
    expect(JSON.parse(textOf(proxied)).proposed).toBe(true);
    expect(proposed).toHaveLength(4);
  });

  it('is refused before anything is proposed when its arguments are wrong', async () => {
    const api = recordingApi();
    const { policy, proposed } = recordingPolicy();
    const client = await connect(api.client, { confirm: policy });
    const res = await client.callTool({ name: 'send_invoice', arguments: { invoiceID: 'inv1' } });
    expect(res.isError).toBe(true);
    expect(proposed).toEqual([]);
  });

  it('reaches the proposal through tool_call as well', async () => {
    const api = recordingApi();
    const { policy, proposed } = recordingPolicy();
    const client = await connect(api.client, { confirm: policy, tools: 'on-demand' });
    const res = await client.callTool({ name: 'tool_call', arguments: { name: 'send_invoice', arguments: { invoiceId: 'inv1' } } });
    expect(JSON.parse(textOf(res)).proposed).toBe(true);
    expect(proposed).toHaveLength(1);
    expect(api.requests).toEqual([]);
  });

  it('says nothing was done when the proposal cannot be stored', async () => {
    const api = recordingApi();
    const client = await connect(api.client, { confirm: { propose: async () => { throw new Error('database down'); } } });
    const res = await client.callTool({ name: 'send_invoice', arguments: { invoiceId: 'inv1' } });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/nothing was done.*database down/);
    expect(api.requests).toEqual([]);
  });
});

describe('everything else', () => {
  it('a write, a read and an openWorld tool run under the policy as without it', async () => {
    const api = recordingApi();
    const { policy, proposed } = recordingPolicy();
    const client = await connect(api.client, { confirm: policy });
    await client.callTool({ name: 'record_payment', arguments: { invoiceId: 'inv1', amount: 10, currency: 'USD', date: '2026-11-28' } });
    await client.callTool({ name: 'list_projects', arguments: {} });
    expect(proposed).toEqual([]);
    expect(api.requests).toEqual(['POST /invoices/inv1/payments', 'GET /projects']);
  });

  it('without a policy, a destructive tool runs', async () => {
    const api = recordingApi();
    const client = await connect(api.client, {});
    const res = await client.callTool({ name: 'send_invoice', arguments: { invoiceId: 'inv1' } });
    expect(res.isError).toBeFalsy();
    expect(api.requests).toEqual(['POST /invoices/inv1/send']);
  });

  it('lists the same tools with the same annotations either way', async () => {
    const { policy } = recordingPolicy();
    const plain = await (await connect(recordingApi().client, {})).listTools();
    const confirming = await (await connect(recordingApi().client, { confirm: policy })).listTools();
    expect(confirming.tools).toEqual(plain.tools);
  });
});
