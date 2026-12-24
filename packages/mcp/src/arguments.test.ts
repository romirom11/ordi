/**
 * ORD-55: a call with an argument the tool does not know is refused, naming
 * it and what the tool accepts, instead of being stripped and reported as a
 * success. And when the API refuses a request, the fields it refused reach
 * the model, not a bare "Validation failed".
 */
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildServer } from './server';
import { OrdiApiError, OrdiClient } from './client';
import { strictInputSchema } from './arguments';
import { toolErrorText, validationFieldsText } from './format';

interface Call { method: string; path: string; body?: unknown }

function fakeApi(calls: Call[], fail?: OrdiApiError): OrdiClient {
  const client = new OrdiClient({ baseUrl: 'http://test', token: 't' });
  const answer = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    calls.push({ method, path, body });
    if (fail) throw fail;
    return { id: 'ok', data: [] } as T;
  };
  client.get = <T>(path: string) => answer<T>('GET', path);
  client.post = <T>(path: string, body?: unknown) => answer<T>('POST', path, body);
  client.patch = <T>(path: string, body?: unknown) => answer<T>('PATCH', path, body);
  client.del = <T>(path: string) => answer<T>('DELETE', path);
  return client;
}

async function connect(api: OrdiClient) {
  const server = buildServer(api);
  const client = new Client({ name: 'test', version: '0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

const textOf = (res: Awaited<ReturnType<Client['callTool']>>): string =>
  (res.content as Array<{ type: string; text: string }>)[0]!.text;

describe('unknown arguments', () => {
  it('refuses a misspelled argument, names it and lists the accepted ones, and calls nothing', async () => {
    const calls: Call[] = [];
    const client = await connect(fakeApi(calls));
    const res = await client.callTool({ name: 'update_task_status', arguments: { taskId: 't1', statusId: 's1', staus: 'done' } });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('Unknown argument staus. Accepted arguments: taskId, statusId.');
    expect(calls).toEqual([]);
  });

  it('names every unknown argument at once', async () => {
    const client = await connect(fakeApi([]));
    const res = await client.callTool({ name: 'update_task_status', arguments: { taskId: 't1', statusId: 's1', a: 1, b: 2 } });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('Unknown arguments a, b.');
  });

  it('refuses an unknown key inside a nested object, with that object\'s fields', async () => {
    const calls: Call[] = [];
    const client = await connect(fakeApi(calls));
    const res = await client.callTool({
      name: 'create_quote',
      arguments: { companyId: 'c1', issueDate: '2026-11-01', items: [{ description: 'Design', quantity: 1, unitPrice: 100, vat: 20 }] },
    });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('Unknown argument items[0].vat. Accepted fields of items[0]: description, quantity, unitPrice, taxRate.');
    expect(calls).toEqual([]);
  });

  it('refuses arguments to a tool that takes none', async () => {
    const calls: Call[] = [];
    const client = await connect(fakeApi(calls));
    const res = await client.callTool({ name: 'list_users', arguments: { limit: 5 } });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('Unknown argument limit. Accepted arguments: none.');
    expect(calls).toEqual([]);
  });

  it('reports a wrong type by argument name rather than as JSON', async () => {
    const client = await connect(fakeApi([]));
    const res = await client.callTool({ name: 'log_time', arguments: { taskId: 't1', durationSeconds: 'an hour' } });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('durationSeconds: Expected number, received string');
    expect(textOf(res)).not.toContain('"code"');
  });

  it('still runs a correct call', async () => {
    const calls: Call[] = [];
    const client = await connect(fakeApi(calls));
    const res = await client.callTool({ name: 'update_task_status', arguments: { taskId: 't1', statusId: 's1' } });
    expect(res.isError).toBeFalsy();
    expect(calls).toEqual([{ method: 'PATCH', path: '/tasks/t1', body: { statusId: 's1' } }]);
  });

  it('advertises a valid object schema that refuses extra keys, nested ones too', async () => {
    const client = await connect(fakeApi([]));
    const { tools } = await client.listTools();
    for (const tool of tools) {
      expect(tool.inputSchema.type, tool.name).toBe('object');
      expect((tool.inputSchema as { additionalProperties?: unknown }).additionalProperties, tool.name).toBe(false);
    }
    const quote = tools.find((t) => t.name === 'create_quote')!.inputSchema as any;
    expect(quote.properties.items.items.additionalProperties).toBe(false);
    expect(quote.properties.items.items.required).toEqual(['description', 'quantity', 'unitPrice']);
  });
});

describe('strictInputSchema', () => {
  const schema = strictInputSchema(z.object({
    parentId: z.string().nullable().optional().describe('null makes it top-level'),
    links: z.array(z.object({ url: z.string() })).optional(),
    customFields: z.record(z.string(), z.unknown()).optional(),
  }));

  it('keeps null where a field accepts it, and records open to any key', () => {
    expect(schema.safeParse({ parentId: null, customFields: { platform: 'linkedin', rubric: null } }).success).toBe(true);
    expect(schema.shape.parentId.description).toBe('null makes it top-level');
  });

  it('does not make other fields nullable', () => {
    const res = schema.safeParse({ links: null });
    expect(res.success).toBe(false);
  });

  it('refuses unknown keys in array items', () => {
    const res = schema.safeParse({ links: [{ url: 'https://x.test', title: 'x' }] });
    expect(res.success).toBe(false);
    expect(res.error!.message).toContain('Unknown argument links[0].title. Accepted fields of links[0]: url.');
  });

  // No tool declares these today; a later one must not reopen the gap.
  it('refuses unknown keys behind a discriminated union, a lazy schema and a catchall', () => {
    const step = z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('email'), subject: z.string() }),
      z.object({ kind: z.literal('call'), minutes: z.number() }),
    ]);
    type Node = { name: string; children?: Node[] };
    const node: z.ZodType<Node> = z.lazy(() => z.object({ name: z.string(), children: z.array(node).optional() }));
    const s = strictInputSchema(z.object({
      step,
      tree: node,
      extra: z.object({}).catchall(z.object({ value: z.string() })),
    }));
    const ok = { step: { kind: 'email', subject: 'Hi' }, tree: { name: 'a', children: [{ name: 'b' }] }, extra: { any: { value: 'x' } } };
    expect(s.safeParse(ok).success).toBe(true);
    expect(s.safeParse({ ...ok, step: { kind: 'call', minutes: 5, typo: 1 } }).success).toBe(false);
    expect(s.safeParse({ ...ok, tree: { name: 'a', children: [{ name: 'b', typo: 1 }] } }).success).toBe(false);
    expect(s.safeParse({ ...ok, extra: { any: { value: 'x', typo: 1 } } }).success).toBe(false);
  });
});

describe('validation errors from the API', () => {
  const flattened = {
    formErrors: [],
    fieldErrors: { title: ['Required'], dueDate: ['Invalid date', 'Must be after startDate'] },
  };

  it('name the refused fields in the tool text', async () => {
    const client = await connect(fakeApi([], new OrdiApiError(400, 'validation_error', 'Validation failed', flattened)));
    const res = await client.callTool({ name: 'update_task_status', arguments: { taskId: 't1', statusId: 's1' } });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toBe(
      '[validation_error] Validation failed (title: Required; dueDate: Invalid date, Must be after startDate). '
      + 'The arguments did not pass validation; fix the field named above and call again.',
    );
  });

  it('name the field of a hand-written refusal', () => {
    const e = new OrdiApiError(400, 'validation_error', 'Unknown mail sender', { field: 'senderId' });
    expect(toolErrorText(e)).toContain('Unknown mail sender (field: senderId).');
  });

  it('stay bounded when every field fails', () => {
    const fieldErrors = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`field${i}`, ['x'.repeat(500)]]));
    const out = validationFieldsText({ formErrors: ['Something about the whole request'], fieldErrors });
    expect(out.length).toBeLessThan(900);
    expect(out).toMatch(/and \d+ more$/);
    expect(out).toContain('field0: ');
  });

  it('leave other errors as they were', () => {
    expect(toolErrorText(new OrdiApiError(404, 'not_found', 'Task not found', { field: 'taskId' })))
      .toBe('[not_found] Task not found. The id does not exist, was deleted, or the token cannot see it – list_projects / list_tasks show what is reachable.');
  });
});
