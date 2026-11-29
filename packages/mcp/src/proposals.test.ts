/**
 * Under the confirm policy `irreversible`, a destructive tool stores its call
 * as a proposal and runs nothing, directly and through tool_call alike; every
 * other tool, and every tool without the policy, runs as before.
 */
import { describe, it, expect } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MCP_TOOLS, mcpApprovalTools, mcpToolNeedsApproval } from '@ordi/shared';
import { buildServer, type BuildServerOptions, type ConfirmPolicy, type ProposedCall } from './server';
import { OrdiClient } from './client';
import { proposalMessage } from './proposals';

/** An API that records every request and answers each with an empty object. */
function recordingApi() {
  const requests: string[] = [];
  const client = new OrdiClient({ baseUrl: 'http://test', token: 't' });
  const answer = (method: string) => async (path: string): Promise<any> => { requests.push(`${method} ${path}`); return { data: [] }; };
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
  it('exactly the destructive ones, and openWorld alone is not enough', () => {
    expect(mcpApprovalTools()).toEqual([
      'update_project', 'delete_workflow_status', 'remove_project_resource', 'update_task',
      'update_note', 'update_kb_page', 'send_invoice',
    ]);
    for (const [name, meta] of Object.entries(MCP_TOOLS)) expect(mcpToolNeedsApproval(name), name).toBe(meta.kind === 'destructive');
    expect(mcpToolNeedsApproval('upload_attachment')).toBe(false);
    expect(mcpToolNeedsApproval('no_such_tool')).toBe(false);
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
      delete_workflow_status: { project: 'CONTENT', status: 'Done', moveTasksTo: 'Todo' },
      remove_project_resource: { resourceId: 'r1' },
      update_task: { taskId: 'CONTENT-1', title: 'X' },
      update_note: { noteId: 'n1', text: 'X' },
      update_kb_page: { pageId: 'pg1', text: 'X' },
      send_invoice: { invoiceId: 'inv1' },
    };
    for (const name of mcpApprovalTools()) {
      const res = await client.callTool({ name, arguments: args[name]! });
      expect(JSON.parse(textOf(res)).proposed, name).toBe(true);
    }
    expect(proposed.map((p) => p.tool)).toEqual(mcpApprovalTools());
    expect(api.requests).toEqual([]);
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
