/** accept_suggestion waits for approval when the tool it runs may, pinned to what was read (plan 2026-12-24-003, R18). */
import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { SuggestionActionView, SuggestionView } from '@ordi/shared';
import { OrdiApiError, OrdiClient } from './client';
import { toolErrorReason, toolErrorText } from './format';
import { buildServer } from './server';
import type { ProposedCall } from './proposals';

const action = (over: Partial<SuggestionActionView>): SuggestionActionView => ({
  id: 'run', label: 'Run', href: null, tool: 'create_project', fields: [], editFirst: false, submitLabel: null, copyField: null, preview: null, needsApproval: false, rev: 'r1', ...over,
});
const view = (actions: SuggestionActionView[]): SuggestionView => ({
  id: 's1', kind: 'k', kindLabel: 'K', status: 'open', title: 'T', href: '/x', reasons: [], actions, today: true, seen: false,
  createdAt: '2026-12-24T09:00:00.000Z', snoozedUntil: null, error: null, outcome: null, canUndo: false,
});

async function connect(actions: SuggestionActionView[], confirming: boolean, refuse?: Error) {
  const posts: [string, unknown][] = [];
  const proposed: ProposedCall[] = [];
  const api = new OrdiClient({ baseUrl: 'http://test', token: 't' });
  api.get = async <T>() => view(actions) as T;
  api.post = async <T>(path: string, body: unknown) => {
    posts.push([path, body]);
    if (refuse) throw refuse;
    return { ...view(actions), status: 'accepted' } as T;
  };
  const server = buildServer(api, confirming ? { confirm: { propose: async (call) => { proposed.push(call); return { proposalId: 'p1', waitingOn: 'Olena' }; } } } : {});
  const client = new Client({ name: 'test', version: '0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  const accept = async (args: Record<string, unknown> = {}) => {
    const out = await client.callTool({ name: 'accept_suggestion', arguments: { suggestionId: 's1', action: 'run', rev: 'r1', ...args } }) as { isError?: boolean; content: { text: string }[] };
    return { failed: out.isError === true, text: out.content[0]!.text };
  };
  return { accept, posts, proposed };
}

describe('accept_suggestion', () => {
  it('runs an ordinary action at once, on an asking connection too', async () => {
    const { accept, posts, proposed } = await connect([action({})], true);
    expect(JSON.parse((await accept({ edits: { name: 'A' } })).text).status).toBe('accepted');
    expect(posts).toEqual([['/suggestions/s1/accept', { action: 'run', rev: 'r1', edits: { name: 'A' } }]]);
    expect(proposed).toEqual([]);
  });

  it('waits when the action it runs would, with the version it read; without the policy it runs', async () => {
    const send = [action({ id: 'look', href: '/x', tool: null, rev: null }), action({ id: 'send', tool: 'send_invoice', needsApproval: true, rev: 'r7' })];
    const asking = await connect(send, true);
    expect((await asking.accept({ action: 'send', rev: 'r7', edits: { text: 'Hi' } })).text).toContain('waits for Olena');
    expect(asking.posts).toEqual([]);
    expect(asking.proposed).toEqual([{ tool: 'accept_suggestion', target: 's1', arguments: { suggestionId: 's1', action: 'send', rev: 'r7', edits: { text: 'Hi' } } }]);
    const free = await connect(send, false);
    await free.accept({ action: 'send', rev: 'r7' });
    expect(free.posts).toHaveLength(1);
  });

  it('a suggestion that changed says to read it again, not a task', async () => {
    const { accept } = await connect([action({})], false, new OrdiApiError(409, 'version_conflict', 'Changed'));
    const out = await accept({ rev: 'r0' });
    expect(out).toMatchObject({ failed: true, text: expect.stringContaining('get_suggestion') });
    expect(out.text).not.toContain('get_task');
    // On an asking connection it is refused at once, not proposed to be refused on approval.
    const asking = await connect([action({ needsApproval: true })], true);
    expect(await asking.accept({ rev: 'r0' })).toMatchObject({ failed: true, text: expect.stringContaining('get_suggestion') });
    expect(asking.proposed).toEqual([]);
  });

  it('names its action and the rev it read, or nothing runs', async () => {
    const { accept, posts } = await connect([action({})], false);
    for (const args of [{ action: undefined }, { rev: undefined }, { rev: '' }]) expect((await accept(args)).failed, JSON.stringify(args)).toBe(true);
    expect(posts).toEqual([]);
  });
});

describe('suggestion settings', () => {
  const linked = (suggestions: boolean | null) => ({ data: [{ provider: 'telegram', bot: { username: 'b', url: 'u' }, link: suggestions === null ? null : { name: 'Ann', username: null, linkedAt: 'x', suggestions }, amounts: false }] });
  async function settings(mine: () => unknown) {
    const patches: [string, unknown][] = [];
    const api = new OrdiClient({ baseUrl: 'http://test', token: 't' });
    api.get = async <T>(path: string) => (path === '/messengers/mine' ? mine() : path === '/suggestions/kinds' ? { data: [] } : { mine: { dailyLimit: 3 }, workspace: {} }) as T;
    api.patch = async <T>(path: string, body: unknown) => { patches.push([path, body]); return (path.startsWith('/messengers/') ? linked((body as { suggestions: boolean }).suggestions) : { dailyLimit: 2 }) as T; };
    const client = new Client({ name: 'test', version: '0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await buildServer(api, {}).connect(b);
    await client.connect(a);
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const out = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: { text: string }[] };
      return out.isError ? out.content[0]!.text : JSON.parse(out.content[0]!.text);
    };
    return { call, patches, client };
  }

  it('say whether they go to a messenger too, and change that apart from the rest', async () => {
    const { call, patches } = await settings(() => linked(false));
    expect((await call('get_suggestion_settings')).messengers).toEqual([{ messenger: 'telegram', linked: true, suggestions: false }]);
    expect(await call('update_suggestion_settings', { messengers: { telegram: true } })).toEqual({ messengers: [{ messenger: 'telegram', linked: true, suggestions: true }] });
    expect(patches).toEqual([['/messengers/telegram/link', { suggestions: true }]]);
    await call('update_suggestion_settings', { dailyLimit: 2 });
    expect(patches.slice(1)).toEqual([['/suggestions/settings', { dailyLimit: 2 }]]);
    expect(await call('update_suggestion_settings', { scope: 'workspace', messengers: { telegram: true } })).toContain('each person');
    expect(await call('update_suggestion_settings', {})).toContain('Nothing to change');
    expect(patches).toHaveLength(2);
  });

  it('name both messengers they can go to, and say that it is one at a time', async () => {
    const { client } = await settings(() => linked(false));
    const { tools } = await client.listTools();
    const { description } = (tools.find((t) => t.name === 'update_suggestion_settings')!.inputSchema.properties as Record<string, { description: string }>).messengers!;
    expect(description).toContain('"telegram", "slack"');
    expect(description).toContain('one messenger at a time');
  });

  it('are read without the messengers by somebody who may not use the assistant', async () => {
    const { call } = await settings(() => { throw new OrdiApiError(403, 'forbidden', 'No'); });
    expect(await call('get_suggestion_settings')).toMatchObject({ mine: { dailyLimit: 3 }, messengers: [] });
  });
});

describe('toolErrorReason', () => {
  it('keeps the reason and drops the code and the advice to a model', () => {
    expect(toolErrorReason(toolErrorText(new OrdiApiError(400, 'validation_error', 'Validation failed', { field: 'name' })))).toBe('Validation failed (field: name).');
    expect(toolErrorReason(toolErrorText(new OrdiApiError(409, 'version_conflict', 'It has changed', { version: 4 })))).toBe('It has changed.');
    expect(toolErrorReason('Something plain')).toBe('Something plain');
  });

  it('shows the line the person has to write, and that recording as sent sends nothing', async () => {
    const answer = action({
      id: 'answer', label: 'Answer', editFirst: true, submitLabel: 'Copy and record as sent', copyField: 'text',
      fields: [{ key: 'text', kind: 'long_text', label: 'Your message', value: 'Hi. [Your answer]', edited: false, optional: false, fillIn: 'Your answer' }],
    });
    const { accept } = await connect([answer], false);
    const [shown] = JSON.parse((await accept({ action: 'answer' })).text).actions;
    expect(shown.fields).toEqual([{ key: 'text', label: 'Your message', kind: 'long_text', value: 'Hi. [Your answer]', writeFirst: '[Your answer]' }]);
    expect(shown.note).toBe('Copy and record as sent: ordi sends nothing itself. Accept only when the person has the text and sends it.');
  });
});

describe('schedule_sales_activity', () => {
  it('plans with a date, records with completed, and asks for one of the two', async () => {
    const posts: unknown[] = [];
    const api = new OrdiClient({ baseUrl: 'http://test', token: 't' });
    api.post = async <T>(path: string, body: unknown) => { posts.push([path, body]); return { id: 'a1' } as T; };
    const client = new Client({ name: 'test', version: '0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await buildServer(api, {}).connect(b);
    await client.connect(a);
    const call = async (args: Record<string, unknown>) => (await client.callTool({ name: 'schedule_sales_activity', arguments: args })).isError === true;
    const done = { leadId: 'l1', contactId: 'c1', type: 'follow_up', channel: 'Email', context: 'Hi', completed: true, leadStatus: 'waiting_reply' };
    expect(await call(done)).toBe(false);
    expect(posts).toEqual([['/sales-activities', done]]);
    expect(await call({ leadId: 'l1', type: 'follow_up' })).toBe(true);
    expect(await call({ leadId: 'l1', type: 'follow_up', dueAt: '2026-12-28T10:00:00Z' })).toBe(false);
  });
});
