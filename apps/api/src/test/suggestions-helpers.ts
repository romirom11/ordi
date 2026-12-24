/**
 * What the suites of the suggestion checks share: a clock they set, people as
 * the engine sees them, and records written with the dates a check reads.
 * The rows go in directly: written through the API they would all be of today.
 */
import type { AddressInfo } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { getDb, schema, eq, sql } from '@ordi/db';
import type { SuggestionAcceptInput, SuggestionList, SuggestionView } from '@ordi/shared';
import { ulid } from 'ulid';
import type { Actor } from '../context';
import { buildAccessContext } from '../core/access';
import { loadRolePermissions } from '../core/rbac';
import type { Match, SuggestionCheck } from '../domains/suggestions/check';
import { CHECKS } from '../domains/suggestions/checks';
import { runSuggestions } from '../domains/suggestions/engine';
import { acceptSuggestion, dismissSuggestion, listSuggestions } from '../domains/suggestions/service';
import { env } from '../env';
import { app, resetDb, seedRolesAndUsers } from './helpers';

/** A Thursday, noon in Kyiv, where the workspace is. */
export const THU = new Date('2026-12-24T10:00:00Z');
const DAY = 86_400_000;
export const daysAgo = (n: number, from = THU): Date => new Date(from.getTime() - n * DAY);
export const inDays = (n: number, from = THU): Date => daysAgo(-n, from);
export const db = () => getDb().db;

export type Role = 'owner' | 'admin' | 'manager' | 'sales' | 'member' | 'hr' | 'guest' | 'agent';
export let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;
export const idOf = (role: Role): string => users[role]!.userId;

/** Accepting calls the MCP tools over HTTP, so the app has to listen. */
export function listening() {
  let http: ServerType;
  const port = env.port;
  const all = [...CHECKS];
  return {
    async start() {
      http = serve({ fetch: app.fetch, port: 0 });
      await new Promise<void>((resolve) => (http.listening ? resolve() : http.once('listening', () => resolve())));
      env.port = (http.address() as AddressInfo).port;
    },
    async stop() {
      env.port = port;
      CHECKS.splice(0, CHECKS.length, ...all);
      await workspace({});
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}

/** workspace_settings survives resetDb. */
export async function workspace(set: Partial<typeof schema.workspaceSettings.$inferInsert>): Promise<void> {
  await db().execute(sql`insert into workspace_settings (id) values ('workspace') on conflict do nothing`);
  await db().update(schema.workspaceSettings).set({ suggestionSettings: {}, workingDays: [1, 2, 3, 4, 5], timezone: 'Europe/Kyiv', modules: {}, ...set })
    .where(eq(schema.workspaceSettings.id, 'workspace'));
}

/** An empty workspace in which only these checks run. */
export async function start(...checks: SuggestionCheck[]): Promise<void> {
  await resetDb();
  users = await seedRolesAndUsers();
  await db().update(schema.users).set({ actorType: 'agent' }).where(eq(schema.users.id, idOf('agent')));
  await workspace({});
  CHECKS.splice(0, CHECKS.length, ...checks);
}

export async function actorOf(role: Role): Promise<Actor> {
  const [u] = await db().select().from(schema.users).where(eq(schema.users.id, idOf(role)));
  const permissions = await loadRolePermissions(u!.roleId);
  return {
    userId: u!.id, actorType: 'user', roleId: u!.roleId, roleName: role, email: u!.email, name: u!.name, locale: u!.locale, timezone: u!.timezone,
    readOnly: false, tokenScopes: null, access: await buildAccessContext(u!.id, permissions, false, 'user'),
  };
}

/** What the check sees at `now`, nothing stored. */
export const found = (check: SuggestionCheck, now = THU): Promise<Match<any>[]> => check.find({ db: db() as any, now });
export const foundIds = async (check: SuggestionCheck, now = THU): Promise<string[]> => (await found(check, now)).map((m) => m.subjectId).sort();

export const pass = (now = THU) => runSuggestions(now);
export async function listOf(role: Role, now = THU): Promise<SuggestionView[]> {
  const list: SuggestionList = await listSuggestions(await actorOf(role), now);
  return [...list.today, ...list.more];
}
/** The person's only card after a pass. */
export async function cardOf(role: Role, now = THU): Promise<SuggestionView> {
  await pass(now);
  const cards = await listOf(role, now);
  if (cards.length !== 1) throw new Error(`${role} has ${cards.length} cards: ${cards.map((c) => c.title).join(' | ')}`);
  return cards[0]!;
}
/** As the page does it: the card's first button unless another is named, with the `rev` the card was read with. */
export const accept = async (role: Role, card: SuggestionView, over: Partial<SuggestionAcceptInput> = {}, now = THU) => {
  const action = card.actions.find((a) => (over.action ? a.id === over.action : a.tool))!;
  return acceptSuggestion(await actorOf(role), card.id, { action: action.id, rev: action.rev!, ...over }, now);
};
/** The draft with its line in brackets written, as the form asks for. */
export const written = (card: SuggestionView, line = 'It is 2000 EUR.'): Record<string, string> =>
  ({ text: card.actions[0]!.fields[0]!.value.replace(/\[[^\]]+\]/, line) });
export const dismiss = async (role: Role, id: string, now = THU) => dismissSuggestion(await actorOf(role), id, now);
export const speak = (role: Role, locale: 'en' | 'uk') => db().update(schema.users).set({ locale }).where(eq(schema.users.id, idOf(role)));

/** An update that leaves updated_at and version as they are written. */
export const asWritten = (query: ReturnType<typeof sql>) => db().transaction(async (tx) => {
  await tx.execute(sql`set local session_replication_role = replica`);
  await tx.execute(query);
});

/** A trail entry of that moment. */
export async function trail(entityType: string, entityId: string, action: string, at: Date, diff: Record<string, unknown> = {}): Promise<void> {
  await db().insert(schema.activityLog).values({ id: ulid(), entityType, entityId, action, diff, actorId: idOf('owner'), createdAt: at });
}

export async function project(over: Partial<typeof schema.projects.$inferInsert> = {}, members: Partial<Record<Role, 'admin' | 'member' | 'viewer'>> = {}): Promise<string> {
  const typeId = ulid();
  await db().insert(schema.projectTypes).values({ id: typeId, name: `Type ${typeId}`, requiresClient: false });
  const id = ulid();
  await db().insert(schema.projects).values({
    id, name: 'Acme website', key: id.slice(-5).replace(/\d/g, 'X'), projectTypeId: typeId, createdBy: idOf('owner'), ...over,
  });
  for (const [role, rank] of Object.entries(members)) await db().insert(schema.projectMembers).values({ projectId: id, userId: idOf(role as Role), role: rank });
  return id;
}
