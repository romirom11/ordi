/**
 * Every tool a client lists carries a title and read/write hints, and the
 * table they come from matches the catalog exactly: no tool served bare, no
 * entry left behind by a removed tool.
 */
import { describe, it, expect } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MCP_TOOLS, mcpCoreTools, mcpRunCoreTools } from '@ordi/shared';
import { ALWAYS_LOAD_META, buildServer, preloadOfQuery, type BuildServerOptions } from './server';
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
    for (const name of ['delete_workflow_status', 'remove_project_resource', 'update_kb_page', 'send_invoice']) {
      expect(byName.get(name)?.destructiveHint, name).toBe(true);
    }
    for (const name of ['search', 'list_tasks', 'get_task', 'list_project_secrets']) {
      expect(byName.get(name)?.readOnlyHint, name).toBe(true);
    }
    expect(byName.get('create_task')).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(byName.get('send_invoice')?.openWorldHint).toBe(true);
    expect(byName.get('list_tasks')?.openWorldHint).toBe(false);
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
    for (const tool of tools.filter((t) => !loaded.includes(t.name))) expect(tool._meta, tool.name).toBeUndefined();
    expect(loaded.length).toBeLessThan(tools.length / 5);
  });

  it('reads the run option only from exactly preload=run', () => {
    expect(preloadOfQuery('run')).toBe('run');
    for (const v of [undefined, null, '', 'Run', ' run', 'all']) expect(preloadOfQuery(v), String(v)).toBe('none');
  });
});
