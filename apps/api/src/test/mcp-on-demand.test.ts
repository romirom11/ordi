/**
 * Tools on demand at the hosted endpoint: `?tools=on-demand` on the MCP URL
 * survives the OAuth flow an MCP client walks, the connection then lists the
 * core tools plus tool_search and tool_call, and a tool the caller may not use
 * fails through tool_call exactly as it does when called directly.
 *
 * The OAuth half runs the MCP SDK's own client (discovery, registration,
 * PKCE, token exchange) against the API listening on a real port, then
 * connects over Streamable HTTP with the token it got – the route needs
 * Node's req/res, which app.request() does not provide.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { AddressInfo } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { auth, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthClientInformationMixed, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { buildServer } from '@ordi/mcp/server';
import { OrdiClient, OrdiApiError } from '@ordi/mcp/client';
import { MCP_PRELOAD_PARAM, MCP_PRELOAD_RUN, MCP_TOOLS, mcpCoreTools, mcpRunCoreTools } from '@ordi/shared';
import { app, resetDb, seedRolesAndUsers, reqAs, json } from './helpers';

let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;
let http: ServerType;
let origin = '';

beforeAll(async () => {
  await resetDb();
  users = await seedRolesAndUsers();
  http = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((resolve) => (http.listening ? resolve() : http.once('listening', () => resolve())));
  origin = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => http.close(() => resolve()));
});

/** The parts of an MCP client's OAuth state the SDK asks for, kept in memory. */
function memoryProvider(): OAuthClientProvider & { authorizationUrl?: URL; saved?: OAuthTokens } {
  let info: OAuthClientInformationMixed | undefined;
  let verifier = '';
  const provider: OAuthClientProvider & { authorizationUrl?: URL; saved?: OAuthTokens } = {
    get redirectUrl() { return 'http://127.0.0.1:33418/callback'; },
    get clientMetadata() {
      return { client_name: 'On-demand test client', redirect_uris: ['http://127.0.0.1:33418/callback'], token_endpoint_auth_method: 'none' };
    },
    state: () => 'st',
    clientInformation: () => info,
    saveClientInformation: (i) => { info = i; },
    tokens: () => provider.saved,
    saveTokens: (t) => { provider.saved = t; },
    redirectToAuthorization: (url) => { provider.authorizationUrl = url; },
    saveCodeVerifier: (v) => { verifier = v; },
    codeVerifier: () => verifier,
  };
  return provider;
}

/** Walks the OAuth flow for this MCP URL as the owner, the way a client does, and returns the client's provider holding the token. */
async function signIn(mcpUrl: string) {
  const provider = memoryProvider();
  expect(await auth(provider, { serverUrl: mcpUrl })).toBe('REDIRECT');
  const authorize = provider.authorizationUrl!;
  const approved = await json(reqAs(users.owner!.cookie).post('/oauth/approve', {
    clientId: authorize.searchParams.get('client_id'),
    redirectUri: authorize.searchParams.get('redirect_uri'),
    state: authorize.searchParams.get('state'),
    codeChallenge: authorize.searchParams.get('code_challenge'),
    codeChallengeMethod: 'S256',
  }));
  const code = new URL(approved.redirectTo).searchParams.get('code')!;
  expect(await auth(provider, { serverUrl: mcpUrl, authorizationCode: code })).toBe('AUTHORIZED');
  return provider;
}

async function listOverHttp(mcpUrl: string, provider: OAuthClientProvider) {
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), { authProvider: provider }));
  try {
    return (await client.listTools()).tools.map((t) => t.name).sort();
  } finally {
    await client.close();
  }
}

describe('the on-demand option through OAuth', () => {
  it('the 401 and the resource metadata repeat the option, and nothing else changes without it', async () => {
    const res = await fetch(`${origin}/api/v1/mcp?tools=on-demand`, { method: 'POST', body: '{}' });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain(`${origin}/api/v1/.well-known/oauth-protected-resource?tools=on-demand`);
    const pr = await (await fetch(`${origin}/.well-known/oauth-protected-resource/api/v1/mcp?tools=on-demand`)).json() as any;
    expect(pr.resource).toBe(`${origin}/api/v1/mcp?tools=on-demand`);

    const plain = await fetch(`${origin}/api/v1/mcp`, { method: 'POST', body: '{}' });
    expect(plain.headers.get('www-authenticate')).toContain(`resource_metadata="${origin}/api/v1/.well-known/oauth-protected-resource"`);
    expect(((await (await fetch(`${origin}/.well-known/oauth-protected-resource`)).json()) as any).resource).toBe(`${origin}/api/v1/mcp`);
  });

  it('the metadata URL the 401 names answers with the on-demand resource', async () => {
    const res = await fetch(`${origin}/api/v1/mcp?tools=on-demand`, { method: 'POST', body: '{}' });
    expect(res.status).toBe(401);
    const named = /resource_metadata="([^"]+)"/.exec(res.headers.get('www-authenticate') ?? '')?.[1];
    expect(named).toBe(`${origin}/api/v1/.well-known/oauth-protected-resource?tools=on-demand`);
    const metadata = await fetch(named!);
    expect(metadata.status).toBe(200);
    expect(((await metadata.json()) as any).resource).toBe(`${origin}/api/v1/mcp?tools=on-demand`);
  });

  it('only exactly tools=on-demand turns the mode on, so the mode and the advertised resource agree', async () => {
    const provider = await signIn(`${origin}/api/v1/mcp`);
    for (const value of ['On-Demand', 'ON-DEMAND', '%20on-demand', 'on-demand%20', 'all']) {
      const url = `${origin}/api/v1/mcp?tools=${value}`;
      const res = await fetch(url, { method: 'POST', body: '{}' });
      expect(res.headers.get('www-authenticate'), value).toContain(`resource_metadata="${origin}/api/v1/.well-known/oauth-protected-resource"`);
      const pr = await (await fetch(`${origin}/.well-known/oauth-protected-resource/api/v1/mcp?tools=${value}`)).json() as any;
      expect(pr.resource, value).toBe(`${origin}/api/v1/mcp`);
      // No option in the resource, no option in the mode: every tool is listed.
      expect(await listOverHttp(url, provider), value).toEqual(Object.keys(MCP_TOOLS).sort());
    }
  });

  it('a client that signs in on the on-demand URL keeps getting the on-demand list', async () => {
    const mcpUrl = `${origin}/api/v1/mcp?tools=on-demand`;
    const provider = await signIn(mcpUrl);
    // The resource the client asked a token for is the URL it was given, option included.
    expect(provider.authorizationUrl!.searchParams.get('resource')).toBe(mcpUrl);
    expect(provider.saved?.access_token).toMatch(/^ordi_/);

    expect(await listOverHttp(mcpUrl, provider)).toEqual([...mcpCoreTools(), 'tool_call', 'tool_search'].sort());
    // The same token on the plain URL lists everything: the option is the URL's, not the token's.
    expect(await listOverHttp(`${origin}/api/v1/mcp`, provider)).toEqual(Object.keys(MCP_TOOLS).sort());
  });
});

describe('the loading hint of an agent run (ORD-65)', () => {
  /** Tool name to its _meta, as a client connected over HTTP lists them. */
  async function metaOverHttp(mcpUrl: string, provider: OAuthClientProvider) {
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), { authProvider: provider }));
    try {
      return new Map((await client.listTools()).tools.map((t) => [t.name, t._meta]));
    } finally {
      await client.close();
    }
  }

  it('a normal connection lists no tool as always loaded; ?preload=run lists the run\'s core tools so, and the same tools', async () => {
    const provider = await signIn(`${origin}/api/v1/mcp`);
    const plain = await metaOverHttp(`${origin}/api/v1/mcp`, provider);
    expect([...plain.values()].filter((m) => m !== undefined)).toEqual([]);
    const run = await metaOverHttp(`${origin}/api/v1/mcp?${MCP_PRELOAD_PARAM}=${MCP_PRELOAD_RUN}`, provider);
    expect([...run.keys()].sort()).toEqual([...plain.keys()].sort());
    expect([...run].filter(([, m]) => m?.['anthropic/alwaysLoad'] === true).map(([name]) => name).sort()).toEqual([...mcpRunCoreTools()].sort());
    // Only exactly preload=run.
    const loose = await metaOverHttp(`${origin}/api/v1/mcp?${MCP_PRELOAD_PARAM}=Run`, provider);
    expect([...loose.values()].filter((m) => m !== undefined)).toEqual([]);
  });
});

/** An OrdiClient that speaks to the test app as the person whose session cookie it carries. */
function clientFor(cookie: string): OrdiClient {
  const client = new OrdiClient({ baseUrl: 'http://test', token: 'session' });
  const call = async (method: string, path: string, body?: unknown): Promise<any> => {
    const res = await app.request(`/api/v1${path}`, {
      method,
      headers: { cookie, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    const data = text ? JSON.parse(text) : {};
    if (!res.ok) {
      const error = data?.error ?? {};
      throw new OrdiApiError(res.status, error.code ?? 'http_error', error.message ?? `HTTP ${res.status}`, error.details);
    }
    return data;
  };
  client.get = (path) => call('GET', path);
  client.post = (path, body) => call('POST', path, body);
  client.patch = (path, body) => call('PATCH', path, body);
  return client;
}

async function connect(cookie: string, tools: 'all' | 'on-demand') {
  const server = buildServer(clientFor(cookie), { tools });
  const client = new Client({ name: 'test-agent', version: '0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

describe('tool_call against the real API', () => {
  it('a member without finance access is refused the same way directly and through tool_call', async () => {
    const direct = await connect(users.member!.cookie, 'all');
    const proxied = await connect(users.member!.cookie, 'on-demand');
    for (const name of ['get_receivables_aging', 'list_overdue_invoices']) {
      const viaDirect = await direct.callTool({ name, arguments: {} });
      const viaProxy = await proxied.callTool({ name: 'tool_call', arguments: { name, arguments: {} } });
      expect(viaDirect.isError, name).toBe(true);
      expect((viaDirect.content as any)[0].text, name).toContain('[forbidden]');
      expect(viaProxy, name).toEqual(viaDirect);
    }
  });

  it('the finance role gets the answer through tool_call', async () => {
    const proxied = await connect(users.finance!.cookie, 'on-demand');
    const res = await proxied.callTool({ name: 'tool_call', arguments: { name: 'get_receivables_aging', arguments: {} } });
    expect(res.isError).toBeFalsy();
  });
});
