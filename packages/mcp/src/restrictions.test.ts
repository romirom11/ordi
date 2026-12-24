/** The catalog of a messenger turn: what is not in it, directly and through tool_call, and results without amounts. */
import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { AMOUNTS_HIDDEN_NOTE, MCP_AUTOMATION_TOOLS, MCP_FINANCE_TOOLS, MCP_PAY_TOOLS, MCP_SECRET_TOOLS, MCP_TOOLS, PRIVATE_HIDDEN_NOTE } from '@ordi/shared';
import { buildServer, type BuildServerOptions } from './server';
import { OrdiApiError, OrdiClient } from './client';

const DEAL = { id: 'd1', title: 'Website', amount: '5000.00', currency: 'EUR' };
async function connect(options: BuildServerOptions, answer: unknown = DEAL) {
  const api = new OrdiClient({ baseUrl: 'http://test', token: 't' });
  api.get = (async () => answer) as never;
  const client = new Client({ name: 'test', version: '0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await buildServer(api, options).connect(b);
  await client.connect(a);
  return client;
}
const textOf = (res: any): string => res.content.map((c: any) => c.text).join('\n');
const call = (c: Client, name: string, args: Record<string, unknown>) => c.callTool({ name, arguments: args })
  .catch((e: Error) => ({ isError: true, content: [{ type: 'text', text: e.message }] }));

describe('without amounts', () => {
  const restrict = { amounts: false };

  it('lists every tool but the finance, the secrets and the automation ones', async () => {
    const all = (await (await connect({})).listTools()).tools.map((t) => t.name);
    const listed = (await (await connect({ restrict })).listTools()).tools.map((t) => t.name);
    const gone = [...MCP_FINANCE_TOOLS, ...MCP_SECRET_TOOLS, ...MCP_AUTOMATION_TOOLS] as string[];
    for (const name of gone) expect(Object.keys(MCP_TOOLS)).toContain(name);
    expect(listed).toEqual(all.filter((n) => !gone.includes(n)));
  });

  it('proposes and runs no finance tool, through tool_call either', async () => {
    const proposed: unknown[] = [];
    const confirm = { propose: async (c: unknown) => { proposed.push(c); return { proposalId: 'p', waitingOn: 'Ann' }; } };
    const direct = await connect({ restrict, confirm });
    const proxied = await connect({ restrict, confirm, tools: 'on-demand' });
    for (const name of ['send_invoice', 'cancel_invoice', 'get_finance_summary', 'check_project_secret']) {
      expect((await call(direct, name, { invoiceId: 'i1' })).isError, name).toBe(true);
      expect((await call(proxied, 'tool_call', { name, arguments: { invoiceId: 'i1' } })).isError, name).toBe(true);
      expect(textOf(await call(proxied, 'tool_search', { query: name }))).not.toContain(`"${name}"`);
    }
    expect(proposed).toEqual([]);
  });

  it('takes the amount out of a result and says so, directly and through tool_call', async () => {
    for (const res of [
      await call(await connect({ restrict }), 'get_deal', { dealId: 'd1' }),
      await call(await connect({ restrict, tools: 'on-demand' }), 'tool_call', { name: 'get_deal', arguments: { dealId: 'd1' } }),
    ]) {
      expect(textOf(res)).toContain('Website');
      expect(textOf(res)).not.toContain('5000');
      expect(textOf(res)).toContain(AMOUNTS_HIDDEN_NOTE);
    }
  });
});

it('with amounts, leaves out the secrets and the automation tools and those that need finance.read_costs', async () => {
  const client = await connect({ restrict: { amounts: true } });
  const { tools } = await client.listTools();
  const all = (await (await connect({})).listTools()).tools;
  const gone = all.map((t) => t.name).filter((n) => !tools.some((t) => t.name === n));
  expect(gone.sort()).toEqual([...MCP_SECRET_TOOLS, ...MCP_PAY_TOOLS, ...MCP_AUTOMATION_TOOLS].sort());
  expect(tools.filter((t) => /requires finance\.read_costs/.test(t.description ?? '')).map((t) => t.name)).toEqual([]);
  expect(textOf(await call(client, 'get_deal', { dealId: 'd1' }))).toContain('5000');
});

it.each([true, false])('takes private data out of the people tools\' results, amounts shown: %s', async (amounts) => {
  const leave = { id: 'l1', employeeName: 'Ann', fromDate: '2026-12-28', toDate: '2026-12-30', status: 'pending', reason: 'Surgery', leaveTypeName: 'Sick leave', decisionComment: 'Get well', newField: 'who knows' };
  for (const tools of [undefined, 'on-demand'] as const) {
    const client = await connect({ restrict: { amounts }, tools }, { data: [leave] });
    const text = textOf(await (tools ? call(client, 'tool_call', { name: 'list_pending_leave', arguments: {} }) : call(client, 'list_pending_leave', {})));
    expect(JSON.parse(text.split('\n')[0]!)).toEqual({ data: [{ id: 'l1', employeeName: 'Ann', fromDate: '2026-12-28', toDate: '2026-12-30', status: 'pending' }] });
    expect(text).toContain(PRIVATE_HIDDEN_NOTE);
  }
  // Everywhere else the tool answers as before.
  expect(textOf(await call(await connect({}, { data: [leave] }), 'list_pending_leave', {}))).toContain('Surgery');
  expect(textOf(await call(await connect({ restrict: { amounts } }, { data: [{ id: 'l1', version: 1 }] }), 'list_pending_leave', {}))).not.toContain(PRIVATE_HIDDEN_NOTE);
});

it('leaves an error readable: only the amount in it goes', async () => {
  const api = new OrdiClient({ baseUrl: 'http://test', token: 't' });
  api.get = (async () => { throw new OrdiApiError(422, 'domain_rule', 'The deal is closed at 5 000 EUR'); }) as never;
  const client = new Client({ name: 'test', version: '0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await buildServer(api, { restrict: { amounts: false } }).connect(b);
  await client.connect(a);
  expect(textOf(await call(client, 'get_deal', { dealId: 'd1' }))).toContain('[domain_rule] The deal is closed at [amount hidden]');
});
