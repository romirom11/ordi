/**
 * Auth middleware (PRD §4.5.1, §6). Resolves a user from a session cookie or an
 * API Bearer token, builds the actor + access context, and attaches it to ctx.
 */
import type { MiddlewareHandler } from 'hono';
import { getCookie } from 'hono/cookie';
import { getDb, schema, eq, and, isNull } from '@ordi/db';
import type { AppEnv, Actor } from '../context';
import { err } from '../lib/errors';
import { sha256 } from '../lib/crypto';
import { DRY_RUN_READING_POSTS, PERSONAL_AGENT_PERMISSIONS } from '@ordi/shared';
import { effectivePermissions, isMutatingMethod, loadRolePermissions } from './rbac';
import { buildAccessContext, buildPersonalAgentAccess } from './access';
import { isMcpInternal, MCP_INTERNAL_HEADER } from './mcp-internal';
import { runInRequest } from './request-client';

export const SESSION_COOKIE = 'ordi_session';

/** A POST that only reads, the one kind a dry run's token may send (DRY_RUN_READING_POSTS). */
const readingPost = (method: string, path: string): boolean => method === 'POST' && DRY_RUN_READING_POSTS.some((p) => path === `/api/v1${p}`);

/**
 * Who is calling, from the request's credentials – or null. Long-lived
 * connections (the SSE stream) call it again to notice a revoked token or a
 * personal agent's owner losing access.
 */
export async function resolveActor(
  c: Parameters<MiddlewareHandler<AppEnv>>[0],
  /** touch: false – a re-check, not a use: leave the token's lastUsedAt alone. */
  opts: { touch?: boolean } = {},
): Promise<Actor | null> {
  const { db } = getDb();
  const authHeader = c.req.header('Authorization');
  const cookieToken = getCookie(c, SESSION_COOKIE);

  let userId: string | null = null;
  let tokenScopes: string[] | null = null;
  let readOnly = false;
  let apiTokenId: string | null = null;
  let tokenName: string | null = null;
  let tokenPurpose: string | null = null;
  let runId: string | null = null;
  let restriction: string | null = null;

  if (authHeader?.startsWith('Bearer ')) {
    const raw = authHeader.slice(7).trim();
    const [token] = await db.select().from(schema.apiTokens).where(eq(schema.apiTokens.hash, sha256(raw)));
    if (token) {
      if (token.revokedAt) return null;
      if (token.expiresAt && token.expiresAt <= new Date()) return null;
      // A dry run changes nothing (R24). Its calls are recorded before they
      // get here; this holds whatever a tool's kind says, and whoever sends
      // the token. No exception for the run machinery: it has its own ways in
      // (the MCP endpoint, the gateway, the worker's secret).
      if (token.dryRun && isMutatingMethod(c.req.method) && !readingPost(c.req.method, c.req.path)) {
        throw err.forbidden('This is a dry run: it reads and changes nothing, so this request was refused.');
      }
      // A token that asks before irreversible actions is ordi's MCP
      // endpoint's to use, not a REST credential (core/mcp-internal.ts).
      if (token.confirmPolicy === 'irreversible' && !isMcpInternal(c.req.header(MCP_INTERNAL_HEADER))) {
        throw err.forbidden('This token works only through ordi\'s MCP server: call the ordi tools, where an irreversible action waits for a person to approve it.');
      }
      userId = token.userId;
      tokenScopes = (token.scopes as string[]) ?? [];
      readOnly = token.readOnly;
      apiTokenId = token.id;
      tokenName = token.name.replace(/\s*\(OAuth\)$/, '');
      tokenPurpose = token.purpose;
      runId = token.runId;
      restriction = token.restriction;
      // Never stamped on a token revoked since it was read (the OAuth clean-up
      // may have just taken it): a revoked row keeps its last real use.
      if (opts.touch !== false) db.update(schema.apiTokens).set({ lastUsedAt: new Date() }).where(and(eq(schema.apiTokens.id, token.id), isNull(schema.apiTokens.revokedAt))).catch(() => {});
    } else {
      // Bearer session token (desktop/Tauri client, PRD §18): the tauri://
      // origin cannot share same-site cookies, so the login-issued session
      // token is presented as a bearer credential with full role scope.
      const [session] = await db.select().from(schema.sessions).where(eq(schema.sessions.token, raw));
      if (!session || session.expiresAt < new Date()) return null;
      userId = session.userId;
    }
  } else if (cookieToken) {
    const [session] = await db.select().from(schema.sessions).where(eq(schema.sessions.token, cookieToken));
    if (!session || session.expiresAt < new Date()) return null;
    userId = session.userId;
  }

  if (!userId) return null;

  const [user] = await db.select().from(schema.users).where(eq(schema.users.id, userId));
  if (!user || !user.isActive) return null;

  const [role] = await db.select().from(schema.roles).where(eq(schema.roles.id, user.roleId));

  // A person's own agent: its owner's current reach, bounded, every request.
  if (user.actorType === 'agent') {
    const [ext] = await db.select({
      kind: schema.externalAgents.kind, ownerUserId: schema.externalAgents.ownerUserId,
      permissions: schema.externalAgents.permissions, confirmIrreversible: schema.externalAgents.confirmIrreversible,
    }).from(schema.externalAgents).where(eq(schema.externalAgents.userId, user.id));
    if (ext?.kind === 'personal') {
      // Asking before irreversible actions holds only if the agent cannot go
      // around ordi's MCP server, where the question is asked: its tokens are
      // then no REST credential, like a run token under the same policy.
      if (ext.confirmIrreversible && apiTokenId && !isMcpInternal(c.req.header(MCP_INTERNAL_HEADER))) {
        throw err.forbidden('Your owner asks you to check with them before irreversible actions, so this token works only through ordi\'s MCP server: call the ordi tools, where such an action waits for their approval.');
      }
      const [owner] = await db.select({ isActive: schema.users.isActive, roleId: schema.users.roleId })
        .from(schema.users).where(eq(schema.users.id, ext.ownerUserId));
      if (!owner?.isActive) return null;
      // The owner's role as it stands now, like every actor's.
      const ownerPerms = await loadRolePermissions(owner.roleId);
      // What the owner chose on the agent's card, or the default set. A chosen
      // set is the owner's own decision for all its clients, so it applies to
      // every token at once; the default is still narrowed by the token's
      // scope, which a token minted before the default grew was consented with.
      const allowed = ext.permissions
        ? ext.permissions.filter((p) => ownerPerms.has(p))
        : PERSONAL_AGENT_PERMISSIONS.filter((p) => ownerPerms.has(p) && (!tokenScopes || tokenScopes.includes(p)));
      const permissions = new Set<string>(allowed);
      return {
        userId: user.id,
        actorType: 'agent',
        roleId: user.roleId,
        roleName: role?.name ?? 'unknown',
        email: user.email,
        name: user.name,
        locale: user.locale,
        timezone: user.timezone,
        readOnly,
        tokenScopes,
        apiTokenId,
        tokenName,
        ownerUserId: ext.ownerUserId,
        agentKind: 'personal',
        clientLabel: tokenName,
        access: await buildPersonalAgentAccess(ext.ownerUserId, permissions, readOnly),
      };
    }
  }

  const permissions = await effectivePermissions(user.roleId, tokenScopes);
  const access = await buildAccessContext(user.id, permissions, readOnly, user.actorType);

  return {
    userId: user.id,
    actorType: (user.actorType as Actor['actorType']) ?? 'user',
    roleId: user.roleId,
    roleName: role?.name ?? 'unknown',
    email: user.email,
    name: user.name,
    locale: user.locale,
    timezone: user.timezone,
    readOnly,
    tokenScopes,
    apiTokenId,
    tokenName,
    runId,
    tokenPurpose,
    restriction,
    // An assistant turn's token works as the person and names its client,
    // "ordi assistant": what they change through it reads "via ordi assistant" (R19).
    ...(tokenPurpose === 'assistant' ? { clientLabel: tokenName } : {}),
    access,
  };
}

/** Populates ctx.actor if credentials are present; does not reject (routes decide). */
export const authMiddleware: MiddlewareHandler<AppEnv> = async (c, next) => {
  const actor = await resolveActor(c);
  if (actor) c.set('actor', actor);
  // The activity this request writes as the actor carries its client, and
  // the events it publishes the run its token was made for (core/request-client.ts).
  await runInRequest({
    client: actor?.clientLabel && actor.agentKind !== 'personal' ? { actorId: actor.userId, label: actor.clientLabel } : null,
    originRunId: actor?.runId ?? null,
  }, next);
};

/** Requires an authenticated actor (used before guards on protected routers). */
export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!c.get('actor')) throw err.unauthenticated();
  await next();
};

/**
 * Credential-issuing routes (API tokens, OAuth and desktop approvals, TOTP)
 * need a signed-in session. An API token is a scoped credential: letting one
 * mint another credential – or reset the second factor – would turn any
 * leaked narrow or read-only token into the account's full role.
 */
export const requireSession: MiddlewareHandler<AppEnv> = async (c, next) => {
  const actor = c.get('actor');
  if (!actor) throw err.unauthenticated();
  if (actor.tokenScopes !== null) throw err.forbidden('Sign in to manage credentials');
  await next();
};

export function currentActor(c: { get: (k: 'actor') => Actor | undefined }): Actor {
  const actor = c.get('actor');
  if (!actor) throw err.unauthenticated();
  return actor;
}
