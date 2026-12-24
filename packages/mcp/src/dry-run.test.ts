/**
 * A dry run (plan 2026-12-24-003, R24): every tool that is not a read records
 * its call and runs nothing, called directly or through tool_call, one that
 * proposes itself included; and a tool whose kind is wrong still sends
 * nothing. The same over the real API and database:
 * apps/api/src/test/automation-dry-run.test.ts.
 */
import { afterEach, describe, it, expect } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MCP_SELF_PROPOSING_TOOLS, MCP_TOOLS, mcpCallApproval, mcpToolsOfKind, type McpToolMeta } from '@ordi/shared';
import { buildServer, dryRunBody, type BuildServerOptions, type DryRunPolicy } from './server';
import { OrdiClient } from './client';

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

function recorder(approval: 'always' | 'never' = 'never') {
  const calls: { tool: string; arguments: Record<string, unknown> }[] = [];
  const policy: DryRunPolicy = { record: async (call) => { calls.push(call); return { n: calls.length, approval, waitingOn: approval === 'always' ? 'Olena' : null }; } };
  return { policy, calls };
}

async function connect(api: OrdiClient, options: BuildServerOptions) {
  const server = buildServer(api, options);
  const client = new Client({ name: 'test', version: '0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  return { client, server };
}
const bodyOf = (res: any) => JSON.parse(res.content[0].text);
const writes = mcpToolsOfKind('write', 'destructive');

describe('a dry run', () => {
  it('records every tool that is not a read, and sends nothing for any of them', async () => {
    const api = recordingApi();
    const { policy, calls } = recorder();
    const { server } = await connect(api.client, { dryRun: policy });
    // The registered handlers, past each tool's own schema: what they do does not depend on the arguments.
    const registered = (server as unknown as { _registeredTools: Record<string, { handler: (args: unknown, extra: unknown) => Promise<unknown> }> })._registeredTools;
    for (const name of writes) expect(bodyOf(await registered[name]!.handler({ marker: name }, {})), name).toMatchObject({ dryRun: true });
    expect(calls).toEqual(writes.map((tool) => ({ tool, arguments: { marker: tool } })));
    expect(calls.length).toBeGreaterThan(90);
    for (const name of MCP_SELF_PROPOSING_TOOLS) expect(calls.map((c) => c.tool)).toContain(name);
    expect(api.requests).toEqual([]);
  });

  it('records the validated call, directly and through tool_call; a read still runs', async () => {
    const api = recordingApi();
    const { policy, calls } = recorder();
    const { client } = await connect(api.client, { dryRun: policy, tools: 'on-demand' });
    expect(bodyOf(await client.callTool({ name: 'comment_on_task', arguments: { taskId: 'ORD-1', text: 'Hi' } }))).toMatchObject({ dryRun: true, placeholder: 'dry-run-1' });
    expect(bodyOf(await client.callTool({ name: 'tool_call', arguments: { name: 'send_invoice', arguments: { invoiceId: 'i1' } } }))).toMatchObject({ dryRun: true, placeholder: 'dry-run-2' });
    expect((await client.callTool({ name: 'comment_on_task', arguments: { taskId: 'ORD-1' } })).isError).toBe(true);
    expect(calls).toEqual([{ tool: 'comment_on_task', arguments: { taskId: 'ORD-1', text: 'Hi' } }, { tool: 'send_invoice', arguments: { invoiceId: 'i1' } }]);
    await client.callTool({ name: 'list_projects', arguments: {} });
    expect(api.requests).toEqual(['GET /projects']);
  });

  it('comes before the confirm policy: nothing is proposed', async () => {
    const api = recordingApi();
    const { policy, calls } = recorder('always');
    const { client } = await connect(api.client, { dryRun: policy, confirm: { propose: async () => { throw new Error('proposed'); } } });
    const body = bodyOf(await client.callTool({ name: 'send_invoice', arguments: { invoiceId: 'i1' } }));
    expect(body).toMatchObject({ dryRun: true, proposed: true, waitingOn: 'Olena' });
    expect(body).not.toHaveProperty('proposalId');
    expect(calls).toHaveLength(1);
  });

  it('a call that could not be recorded did not run either, and says so', async () => {
    const api = recordingApi();
    const { client } = await connect(api.client, { dryRun: { record: async () => { throw new Error('full'); } } });
    const res = await client.callTool({ name: 'send_invoice', arguments: { invoiceId: 'i1' } });
    expect(res.isError).toBe(true);
    expect((res.content as any)[0].text).toMatch(/nothing was done: .*full/);
    expect(api.requests).toEqual([]);
  });
});

describe('a tool wrongly marked a read', () => {
  const meta = MCP_TOOLS as unknown as Record<string, { -readonly [K in keyof McpToolMeta]: McpToolMeta[K] }>;
  afterEach(() => { meta.log_time!.kind = 'write'; meta.create_company!.kind = 'write'; });

  it('sends nothing in a dry run: its client only reads', async () => {
    meta.log_time!.kind = 'read';
    const api = recordingApi();
    const { policy, calls } = recorder();
    const { client } = await connect(api.client, { dryRun: policy });
    const res = await client.callTool({ name: 'log_time', arguments: { taskId: '01JD8Q00000000000000000001', durationSeconds: 60 } });
    expect(res.isError).toBe(true);
    expect((res.content as any)[0].text).toContain('dry run');
    expect(calls).toEqual([]);
    expect(api.requests.filter((r) => !r.startsWith('GET '))).toEqual([]);
  });

  it('the writing brief, whose text comes in a POST, is the one request it may send', async () => {
    const api = recordingApi();
    const { client } = await connect(api.client, { dryRun: recorder().policy });
    await client.callTool({ name: 'get_writing_brief', arguments: { action: 'draft', account_id: 'a1', about: 'x' } });
    expect(api.requests).toEqual(['POST /content/writing-brief']);
    await expect(api.client.post('/content/writing-brief/../items', {})).rejects.toThrow(/dry run/);
    await expect(api.client.put('/content/accounts/a1/channel', {})).rejects.toThrow(/dry run/);
    await expect(api.client.patch('/tasks/t1', {})).rejects.toThrow(/dry run/);
    await expect(api.client.del('/tasks/t1')).rejects.toThrow(/dry run/);
    await expect(api.client.postForm('/attachments', new FormData())).rejects.toThrow(/dry run/);
  });
});

describe('what the model reads', () => {
  it('that nothing changed, and an id no record has', () => {
    const plain = dryRunBody({ n: 3, approval: 'never', waitingOn: null });
    expect(plain.message).toMatch(/^Dry run: this call was recorded, not run, and nothing changed\./);
    expect(plain.message).toContain('Go on with the rest of the job');
    expect(plain.message).not.toContain('approve');
    expect(plain.placeholder).toBe('dry-run-3');
    expect(dryRunBody({ n: 1, approval: 'maybe', waitingOn: 'Olena' }).message).toContain('it might wait for Olena to approve it first');
    expect(dryRunBody({ n: 1, approval: 'always', waitingOn: 'Olena' }).message).toContain('it would wait for Olena to approve it');
  });

  it('which calls would wait, by the tool and what it is given', () => {
    expect(mcpCallApproval('send_invoice', {})).toBe('always');
    expect(mcpCallApproval('delete_brand', {})).toBe('always');
    expect(mcpCallApproval('create_skill', {})).toBe('always');
    expect(mcpCallApproval('update_task', { text: 'x' })).toBe('always');
    expect(mcpCallApproval('update_task', { status: 'Done' })).toBe('never');
    expect(mcpCallApproval('upsert_task', {})).toBe('maybe');
    expect(mcpCallApproval('comment_on_task', {})).toBe('never');
  });
});
