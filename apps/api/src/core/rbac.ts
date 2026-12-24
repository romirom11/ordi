/**
 * RBAC execution (PRD §4.5). A role's permission set is read from the database
 * on every request (see loadRolePermissions). Guards are declarative per route.
 */
import type { MiddlewareHandler } from 'hono';
import { getDb, schema, eq, type Database } from '@ordi/db';
import { type Permission } from '@ordi/shared';
import type { AppEnv, Actor } from '../context';
import { err } from '../lib/errors';

/**
 * A role's permissions, read from the database on every call – deliberately
 * not cached. The API, the agent worker and any extra API replica each
 * resolve actors, and a cache held in one of them was cleared only by the
 * process that edited the role: everywhere else a removed permission kept
 * working until a restart. The read is one lookup on the role_permissions
 * primary key, next to the session, user and membership reads every request
 * makes anyway; a cache would need cross-process invalidation to be correct,
 * and saving one indexed query is not worth that.
 *
 * Pass `reader` (a transaction) to read inside one, on its own connection.
 */
export async function loadRolePermissions(
  roleId: string,
  reader: Pick<Database, 'select'> = getDb().db,
): Promise<Set<string>> {
  const rows = await reader.select({ permission: schema.rolePermissions.permission }).from(schema.rolePermissions)
    .where(eq(schema.rolePermissions.roleId, roleId));
  return new Set(rows.map((r) => r.permission));
}

/**
 * Effective permissions for an actor: role permissions, intersected with the
 * API-token scope when the request is token-authenticated (PRD §4.5.5).
 */
export async function effectivePermissions(roleId: string, tokenScopes: string[] | null): Promise<Set<string>> {
  const rolePerms = await loadRolePermissions(roleId);
  if (!tokenScopes) return rolePerms;
  return new Set([...tokenScopes].filter((s) => rolePerms.has(s)));
}

/** Route guard: requires a capability. Missing declaration is caught by a lint test. */
export function guard(required: Permission): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const actor = c.get('actor') as Actor | undefined;
    if (!actor) throw err.unauthenticated();
    if (actor.readOnly && (isMutatingMethod(c.req.method) || isWritePermission(required))) {
      throw err.forbidden('Read-only token', required);
    }
    if (!actor.access.permissions.has(required)) {
      // 403 with required permission is written to audit by the audit middleware.
      throw err.forbidden(`Missing permission ${required}`, required);
    }
    await next();
  };
}

/** Requires ALL listed permissions. */
export function guardAll(...required: Permission[]): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const actor = c.get('actor') as Actor | undefined;
    if (!actor) throw err.unauthenticated();
    if (actor.readOnly && (isMutatingMethod(c.req.method) || required.some(isWritePermission))) {
      throw err.forbidden('Read-only token', required[0]);
    }
    for (const p of required) {
      if (!actor.access.permissions.has(p)) throw err.forbidden(`Missing permission ${p}`, p);
    }
    await next();
  };
}

/** Requires ANY of the listed permissions; the service decides what each one reaches. */
export function guardAny(...perms: Permission[]): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const actor = c.get('actor') as Actor | undefined;
    if (!actor) throw err.unauthenticated();
    const held = perms.filter((p) => actor.access.permissions.has(p));
    if (held.length === 0) throw err.forbidden(`Missing permission ${perms.join(' or ')}`, perms[0]);
    if (actor.readOnly && (isMutatingMethod(c.req.method) || held.every(isWritePermission))) throw err.forbidden('Read-only token', held[0]);
    await next();
  };
}

/** Explicitly public route marker (satisfies the "guard-or-public" invariant). */
export function publicRoute(): MiddlewareHandler<AppEnv> {
  return async (_c, next) => next();
}

const WRITE_ACTIONS = ['write', 'create', 'delete', 'send', 'payments', 'manage', 'track', 'approve_leave', 'manage_leave', 'recruit', 'manage_spaces'];
export function isWritePermission(p: string): boolean {
  const action = p.split('.')[1] ?? '';
  return WRITE_ACTIONS.some((a) => action === a || action.startsWith(a));
}

/**
 * A read-only token changes nothing, so every guard also refuses it on a
 * mutating method – the permission name alone is not enough (finance.settings
 * guards both the reads and the writes of the same settings).
 */
/**
 * Refuse every write from a read-only token. `guard()` checks this for the
 * routes it covers; routes whose access is decided per resource (project
 * membership, a secret's audience) mount this instead, or a read-only token
 * would write wherever its owner can.
 */
export function rejectReadOnlyWrites(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const actor = c.get('actor') as Actor | undefined;
    if (actor?.readOnly && isMutatingMethod(c.req.method)) throw err.forbidden('Read-only token');
    await next();
  };
}

export function isMutatingMethod(method: string): boolean {
  return !['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase());
}

export function hasPerm(actor: Actor, p: Permission): boolean {
  return actor.access.permissions.has(p);
}
