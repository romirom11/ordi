/**
 * Hosted MCP: the same tool catalog the stdio binary serves, exposed over
 * Streamable HTTP at /api/v1/mcp with OAuth discovery. An MCP client pointed
 * at that URL gets a 401 with resource metadata, walks the OAuth flow
 * (oauth.routes.ts), and comes back with a Bearer token – the person just
 * logs in, no token copying.
 *
 * Stateless mode: a fresh server+transport pair per request, no session ids.
 * The tools call the REST API back over localhost with the caller's own
 * token, so permissions resolve exactly like any other API request.
 *
 * `?preload=run`, on an agent run's URL, lists the run's core tools as always
 * loaded, so Claude Code has them from the first turn (ORD-65).
 *
 * A token whose confirm policy is `irreversible` (an agent run with "Ask
 * before irreversible actions") gets the catalog with a confirm policy: a
 * destructive tool call is stored as a proposal for a person to approve
 * instead of running (domains/agents/proposals.ts, plan 2026-11-28-001 KTD2).
 * So does every token of a person's own agent whose owner switched on
 * "Ask before irreversible actions" (external_agents.confirm_irreversible),
 * read on each request. With that off, one kind of its calls still waits: an
 * automation it wants saved, which would run with access it does not have
 * (domains/automations/access.ts). Every other token – personal, OAuth,
 * external – has policy `none` and behaves as before.
 *
 * A dry run's token (api_tokens.dry_run, plan 2026-12-24-003, R24) gets the
 * catalog with every tool that is not a read recording its call instead of
 * running (packages/mcp/src/dry-run.ts). It comes before any confirm policy.
 *
 * A token of a turn held in a messenger carries a `restriction` (plan
 * 2026-12-24-006, KTD8): its catalog has no secrets or pay tools, its results no
 * private data of people and, while amounts are off, no finance tools and no
 * amounts in any result. Whether that turn's answer goes to the messenger is
 * asked apart: the same conversation can go on in the app.
 *
 * `?tools=on-demand` on the URL lists only the core tools plus tool_search
 * and tool_call (packages/mcp/src/on-demand.ts). The option lives in the URL
 * the client was given, so every request carries it, before sign-in and
 * after: the OAuth flow never rewrites that URL, and the 401 and the resource
 * metadata repeat the option back, so a client that compares its URL with the
 * advertised resource finds the two the same.
 */
import { Hono, type Context } from 'hono';
import { RESPONSE_ALREADY_SENT } from '@hono/node-server/utils/response';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { buildServer, preloadOfQuery, toolsModeOfQuery, type BuildServerOptions } from '@ordi/mcp/server';
import { MCP_PRELOAD_PARAM, MCP_TOOLS_ON_DEMAND, MCP_TOOLS_PARAM } from '@ordi/shared';
import { OrdiClient } from '@ordi/mcp/client';
import { getDb, schema, eq, and, isNull } from '@ordi/db';
import { sha256 } from '../../lib/crypto';
import type { AppEnv } from '../../context';
import { env } from '../../env';
import { proposalPolicy } from '../agents/proposals';
import { dryRunPolicy } from '../agents/dry-run-calls';
import { personalAgent } from '../agents/external';
import { turnChannel } from '../assistant/channel';
import { mcpInternalHeaders } from '../../core/mcp-internal';

/**
 * The origin this request actually arrived on.
 *
 * Discovery documents must advertise URLs the *client* can reach, and RFC 8414
 * additionally requires the issuer to match where the metadata was fetched
 * from. Deriving them from APP_URL breaks both the moment APP_URL is stale or
 * left at its default: discovery still answers (the client reached the real
 * host), but it hands back a registration_endpoint on localhost, and the
 * client reports that it could not register. So: forwarded headers first, then
 * Host, and APP_URL only as a last resort.
 */
export function publicOrigin(c: Context): string {
  const first = (v: string | undefined) => v?.split(',')[0]?.trim() || undefined;
  const host = first(c.req.header('x-forwarded-host')) ?? first(c.req.header('host'));
  if (!host) return env.appUrl;
  return `${publicProto(c, host)}://${host}`;
}

/**
 * The scheme the *client* used. Inside the container the socket is always
 * plain http, so this has to come from somewhere else, and advertising
 * http:// URLs for an https site makes every MCP client refuse the connector.
 *
 * APP_URL wins when it names this very host, ahead of the forwarded headers.
 * That inversion is deliberate. X-Forwarded-Proto is set by the *nearest*
 * proxy, and a common self-hosted chain – Cloudflare tunnel terminating TLS,
 * then a router reached over plain http that overwrites the header with its
 * own entrypoint's scheme – reports http for a site that is https everywhere
 * the user can see. An operator who wrote APP_URL=https://this.host has
 * stated what the site is; a hop header contradicting that for the same host
 * describes the last hop, not the client. The host itself still comes from
 * the request, so serving several domains keeps working.
 */
function publicProto(c: Context, host: string): string {
  const first = (v: string | undefined) => v?.split(',')[0]?.trim() || undefined;

  try {
    const configured = new URL(env.appUrl);
    if (configured.host === host) return configured.protocol.replace(':', '');
  } catch { /* APP_URL unparseable – fall through to the headers */ }

  const xfp = first(c.req.header('x-forwarded-proto'));
  if (xfp) return xfp;

  // RFC 7239: Forwarded: for=...;proto=https;host=...
  const fwd = /proto=("?)([A-Za-z]+)\1/.exec(c.req.header('forwarded') ?? '');
  if (fwd) return fwd[2]!.toLowerCase();

  try { return new URL(c.req.url).protocol.replace(':', ''); } catch { return 'http'; }
}

/**
 * `?tools=on-demand` when this request asked for tools on demand, else
 * nothing: what the MCP URL and its metadata carry along. Only the exact
 * `tools=on-demand` counts (toolsModeOfQuery), so the mode a URL gets and the
 * resource advertised for it always agree.
 */
export function toolsModeQuery(c: Context): string {
  return toolsModeOfQuery(c.req.query(MCP_TOOLS_PARAM)) === 'on-demand' ? `?${MCP_TOOLS_PARAM}=${MCP_TOOLS_ON_DEMAND}` : '';
}

function resourceMetadataUrl(c: Context): string {
  return `${publicOrigin(c)}/api/v1/.well-known/oauth-protected-resource${toolsModeQuery(c)}`;
}

function unauthorized(c: Context) {
  return new Response(
    JSON.stringify({ error: 'unauthorized', error_description: 'Bearer token required' }),
    {
      status: 401,
      headers: {
        'Content-Type': 'application/json',
        // RFC 9728: tells the client where to discover the OAuth server.
        'WWW-Authenticate': `Bearer resource_metadata="${resourceMetadataUrl(c)}"`,
      },
    },
  );
}

type TokenRow = typeof schema.apiTokens.$inferSelect;

/** What of the token's calls is recorded, or waits for a person, instead of running. */
async function policyOf(token: TokenRow | null): Promise<Pick<BuildServerOptions, 'dryRun' | 'confirm' | 'confirmSaves'>> {
  if (!token) return {};
  if (token.dryRun) return { dryRun: dryRunPolicy(token) };
  const own = await personalAgent(token.userId);
  if (token.confirmPolicy === 'irreversible' || own?.asks) return { confirm: proposalPolicy(token) };
  return own ? { confirmSaves: proposalPolicy(token) } : {};
}

/**
 * Whether the bearer is a live credential, and its api_tokens row when it is
 * one (a desktop session token has none): the row carries the confirm policy.
 */
async function resolveBearer(raw: string): Promise<{ valid: boolean; token: TokenRow | null }> {
  const { db } = getDb();
  const [token] = await db.select().from(schema.apiTokens)
    .where(eq(schema.apiTokens.hash, sha256(raw)));
  if (token) {
    const valid = !token.revokedAt && !(token.expiresAt && token.expiresAt <= new Date());
    // A client that connects and lists its tools without calling one has
    // still used its sign-in: the clean-up must not take it for an unused one.
    if (valid) db.update(schema.apiTokens).set({ lastUsedAt: new Date() }).where(and(eq(schema.apiTokens.id, token.id), isNull(schema.apiTokens.revokedAt))).catch(() => {});
    return { valid, token };
  }
  // Bearer session tokens (desktop) are valid API credentials too.
  const [session] = await db.select().from(schema.sessions)
    .where(eq(schema.sessions.token, raw));
  return { valid: !!session && session.expiresAt > new Date(), token: null };
}

export function mcpRoutes() {
  const app = new Hono<AppEnv>();

  app.post('/', async (c) => {
    const auth = c.req.header('authorization') ?? '';
    if (!auth.startsWith('Bearer ')) return unauthorized(c);
    const raw = auth.slice(7);
    const bearer = await resolveBearer(raw);
    if (!bearer.valid) return unauthorized(c);

    // Node's req/res, provided by @hono/node-server. Absent under app.request()
    // (tests) – the OAuth flow is tested there, the transport is not.
    const bindings = (c.env ?? {}) as unknown as { incoming?: IncomingMessage; outgoing?: ServerResponse };
    if (!bindings.incoming || !bindings.outgoing) {
      return c.json({ error: 'unsupported', error_description: 'MCP requires the node server' }, 501);
    }

    // publicUrl: image links handed to the agent must resolve on the app
    // origin – the localhost baseUrl only exists inside this process.
    // The internal marker lets a run token that asks before irreversible
    // actions through to the API – from here only (core/mcp-internal.ts).
    const client = new OrdiClient({ baseUrl: `http://localhost:${env.port}`, token: raw, publicUrl: env.appUrl, headers: mcpInternalHeaders() });
    // `?preload=run` (an agent run's URL) lists the run's core tools as
    // always loaded (ORD-65). Only a loading hint: whoever asks for it gets
    // the same tools and permissions as without it.
    const server = buildServer(client, {
      tools: toolsModeOfQuery(c.req.query(MCP_TOOLS_PARAM)),
      preload: preloadOfQuery(c.req.query(MCP_PRELOAD_PARAM)),
      ...await policyOf(bearer.token),
      ...(bearer.token?.restriction ? {
        restrict: { amounts: bearer.token.restriction === 'messenger' },
        answersInMessenger: !!bearer.token.runId && await turnChannel(bearer.token.runId) !== null,
      } : {}),
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // stateless
      enableJsonResponse: true,
    });
    await server.connect(transport);
    // The transport writes the response itself; close both once it is flushed.
    bindings.outgoing.on('close', () => {
      void transport.close();
      void server.close();
    });
    await transport.handleRequest(bindings.incoming, bindings.outgoing, await c.req.json());
    return RESPONSE_ALREADY_SENT;
  });

  // Stateless server: nothing to GET (no server-push stream) or DELETE.
  app.get('/', (c) => c.json({ error: 'method_not_allowed' }, 405));
  app.delete('/', (c) => c.json({ error: 'method_not_allowed' }, 405));

  return app;
}

/* ─────────────────────────── OAuth discovery ─────────────────────────── */

/**
 * RFC 9728 – who protects /mcp and where its authorization server lives. The
 * resource keeps the tools option of the URL the metadata was asked for (the
 * 401 names it, and path-aware discovery copies the MCP URL's query).
 */
export function protectedResourceMetadata(c: Context) {
  const origin = publicOrigin(c);
  return {
    resource: `${origin}/api/v1/mcp${toolsModeQuery(c)}`,
    authorization_servers: [origin],
    bearer_methods_supported: ['header'],
  };
}

/** RFC 8414 – the authorization server description MCP clients discover. */
export function authorizationServerMetadata(c: Context) {
  const origin = publicOrigin(c);
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/api/v1/oauth/token`,
    registration_endpoint: `${origin}/api/v1/oauth/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
  };
}
