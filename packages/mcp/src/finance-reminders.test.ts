/** Payment reminder rules over MCP: read in words, written as the screen writes them, and asked about when they would email clients. */
import { describe, it, expect } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildServer, type ProposedCall } from './server';
import { OrdiClient } from './client';

const updatedAt = '2026-12-01T09:00:00.000Z';
const RULES = [{ id: 'a', offsetDays: -3, active: true, updatedAt }, { id: 'b', offsetDays: 0, active: false, updatedAt }, { id: 'c', offsetDays: 1, active: true, updatedAt }];
const LETTERS = { en: { before: { subject: 'Reminder' }, after: { subject: 'Overdue' } }, uk: { before: { subject: 'Нагадування' }, after: { subject: 'Прострочено' } } };

async function connect(asks = false) {
  const api = new OrdiClient({ baseUrl: 'http://test', token: 't' });
  const writes: [string, string, unknown?][] = [];
  const proposed: ProposedCall[] = [];
  api.get = async (path: string): Promise<any> => (path === '/reminder-rules/preview' ? LETTERS : { data: RULES, mailConfigured: true });
  api.post = async (path: string, body?: unknown): Promise<any> => { writes.push(['post', path, body]); return { id: 'c' }; };
  api.patch = async (path: string, body?: unknown): Promise<any> => { writes.push(['patch', path, body]); return { ok: true }; };
  api.del = async (path: string): Promise<any> => { writes.push(['del', path]); return { ok: true }; };
  const client = new Client({ name: 'test', version: '0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await buildServer(api, asks ? { confirm: { propose: async (c) => { proposed.push(c); return { proposalId: 'p1', waitingOn: 'Olena' }; } } } : {}).connect(serverTransport);
  await client.connect(clientTransport);
  const text = async (name: string, args: Record<string, unknown> = {}) => ((await client.callTool({ name, arguments: args })).content as any)[0].text as string;
  return { text, call: async (name: string, args?: Record<string, unknown>) => JSON.parse(await text(name, args)), writes, proposed };
}

describe('payment reminder rules', () => {
  it('reads them in words', async () => {
    const { call } = await connect();
    expect(await call('list_reminder_rules')).toEqual({ mailConfigured: true, rules: [
      { id: 'a', when: '3 days before the due date', days: -3, active: true },
      { id: 'b', when: 'On the due date', days: 0, active: false },
      { id: 'c', when: '1 day after the due date', days: 1, active: true },
    ] });
  });

  it('shows the letter in both languages', async () => {
    const { call, writes } = await connect(true);
    expect(await call('preview_payment_reminder')).toEqual(LETTERS);
    expect(writes).toEqual([]);
  });

  it('adds, changes and deletes', async () => {
    const { call, text, writes } = await connect();
    expect(await call('set_reminder_rule', { days: 1 })).toMatchObject({ id: 'c', when: '1 day after the due date' });
    await call('set_reminder_rule', { ruleId: 'a', days: -5 });
    await call('set_reminder_rule', { ruleId: 'a', active: false });
    await call('delete_reminder_rule', { ruleId: 'b' });
    expect(await text('set_reminder_rule', { active: true })).toMatch(/needs days/);
    expect(writes).toEqual([
      ['post', '/reminder-rules', { offsetDays: 1 }], ['patch', '/reminder-rules/a', { offsetDays: -5 }],
      ['patch', '/reminder-rules/a', { active: false }], ['del', '/reminder-rules/b'],
    ]);
  });

  it('under the confirm policy waits for a person, except to turn a rule off', async () => {
    const { call, text, writes, proposed } = await connect(true);
    expect((await call('set_reminder_rule', { days: 7 })).proposed).toBe(true);
    expect((await call('set_reminder_rule', { ruleId: 'b', active: true })).proposed).toBe(true);
    expect((await call('delete_reminder_rule', { ruleId: 'b' })).proposed).toBe(true);
    // Tied to the rule as it was read; a call names no other state of it.
    expect(proposed.map((p) => p.arguments)).toEqual([{ days: 7 }, { ruleId: 'b', active: true, expectedUpdatedAt: updatedAt }, { ruleId: 'b' }]);
    expect(await text('set_reminder_rule', { ruleId: 'b', active: true, expectedUpdatedAt: '2026-12-02T09:00:00.000Z' })).toMatch(/changed since then/);
    expect(await text('set_reminder_rule', { ruleId: 'gone', active: true })).toMatch(/not found/);
    expect(proposed).toHaveLength(3);
    expect(writes).toEqual([]);
    await call('set_reminder_rule', { ruleId: 'a', active: false });
    expect(writes).toHaveLength(1);
  });

  it('an approved change carries what it was tied to', async () => {
    const { call, writes } = await connect();
    await call('set_reminder_rule', { ruleId: 'b', active: true, expectedUpdatedAt: updatedAt });
    expect(writes).toEqual([['patch', '/reminder-rules/b', { active: true, expectedUpdatedAt: updatedAt }]]);
  });
});
