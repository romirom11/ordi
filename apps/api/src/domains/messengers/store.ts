/** What the messenger layer reads in more than one place: the live bot, a link, and whether its person may use it now. */
import { getDb, schema, eq, and, isNotNull } from '@ordi/db';
import type { MessengerProvider } from '@ordi/shared';
import { env } from '../../env';
import { decrypt } from '../../lib/crypto';
import { loadRolePermissions } from '../../core/rbac';
import type { DbOrTx } from '../agents/runs';
import type { MessengerAdapter } from './adapter';
import { slack } from './slack';
import { telegram } from './telegram';

const { messengerConnections, messengerLinks, users } = schema;

export type ConnectionRow = typeof messengerConnections.$inferSelect;
export type LinkRow = typeof messengerLinks.$inferSelect;
export type Reader = Pick<DbOrTx, 'select'>;

const ADAPTERS: Record<MessengerProvider, MessengerAdapter> = { telegram, slack };
export const adapterOf = (provider: string): MessengerAdapter => ADAPTERS[provider as MessengerProvider];
export const isProvider = (value: string): value is MessengerProvider => value in ADAPTERS;

/** The connected bot of a provider, or null. */
export async function liveConnection(provider: string, reader: Reader = getDb().db): Promise<ConnectionRow | null> {
  const [row] = await reader.select().from(messengerConnections).where(and(eq(messengerConnections.provider, provider), isNotNull(messengerConnections.token)));
  return row ?? null;
}

export const tokenOf = (connection: ConnectionRow): string => decrypt(connection.token!);

/** Where the panel opens at a conversation (AssistantContext reads the parameter). */
export const conversationLink = (conversationId: string): string => `${env.appUrl.replace(/\/+$/, '')}/inbox?assistant=${conversationId}`;

export interface LinkedPerson { userId: string; name: string; locale: string; timezone: string; managesAgents: boolean }

/**
 * The person, if they may use the assistant at this moment: active, and with
 * a role that holds `assistant.use`. Asked at every step (R14): when a message
 * arrives, before its turn, and before the answer leaves.
 */
export async function personWithAccess(userId: string, reader: Reader = getDb().db): Promise<LinkedPerson | null> {
  const [user] = await reader.select({ id: users.id, name: users.name, locale: users.locale, timezone: users.timezone, roleId: users.roleId, isActive: users.isActive, actorType: users.actorType })
    .from(users).where(eq(users.id, userId));
  if (!user?.isActive || user.actorType !== 'user') return null;
  const permissions = await loadRolePermissions(user.roleId, reader);
  if (!permissions.has('assistant.use')) return null;
  return { userId: user.id, name: user.name, locale: user.locale, timezone: user.timezone, managesAgents: permissions.has('agents.manage') };
}

/** The account a person linked through the bot that is connected now. */
export async function linkOfPerson(connection: ConnectionRow, userId: string, reader: Reader = getDb().db): Promise<LinkRow | null> {
  const [row] = await reader.select().from(messengerLinks)
    .where(and(eq(messengerLinks.provider, connection.provider), eq(messengerLinks.botId, connection.botId), eq(messengerLinks.userId, userId)));
  return row ?? null;
}

/** What of an error may be logged: its kind. A database error quotes the row or the query, and with them what people wrote or a link code. */
export function errorKind(e: unknown): { name: string; code?: unknown } {
  const { name, code, cause } = (e ?? {}) as { name?: string; code?: unknown; cause?: { code?: unknown } };
  return { name: name ?? 'unknown', code: code ?? cause?.code };
}

/* ── Waking the worker ── */

let wakers: Array<() => void> = [];

/** Something changed that the worker should see now rather than at its next look. */
export function wakeMessengers(): void {
  for (const wake of [...wakers]) wake();
}

export function onMessengerWake(fn: () => void): () => void {
  wakers.push(fn);
  return () => { wakers = wakers.filter((w) => w !== fn); };
}
