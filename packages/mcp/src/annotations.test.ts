/**
 * Every tool a client lists carries a title and read/write hints, and the
 * table they come from matches the catalog exactly: no tool served bare, no
 * entry left behind by a removed tool.
 */
import { describe, it, expect } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MCP_TOOLS, mcpCoreTools, mcpRunCoreTools } from '@ordi/shared';
import { ALWAYS_LOAD_META, MAX_RESULT_SIZE_META, RUN_MAX_RESULT_CHARS, RUN_RESULT_CUT_CHARS, buildServer, preloadOfQuery, type BuildServerOptions } from './server';
import { OrdiClient } from './client';

async function listTools(options?: BuildServerOptions) {
  const server = buildServer(new OrdiClient({ baseUrl: 'http://test', token: 't' }), options);
  const client = new Client({ name: 'test', version: '0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return (await client.listTools()).tools;
}

describe('tool annotations', () => {
  it('the table and the served catalog name the same tools', async () => {
    const served = (await listTools()).map((t) => t.name).sort();
    expect(served).toEqual(Object.keys(MCP_TOOLS).sort());
  });

  it('every tool has a title and says whether it reads or writes', async () => {
    for (const tool of await listTools()) {
      expect(tool.name.length, tool.name).toBeLessThanOrEqual(64);
      expect(tool.title, tool.name).toBeTruthy();
      expect(tool.annotations?.title, tool.name).toBe(tool.title);
      expect(typeof tool.annotations?.readOnlyHint, tool.name).toBe('boolean');
      expect(typeof tool.annotations?.destructiveHint, tool.name).toBe('boolean');
      // A tool that only reads cannot also destroy.
      expect(tool.annotations?.readOnlyHint && tool.annotations?.destructiveHint, tool.name).toBe(false);
    }
  });

  it('marks deleting, rewriting and emailing as destructive, and lookups as read-only', async () => {
    const byName = new Map((await listTools()).map((t) => [t.name, t.annotations]));
    for (const name of ['delete_workflow_status', 'remove_project_resource', 'update_kb_page', 'send_invoice', 'send_invoice_reminder']) {
      expect(byName.get(name)?.destructiveHint, name).toBe(true);
    }
    for (const name of ['search', 'list_tasks', 'get_task', 'list_project_secrets']) {
      expect(byName.get(name)?.readOnlyHint, name).toBe(true);
    }
    expect(byName.get('create_task')).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(byName.get('send_invoice')?.openWorldHint).toBe(true);
    expect(byName.get('send_invoice_reminder')?.openWorldHint).toBe(true);
    expect(byName.get('preview_invoice_reminder')).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(byName.get('list_tasks')?.openWorldHint).toBe(false);
  });

  it('does not call update_brand idempotent: a fact it adds is added again on a second call', async () => {
    const byName = new Map((await listTools()).map((t) => [t.name, t.annotations]));
    expect(byName.get('update_brand')).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
    expect(byName.get('get_brand')?.idempotentHint).toBe(true);
  });

  it('marks setting a brand up as plain writes, deletes as destructive, and approving a publication a write (content plan KD6, KD8 revised)', async () => {
    const byName = new Map((await listTools()).map((t) => [t.name, t]));
    for (const name of ['create_brand', 'update_brand', 'add_brand_account', 'update_brand_account', 'set_rubrics', 'create_network', 'update_network',
      'approve_content', 'return_content', 'pause_content', 'comment_on_content', 'update_idea', 'update_asset', 'reject_asset_version']) {
      expect(byName.get(name)?.annotations, name).toMatchObject({ readOnlyHint: false, destructiveHint: false, openWorldHint: false });
    }
    for (const name of ['delete_brand', 'delete_content', 'delete_idea', 'delete_asset']) {
      expect(byName.get(name)?.annotations, name).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    }
    // Setting the same rubrics, account or asset fields again leaves the same state.
    for (const name of ['set_rubrics', 'update_brand_account', 'update_network', 'update_idea', 'update_asset']) {
      expect(byName.get(name)?.annotations?.idempotentHint, name).toBe(true);
    }
    // Publishing leaves ordi for good; connecting a channel can be undone, and reaches Telegram.
    expect(byName.get('publish_content_now')?.annotations).toMatchObject({ destructiveHint: true, openWorldHint: true });
    expect(byName.get('connect_channel')?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, openWorldHint: true });
    expect(byName.get('settle_content_delivery')?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, openWorldHint: false });
    // A link can be revoked, and sends nothing by itself.
    expect(byName.get('create_review_link')?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, openWorldHint: false });
    expect(byName.get('revoke_review_link')?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
    expect(byName.get('list_networks')?.annotations).toMatchObject({ title: 'List content networks', readOnlyHint: true });
    expect(byName.get('approve_content')?.title).toBe('Approve publications');
    expect(byName.get('set_rubrics')?.title).toBe('Set a brand\'s rubrics');
  });

  it('marks the idea and balance lookups read-only, and adding or taking an idea a plain write (content plan U5)', async () => {
    const byName = new Map((await listTools()).map((t) => [t.name, t]));
    for (const name of ['list_ideas', 'get_rubric_balance']) {
      expect(byName.get(name)?.annotations, name).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true });
    }
    for (const name of ['create_idea', 'idea_to_content']) {
      // Neither is idempotent: a second call adds a second idea, or is refused as taken.
      expect(byName.get(name)?.annotations, name).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
    }
    expect(byName.get('idea_to_content')?.title).toBe('Make a publication of an idea');
    expect(byName.get('get_rubric_balance')?.title).toBe('Get a brand\'s rubric balance');
  });

  it('marks the writing brief read-only: it saves nothing (plan 2026-12-24-004, U2)', async () => {
    const tool = (await listTools()).find((t) => t.name === 'get_writing_brief');
    expect(tool).toMatchObject({ title: 'Get a writing brief for a publication', annotations: { readOnlyHint: true, destructiveHint: false } });
  });

  it('marks the media library tools: listing reads, uploading writes, attaching and detaching may withdraw an approval', async () => {
    const byName = new Map((await listTools()).map((t) => [t.name, t]));
    expect(byName.get('list_assets')).toMatchObject({ title: 'List media assets', annotations: { readOnlyHint: true, destructiveHint: false } });
    expect(byName.get('upload_asset')).toMatchObject({ title: 'Upload a media asset', annotations: { readOnlyHint: false, destructiveHint: false } });
    for (const name of ['attach_asset_to_content', 'detach_asset_from_content']) {
      expect(byName.get(name)?.annotations, name).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
    }
  });

  it('lists no loading hint on a normal connection: a person\'s Claude Code defers every ordi tool (ORD-65)', async () => {
    for (const tool of await listTools()) expect(tool._meta, tool.name).toBeUndefined();
  });

  it('lists an agent run\'s core tools as always loaded on a run connection, and leaves the rest to the client\'s tool search', async () => {
    const tools = await listTools({ preload: 'run' });
    const loaded = tools.filter((t) => t._meta?.[ALWAYS_LOAD_META] === true).map((t) => t.name).sort();
    expect(loaded).toEqual([...mcpRunCoreTools()].sort());
    // The core set, and the tools the agent brief names.
    expect(loaded).toEqual([...mcpCoreTools(), 'list_users', 'list_project_secrets'].sort());
    for (const name of ['get_task', 'comment_on_task', 'ask_for_input', 'add_task_link', 'update_task_status', 'check_project_secret', 'upload_attachment', 'search']) {
      expect(loaded, name).toContain(name);
    }
    for (const tool of tools.filter((t) => !loaded.includes(t.name))) expect(tool._meta?.[ALWAYS_LOAD_META], tool.name).toBeUndefined();
    expect(loaded.length).toBeLessThan(tools.length / 5);
  });

  it('lets every tool of a run connection keep a long result inline, past Claude Code\'s 50 000 characters (ORD-78)', async () => {
    for (const tool of await listTools({ preload: 'run' })) expect(tool._meta?.[MAX_RESULT_SIZE_META], tool.name).toBe(RUN_MAX_RESULT_CHARS);
    // The CLI takes at most 500 000; the connection's own cut leaves room for its note.
    expect(RUN_MAX_RESULT_CHARS).toBeLessThanOrEqual(500_000);
    expect(RUN_MAX_RESULT_CHARS - RUN_RESULT_CUT_CHARS).toBeGreaterThanOrEqual(1_000);
  });

  it('cuts a result past the limit on a run connection, with a note on reading the rest, and leaves it whole on any other (ORD-78)', async () => {
    const long = { results: Array.from({ length: 3_000 }, (_, i) => ({ id: `t${i}`, title: 'x'.repeat(100) })) };
    const searchOn = async (options?: BuildServerOptions) => {
      const api = new OrdiClient({ baseUrl: 'http://test', token: 't' });
      api.get = async <T>() => long as T;
      const server = buildServer(api, options);
      const client = new Client({ name: 'test', version: '0' });
      const [a, b] = InMemoryTransport.createLinkedPair();
      await server.connect(b);
      await client.connect(a);
      return (await client.callTool({ name: 'search', arguments: { query: 'x' } })).content as Array<{ type: string; text: string }>;
    };
    const whole = JSON.stringify(long).length;
    expect(whole).toBeGreaterThan(RUN_RESULT_CUT_CHARS);
    const plain = await searchOn();
    expect(plain).toHaveLength(1);
    expect(plain[0]!.text.length).toBe(whole);
    const run = await searchOn({ preload: 'run' });
    expect(run.map((b) => b.text.length).reduce((x, y) => x + y)).toBeLessThan(RUN_MAX_RESULT_CHARS);
    expect(run[0]!.text).toBe(JSON.stringify(long).slice(0, RUN_RESULT_CUT_CHARS));
    expect(run.at(-1)!.text).toBe(`[Result cut at ${RUN_RESULT_CUT_CHARS} of ${whole} characters. Call the tool again with a filter, a smaller limit or its cursor to read the rest.]`);
    // A result within the limit is untouched.
    long.results.length = 10;
    expect((await searchOn({ preload: 'run' }))[0]!.text).toBe(JSON.stringify(long));
  });

  it('reads the run option only from exactly preload=run', () => {
    expect(preloadOfQuery('run')).toBe('run');
    for (const v of [undefined, null, '', 'Run', ' run', 'all']) expect(preloadOfQuery(v), String(v)).toBe('none');
  });
});
