/**
 * Tools on demand: a connection with `?tools=on-demand` lists the core tools
 * plus tool_search and tool_call, and reaches every other tool through them
 * with the same validation, the same handler and the same errors as a
 * direct call.
 */
import { describe, it, expect } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { z } from 'zod';
import { MCP_TOOLS, mcpCoreTools } from '@ordi/shared';
import { buildServer, type ToolsMode } from './server';
import { OrdiApiError, OrdiClient } from './client';
import { ALWAYS_LOAD_META, annotateTools } from './annotations';
import {
  NAME_MAX, QUERY_MAX, QUERY_WORDS_MAX, SEARCH_BUDGET_BYTES, SEARCH_LIMIT, SEARCH_NEXT,
  closeMatches, enableToolsOnDemand, rankTools, toolsMode, toolsModeOfQuery, words,
} from './on-demand';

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

/** Every catalog name registered on a bare server with one optional argument: a registry the size of the real one. */
function catalogServer() {
  const server = new McpServer({ name: 'test', version: '0' });
  const registry = annotateTools(server);
  for (const name of Object.keys(MCP_TOOLS)) {
    server.tool(name, `${MCP_TOOLS[name as keyof typeof MCP_TOOLS].title}.`, { note: z.string().optional() }, () => ({ content: [{ type: 'text', text: `ran ${name}` }] }));
  }
  return { server, registry };
}

async function connectTo(server: McpServer) {
  const client = new Client({ name: 'test', version: '0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

describe('the tools option', () => {
  it('ORDI_MCP_TOOLS is on demand for on-demand in any case, spaces around it', () => {
    expect(toolsMode('on-demand')).toBe('on-demand');
    expect(toolsMode(' On-Demand ')).toBe('on-demand');
    for (const other of [undefined, null, '', 'all', 'lazy', 'on_demand']) expect(toolsMode(other)).toBe('all');
  });

  it('the URL query is on demand only for exactly tools=on-demand, the text the resource metadata repeats', () => {
    expect(toolsModeOfQuery('on-demand')).toBe('on-demand');
    for (const other of [undefined, null, '', 'all', 'On-Demand', 'ON-DEMAND', ' on-demand', 'on-demand ', 'on_demand']) {
      expect(toolsModeOfQuery(other), String(other)).toBe('all');
    }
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
      // But for the loading hint, which only this mode adds to the full list's.
      const { _meta, ...rest } = tool;
      expect(_meta, tool.name).toEqual({ [ALWAYS_LOAD_META]: true });
      expect(rest, tool.name).toEqual(full.get(tool.name));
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

  it('lists every tool it lists as always loaded, the core tools and the proxies: no second search in front of them', async () => {
    const tools = (await (await connect('on-demand')).listTools()).tools;
    expect(tools.length).toBe(mcpCoreTools().length + 2);
    expect(tools.filter((t) => t._meta?.[ALWAYS_LOAD_META] !== true).map((t) => t.name)).toEqual([]);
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

  it('refuses a query past its bound before scoring it', async () => {
    const client = await connect('on-demand');
    const started = performance.now();
    const res = await client.callTool({ name: 'tool_search', arguments: { query: 'milestone '.repeat(100_000) } });
    // A backstop only, with room for a slow CI runner: the bound itself is
    // checked by the error below.
    expect(performance.now() - started).toBeLessThan(3_000);
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain(`at most ${QUERY_MAX} character`);
    expect((await search(client, 'm'.repeat(QUERY_MAX))).tools).toEqual([]);
  });

  it('scores at most 32 distinct words, so a huge query costs no more than a short one', () => {
    const { registry } = catalogServer();
    // A million characters of distinct words: before the cap this took seconds.
    const huge = Array.from({ length: 100_000 }, (_, i) => `w${i}x`).join(' ');
    const started = performance.now();
    expect(rankTools(registry, huge)).toEqual([]);
    // A backstop only, with room for a slow CI runner (splitting a million
    // characters takes a few hundred ms there): the cap itself is checked
    // exactly by the filler cases below.
    expect(performance.now() - started).toBeLessThan(3_000);
    // Repeats count once: "milestone" said 10,000 times is "milestone".
    expect(rankTools(registry, 'milestone '.repeat(10_000))).toEqual(rankTools(registry, 'milestone'));
    // Past the first 32 distinct words nothing is read.
    const filler = Array.from({ length: QUERY_WORDS_MAX }, (_, i) => `filler${i}x`).join(' ');
    expect(rankTools(registry, `${filler} milestone`)).toEqual([]);
    expect(rankTools(registry, `${filler.split(' ').slice(1).join(' ')} milestone`)[0]).toMatch(/milestone/);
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

  it('takes arguments left out as no arguments, as a direct call with {} gets them', async () => {
    const direct = await connect('all');
    const proxied = await connect('on-demand');
    for (const name of Object.keys(MCP_TOOLS)) {
      const viaDirect = await direct.callTool({ name, arguments: {} });
      const viaProxy = await proxied.callTool({ name: 'tool_call', arguments: { name } });
      expect(viaProxy, name).toEqual(viaDirect);
    }
    const res = await proxied.callTool({ name: 'tool_call', arguments: { name: 'create_milestone' } });
    expect(textOf(res)).toContain('project: Required; name: Required');
  });

  it('refuses a name past its bound, and suggests no spelling for a name no catalog name is near', async () => {
    const client = await connect('on-demand');
    const res = await client.callTool({ name: 'tool_call', arguments: { name: 'x'.repeat(NAME_MAX + 1) } });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain(`at most ${NAME_MAX} character`);
    const { registry } = catalogServer();
    // 65 characters: no edit distance is worked out, only the word matches are offered.
    expect(closeMatches(registry, `create_milestone_${'q'.repeat(48)}`)).toEqual(rankTools(registry, `create_milestone_${'q'.repeat(48)}`).slice(0, 5));
    expect(closeMatches(registry, 'create_milstone')).toEqual(['create_milestone']);
  });

  it('keeps a tool disabled or removed elsewhere out of reach, with the SDK\'s own refusal', async () => {
    const { server, registry } = catalogServer();
    const tools = Object.fromEntries(registry);
    // Disabled before the switch, disabled after it, and removed: none is one of the tools on-demand hides.
    tools.list_deals!.disable();
    enableToolsOnDemand(server, registry);
    tools.get_lead!.disable();
    tools.create_quote!.remove();
    expect(registry.has('create_quote')).toBe(false);

    const client = await connectTo(server);
    for (const name of ['list_deals', 'get_lead']) {
      const res = await client.callTool({ name: 'tool_call', arguments: { name, arguments: {} } });
      expect(res.isError, name).toBe(true);
      expect(textOf(res), name).toBe(`MCP error -32602: Tool ${name} disabled`);
      // A direct call is refused in the same words.
      expect(await client.callTool({ name, arguments: {} }), name).toEqual(res);
    }
    const removed = await client.callTool({ name: 'tool_call', arguments: { name: 'create_quote', arguments: {} } });
    expect(textOf(removed)).toContain('Unknown tool "create_quote"');
    expect(textOf(removed)).not.toContain('Close matches: create_quote');

    // The tools on-demand hid still run, and a search shows only what can run.
    expect(textOf(await client.callTool({ name: 'tool_call', arguments: { name: 'create_milestone', arguments: {} } }))).toBe('ran create_milestone');
    const found = JSON.parse(textOf(await client.callTool({ name: 'tool_search', arguments: { query: 'deal lead quote' } })));
    const names = found.tools.map((t: { name: string }) => t.name);
    expect(names.length).toBeGreaterThan(0);
    for (const gone of ['list_deals', 'get_lead', 'create_quote']) expect(names, gone).not.toContain(gone);
    expect([...JSON.parse(textOf(await client.callTool({ name: 'tool_search', arguments: { query: 'qwertyuiop' } }))).available]).not.toContain('list_deals');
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
