/**
 * Tools on demand: a connection with `?tools=on-demand` lists the core tools
 * plus tool_search and tool_call, and reaches every other tool through them
 * with the same validation, the same handler and the same errors as a
 * direct call.
 */
import { describe, it, expect } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MCP_TOOLS, mcpCoreTools } from '@ordi/shared';
import { buildServer, type ToolsMode } from './server';
import { OrdiApiError, OrdiClient } from './client';
import { SEARCH_BUDGET_BYTES, SEARCH_LIMIT, SEARCH_NEXT, toolsMode, words } from './on-demand';

/** An API that answers every request with the same refusal, so any tool's outcome is deterministic. */
function refusingApi(code = 'forbidden', status = 403): OrdiClient {
  const client = new OrdiClient({ baseUrl: 'http://test', token: 't' });
  const refuse = async (): Promise<never> => { throw new OrdiApiError(status, code, 'You do not have access to this'); };
  client.get = refuse;
  client.post = refuse;
  client.patch = refuse;
  client.postForm = refuse;
  return client;
}

async function connect(tools: ToolsMode, api: OrdiClient = refusingApi()) {
  const server = buildServer(api, { tools });
  const client = new Client({ name: 'test', version: '0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

const textOf = (res: any): string => res.content[0].text;
const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

describe('the tools option', () => {
  it('is on demand only for tools=on-demand', () => {
    expect(toolsMode('on-demand')).toBe('on-demand');
    expect(toolsMode(' On-Demand ')).toBe('on-demand');
    for (const other of [undefined, null, '', 'all', 'lazy', 'on_demand']) expect(toolsMode(other)).toBe('all');
  });
});

describe('listed tools', () => {
  it('lists every catalog tool and no proxy without the option', async () => {
    const names = (await (await connect('all')).listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(Object.keys(MCP_TOOLS).sort());
  });

  it('lists the core tools plus tool_search and tool_call on demand', async () => {
    const names = (await (await connect('on-demand')).listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([...mcpCoreTools(), 'tool_call', 'tool_search'].sort());
    expect(mcpCoreTools().length).toBeGreaterThanOrEqual(8);
    expect(mcpCoreTools().length).toBeLessThanOrEqual(12);
  });

  it('keeps each core tool exactly as the full list describes it', async () => {
    const full = new Map((await (await connect('all')).listTools()).tools.map((t) => [t.name, t]));
    for (const tool of (await (await connect('on-demand')).listTools()).tools) {
      if (tool.name === 'tool_search' || tool.name === 'tool_call') continue;
      expect(tool, tool.name).toEqual(full.get(tool.name));
    }
  });

  it('is a fraction of the full list', async () => {
    const full = bytes(await (await connect('all')).listTools());
    const onDemand = bytes(await (await connect('on-demand')).listTools());
    expect(onDemand).toBeLessThan(full / 4);
  });

  it('marks the proxies: tool_search only reads, tool_call may do anything', async () => {
    const byName = new Map((await (await connect('on-demand')).listTools()).tools.map((t) => [t.name, t.annotations]));
    expect(byName.get('tool_search')).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(byName.get('tool_call')).toMatchObject({ readOnlyHint: false, destructiveHint: true, openWorldHint: true });
  });
});

describe('tool_search', () => {
  const search = async (client: Client, query: string) => JSON.parse(textOf(await client.callTool({ name: 'tool_search', arguments: { query } })));

  it('finds a tool by what it does, with the schema tools/list would advertise', async () => {
    const full = new Map((await (await connect('all')).listTools()).tools.map((t) => [t.name, t]));
    const found = await search(await connect('on-demand'), 'create milestone');
    expect(found.tools[0]).toMatchObject({ name: 'create_milestone', title: MCP_TOOLS.create_milestone.title, kind: 'write' });
    expect(found.tools[0].inputSchema).toEqual(full.get('create_milestone')!.inputSchema);
    expect(found.next).toContain(SEARCH_NEXT);
  });

  it('ranks the exact name first, and folds plurals', async () => {
    const client = await connect('on-demand');
    expect((await search(client, 'upsert_task')).tools[0].name).toBe('upsert_task');
    expect((await search(client, 'overdue invoices')).tools[0].name).toBe('list_overdue_invoices');
    expect((await search(client, 'log time')).tools[0].name).toBe('log_time');
    expect(words('invoices companies boxes')).toEqual(['invoice', 'company', 'box']);
  });

  it('returns at most ten tools within the byte budget, dropping schemas that do not fit', async () => {
    const client = await connect('on-demand');
    let omitted = 0;
    for (const query of ['task', 'create', 'update', 'list', 'project task status comment', 'deal lead company contact']) {
      const res = await client.callTool({ name: 'tool_search', arguments: { query } });
      expect(Buffer.byteLength(textOf(res), 'utf8'), query).toBeLessThanOrEqual(SEARCH_BUDGET_BYTES);
      const found = JSON.parse(textOf(res));
      expect(found.tools.length, query).toBeLessThanOrEqual(SEARCH_LIMIT);
      for (const tool of found.tools) {
        expect(tool.description, tool.name).toBeTruthy();
        if (tool.schemaOmitted) omitted++;
        else expect(tool.inputSchema, tool.name).toBeTruthy();
      }
    }
    // The broad queries hit the big task schemas: some must have fallen back to name and description.
    expect(omitted).toBeGreaterThan(0);
  });

  it('offers every tool name when nothing matches', async () => {
    const found = await search(await connect('on-demand'), 'qwertyuiop');
    expect(found.tools).toEqual([]);
    expect([...found.available].sort()).toEqual(Object.keys(MCP_TOOLS).sort());
  });
});

describe('tool_call', () => {
  it('reaches every catalog tool, with the outcome a direct call has', async () => {
    const direct = await connect('all');
    const proxied = await connect('on-demand');
    for (const name of Object.keys(MCP_TOOLS)) {
      const viaDirect = await direct.callTool({ name, arguments: {} });
      const viaProxy = await proxied.callTool({ name: 'tool_call', arguments: { name, arguments: {} } });
      expect(viaProxy, name).toEqual(viaDirect);
      expect(textOf(viaProxy), name).not.toMatch(/Unknown tool|disabled/);
    }
  });

  it('refuses invalid arguments with the tool\'s own validation message', async () => {
    const direct = await connect('all');
    const proxied = await connect('on-demand');
    const args = { project: 'CNT', titel: 'Launch' };
    const viaDirect = await direct.callTool({ name: 'create_milestone', arguments: args });
    const viaProxy = await proxied.callTool({ name: 'tool_call', arguments: { name: 'create_milestone', arguments: args } });
    expect(viaProxy.isError).toBe(true);
    expect(textOf(viaProxy)).toContain('Unknown argument titel. Accepted arguments: project, name, targetDate.');
    expect(textOf(viaProxy)).toContain('name: Required');
    expect(viaProxy).toEqual(viaDirect);
  });

  it('gives a forbidden tool the same error as calling it directly', async () => {
    const direct = await connect('all');
    const proxied = await connect('on-demand');
    for (const name of ['get_receivables_aging', 'list_overdue_invoices', 'get_task']) {
      const args = name === 'get_task' ? { taskId: 'ORD-1' } : {};
      const viaDirect = await direct.callTool({ name, arguments: args });
      const viaProxy = await proxied.callTool({ name: 'tool_call', arguments: { name, arguments: args } });
      expect(viaDirect.isError, name).toBe(true);
      expect(textOf(viaDirect), name).toContain('[forbidden]');
      expect(viaProxy, name).toEqual(viaDirect);
    }
  });

  it('runs the registered handler, scrubbing included', async () => {
    const api = new OrdiClient({ baseUrl: 'http://test', token: 't' });
    api.get = async <T>(): Promise<T> => ({ id: 'c1', name: 'Kdnx', portalToken: 'super-secret', version: 3 }) as T;
    const res = await (await connect('on-demand', api)).callTool({ name: 'tool_call', arguments: { name: 'get_company', arguments: { companyId: 'c1' } } });
    expect(res.isError).toBeFalsy();
    expect(JSON.parse(textOf(res))).toEqual({ id: 'c1', name: 'Kdnx' });
  });

  it('names close matches for an unknown tool', async () => {
    const res = await (await connect('on-demand')).callTool({ name: 'tool_call', arguments: { name: 'create_milstone', arguments: {} } });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('Unknown tool "create_milstone"');
    expect(textOf(res)).toContain('Close matches: create_milestone');
    expect(textOf(res)).toContain('tool_search');
  });

  it('does not run the proxies through themselves', async () => {
    const res = await (await connect('on-demand')).callTool({ name: 'tool_call', arguments: { name: 'tool_call', arguments: { name: 'get_task' } } });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('Unknown tool "tool_call"');
  });

  it('refuses an unknown argument of its own', async () => {
    const res = await (await connect('on-demand')).callTool({ name: 'tool_call', arguments: { name: 'get_task', args: { taskId: 'ORD-1' } } });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('Unknown argument args. Accepted arguments: name, arguments.');
  });
});
