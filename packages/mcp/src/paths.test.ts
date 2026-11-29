/**
 * A value the model chose never changes which API path a tool reaches: the
 * tools encode it (apiPath), and OrdiClient refuses a path that would
 * resolve somewhere else (apiUrl), so `../tasks/<id>?` as a deal id cannot
 * turn PATCH /deals/:id into PATCH /tasks/<id>.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildServer } from './server';
import { OrdiClient, apiUrl } from './client';
import { apiPath, queryOf, raw } from './paths';

const BASE = 'http://test';
const EVIL = '../evil?x=1#y';

describe('apiPath', () => {
  it('encodes every value as one segment or query value', () => {
    expect(apiPath`/deals/${'../tasks/T1?'}`).toBe('/deals/..%2Ftasks%2FT1%3F');
    expect(apiPath`/search?q=${'a&b=c'}`).toBe('/search?q=a%26b%3Dc');
    expect(apiPath`/tasks/${42}`).toBe('/tasks/42');
  });

  it('passes raw parts as they are, and builds queries from values', () => {
    expect(apiPath`/tasks${raw('?a=1')}`).toBe('/tasks?a=1');
    expect(apiPath`/x${queryOf({ a: '1', b: undefined, c: '', d: 'p/q?' })}`).toBe('/x?a=1&d=p%2Fq%3F');
    expect(apiPath`/x${queryOf({})}`).toBe('/x');
  });
});

describe('apiUrl', () => {
  it('refuses a path that resolves elsewhere', () => {
    for (const path of [
      '/deals/../tasks/T1', '/deals/..', '/deals/./x', '/deals/%2e%2e/tasks/T1', '/deals/%2E./x', '/deals/.%2e/x',
      '/deals/x#y', '/deals\\..\\tasks', 'deals/x', '/deals/%zz',
    ]) expect(() => apiUrl(BASE, path), path).toThrow(/Nothing was sent/);
  });

  it('lets an ordinary path through, encoded values and queries included', () => {
    expect(apiUrl(BASE, '/tasks/ORD-12')).toBe('http://test/api/v1/tasks/ORD-12');
    expect(apiUrl(BASE, '/deals/..%2Ftasks%2FT1%3F')).toBe('http://test/api/v1/deals/..%2Ftasks%2FT1%3F');
    expect(apiUrl(BASE, '/search?q=caf%C3%A9&limit=5')).toBe('http://test/api/v1/search?q=caf%C3%A9&limit=5');
    expect(apiUrl(`${BASE}/`, '/tasks?')).toBe('http://test/api/v1/tasks?');
  });

  it('is what the client sends: a refused path makes no request', async () => {
    const client = new OrdiClient({ baseUrl: BASE, token: 't' });
    await expect(client.patch('/deals/../tasks/T1?', { title: 'x' })).rejects.toThrow(/Nothing was sent/);
    await expect(client.postForm('/attachments/..', new FormData())).rejects.toThrow(/Nothing was sent/);
  });
});

/** A value for each argument the schema declares, with EVIL in every free string. */
function argsFor(schema: any, evil: string, requiredOnly = false): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const valueOf = (prop: any): unknown => {
    if (!prop) return evil;
    if (prop.enum) return prop.enum[0];
    if (prop.anyOf) return valueOf(prop.anyOf.find((p: any) => p.type !== 'null') ?? prop.anyOf[0]);
    switch (prop.type) {
      case 'string': return evil;
      case 'number': case 'integer': return 1;
      case 'boolean': return false;
      case 'array': return [];
      case 'object': return {};
      default: return evil;
    }
  };
  const required = new Set<string>(schema?.required ?? []);
  for (const [key, prop] of Object.entries(schema?.properties ?? {})) if (!requiredOnly || required.has(key)) out[key] = valueOf(prop);
  return out;
}

describe('every tool', () => {
  it('sends a hostile value in any string argument encoded, never as path or query structure', async () => {
    const paths: { tool: string; path: string }[] = [];
    let current = '';
    const api = new OrdiClient({ baseUrl: BASE, token: 't' });
    const answer = async (path: string): Promise<any> => {
      paths.push({ tool: current, path });
      apiUrl(BASE, path); // throws on a path that would resolve elsewhere
      return { data: [], id: 'x1', version: 1, nextCursor: null };
    };
    api.get = answer;
    api.post = answer;
    api.patch = answer;
    api.del = answer;
    api.postForm = answer;
    const server = buildServer(api);
    const client = new Client({ name: 'test', version: '0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    for (const tool of (await client.listTools()).tools) {
      current = tool.name;
      // Every argument first; when a format check refuses one (a date, a
      // currency code), the required ones alone, so the path is still built.
      const before = paths.length;
      await client.callTool({ name: tool.name, arguments: argsFor(tool.inputSchema, EVIL) }).catch(() => {});
      if (paths.length === before) await client.callTool({ name: tool.name, arguments: argsFor(tool.inputSchema, EVIL, true) }).catch(() => {});
    }
    expect(paths.length).toBeGreaterThan(50);
    for (const { tool, path } of paths) {
      expect(path, tool).not.toContain('../evil');
      expect(path, tool).not.toContain('evil?');
      expect(path, tool).not.toContain('#');
      expect(() => apiUrl(BASE, path), `${tool}: ${path}`).not.toThrow();
    }
    // The ones the review reached around the approval with, among them.
    const reached = new Set(paths.map((p) => p.tool));
    for (const name of ['update_deal', 'cancel_sales_activity', 'update_milestone', 'record_payment', 'get_company']) {
      expect(reached, name).toContain(name);
    }
    expect(paths.find((p) => p.tool === 'update_deal')!.path).toBe('/deals/..%2Fevil%3Fx%3D1%23y');
  });
});

describe('the catalog source', () => {
  it('builds every API path with apiPath, never a bare template literal', () => {
    const dir = new URL('.', import.meta.url);
    const bare = /client\s*\.\s*(?:get|post|patch|del|postForm)(?:<[^()`]*?>)?\(\s*`/g;
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))) {
      const found = readFileSync(new URL(file, dir), 'utf8').match(bare) ?? [];
      expect(found, file).toEqual([]);
    }
  });
});
