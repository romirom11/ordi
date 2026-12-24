/** Test helpers: reset DB, seed roles/users, and make authenticated requests. */
import { getDb, schema, eq, sql } from '@ordi/db';
import { ulid } from 'ulid';
import { ALL_ROLE_SEEDS, resolveRolePermissions } from '@ordi/shared';
import { createApp } from '../app';
import { hashPassword, generateToken } from '../lib/crypto';
import { invalidateRuntimeConfig } from '../lib/runtime-config';
import { invalidateRegistry } from '../core/customfields';

export const app = createApp();

const TABLES = [
  'time_entries', 'active_timers', 'project_rates', 'payments', 'credit_notes', 'invoice_items',
  'invoices', 'quote_items', 'decision_codes', 'quotes', 'recurring_invoices', 'expenses', 'expense_categories', 'reminder_log', 'reminder_rules',
  'ledger_postings', 'ledger_transactions', 'accounts', 'recurring_payments',
  'comments', 'task_assignees', 'task_labels', 'task_relations', 'task_links', 'tasks',
  'content_ideas', 'content_item_comments', 'content_item_approvals', 'content_item_versions', 'content_item_parts', 'content_items',
  'content_rubrics', 'content_accounts', 'content_brands',
  'cycle_snapshots', 'cycles', 'task_statuses', 'task_types', 'project_resources', 'project_secret_audience', 'project_secret_payloads', 'project_secrets', 'project_secret_provider_links', 'secret_provider_connections', 'project_members', 'projects',
  'kb_page_versions', 'kb_page_comments', 'kb_page_links', 'kb_pages', 'space_members', 'kb_spaces',
  'leave_requests', 'leave_balances', 'compensation', 'employees', 'applicants', 'job_openings', 'interviews',
  'git_links', 'project_repositories', 'git_automation_rules', 'git_repositories',
  'git_connections', 'git_webhook_deliveries',
  'sales_digest_runs', 'sales_activities', 'sales_sequence_enrollments', 'sales_sequence_steps', 'sales_sequences',
  'sales_message_templates', 'leads', 'deals', 'contacts', 'companies', 'notes', 'attachments', 'activity_log', 'events', 'processed_events',
  'email_deliveries',
  'messenger_buttons', 'messenger_messages', 'messenger_updates', 'messenger_link_codes', 'messenger_links', 'messenger_connections',
  'assistant_messages', 'assistant_conversations', 'assistant_skill_consents', 'assistant_skills', 'assistant_settings', 'assistant_voice_settings',
  'agent_run_events', 'agent_dry_run_calls', 'agent_runs', 'agent_connectors', 'mcp_connector_oauth', 'mcp_connectors',
  'agent_profiles', 'agent_credentials', 'agent_workers',
  'dead_letter_events', 'notifications', 'sessions', 'api_tokens', 'oauth_auth_codes', 'oauth_clients',
  'invites', 'password_resets', 'role_permissions',
  'roles', 'users', 'deal_stages', 'applicant_stages', 'leave_types', 'tax_rates',
  'number_sequences', 'task_number_counters', 'custom_field_definitions',
];

export async function resetDb(): Promise<void> {
  const { db } = getDb();
  await db.execute(sql.raw(`TRUNCATE ${TABLES.join(', ')} RESTART IDENTITY CASCADE`));
  // The field registry is cached per process: it must not outlive the rows.
  invalidateRegistry();
}

export interface SeededRole { key: string; roleId: string }

/**
 * Every seeded user signs in with "password". scrypt is slow on purpose, and
 * seeding hashed it once per user for every test file; one hash serves all.
 */
const PASSWORD_HASH = hashPassword('password');

export async function seedRolesAndUsers(): Promise<Record<string, { userId: string; cookie: string; token: string }>> {
  const { db } = getDb();
  const roleIds = new Map<string, string>();
  for (const seed of ALL_ROLE_SEEDS) {
    const id = ulid();
    await db.insert(schema.roles).values({ id, key: seed.key, name: seed.name, description: seed.description, isSystem: seed.isSystem });
    const perms = resolveRolePermissions(seed);
    if (perms.length) await db.insert(schema.rolePermissions).values(perms.map((p) => ({ roleId: id, permission: p })));
    roleIds.set(seed.key, id);
  }
  const users: Record<string, { userId: string; cookie: string; token: string }> = {};
  for (const seed of ALL_ROLE_SEEDS) {
    const userId = ulid();
    await db.insert(schema.users).values({
      id: userId, email: `${seed.key}@test.local`, name: seed.name,
      passwordHash: PASSWORD_HASH, roleId: roleIds.get(seed.key)!,
    });
    const token = generateToken();
    await db.insert(schema.sessions).values({ id: ulid(), userId, token, expiresAt: new Date(Date.now() + 3600_000) });
    users[seed.key] = { userId, cookie: `ordi_session=${token}`, token };
  }
  return users;
}

/**
 * Outgoing mail on or off for a test file. workspace_settings survives
 * resetDb() on purpose, so a file that turns SMTP on must turn it off again
 * (afterAll), or the next file's "not configured" expectations meet a
 * configured instance. Pair with `vi.mock('nodemailer', …)` in the file:
 * the host here never exists, a real transport would just time out.
 */
export async function setTestSmtp(on: boolean): Promise<void> {
  const { db } = getDb();
  const [ws] = await db.select().from(schema.workspaceSettings).where(eq(schema.workspaceSettings.id, 'workspace'));
  const integrations = { ...((ws?.integrations as Record<string, unknown>) ?? {}) };
  // Senders written through the API live in mailSenders; reset those too so
  // "off" really means no mail and "on" means exactly this one sender.
  delete integrations.mailSenders;
  delete integrations.mailRoles;
  if (on) integrations.smtp = { host: 'smtp.test.local', port: 587, secure: false, user: '', from: 'ordi <test@ordi.local>' };
  else delete integrations.smtp;
  if (ws) await db.update(schema.workspaceSettings).set({ integrations }).where(eq(schema.workspaceSettings.id, 'workspace'));
  else await db.insert(schema.workspaceSettings).values({ id: 'workspace', integrations });
  invalidateRuntimeConfig();
}

export function reqAs(cookie: string) {
  return {
    get: (path: string) => app.request(`/api/v1${path}`, { headers: { cookie } }),
    post: (path: string, body?: unknown) => app.request(`/api/v1${path}`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
    }),
    // Multipart: the runtime sets the boundary header itself.
    postForm: (path: string, form: FormData) => app.request(`/api/v1${path}`, {
      method: 'POST', headers: { cookie }, body: form,
    }),
    patch: (path: string, body?: unknown) => app.request(`/api/v1${path}`, {
      method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
    }),
    put: (path: string, body?: unknown) => app.request(`/api/v1${path}`, {
      method: 'PUT', headers: { cookie, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
    }),
    del: (path: string) => app.request(`/api/v1${path}`, { method: 'DELETE', headers: { cookie } }),
  };
}

/** Typed JSON reader (Response.json() is `unknown` under strict undici types). */
export async function json(res: Response | Promise<Response>): Promise<any> {
  const r = await res;
  return r.json();
}

export function anon() {
  return {
    get: (path: string) => app.request(`/api/v1${path}`),
    post: (path: string, body?: unknown) => app.request(`/api/v1${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
    }),
  };
}

/** Someone with exactly these permissions, signed in. */
export async function userWith(permissions: string[]) {
  const { db } = getDb();
  const [roleId, userId, token] = [ulid(), ulid(), generateToken()];
  await db.insert(schema.roles).values({ id: roleId, key: roleId, name: 'Custom', isSystem: false });
  await db.insert(schema.rolePermissions).values(permissions.map((permission) => ({ roleId, permission })) as any);
  await db.insert(schema.users).values({ id: userId, email: `${userId}@test.local`, name: 'Custom', passwordHash: 'x', roleId });
  await db.insert(schema.sessions).values({ id: ulid(), userId, token, expiresAt: new Date(Date.now() + 3600_000) });
  return reqAs(`ordi_session=${token}`);
}
