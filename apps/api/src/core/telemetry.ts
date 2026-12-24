/**
 * Anonymous usage statistics (docs/telemetry.md). Once a day every install
 * sends one `instance_heartbeat` event: counts, size ranges, the version and
 * which modules are on – never a name, an email, the workspace's name or domain, an entity
 * id, any text anyone wrote, or an IP address.
 *
 * Dependency-free, like lib/sentry.ts: one fetch to PostHog's capture
 * endpoint. Off when an admin switches it off in Settings → Workspace, when
 * the server has ORDI_TELEMETRY=off or DO_NOT_TRACK=1, when no project key is
 * configured, on a development server unless ORDI_TELEMETRY=on, and until
 * the setup wizard has made the first account.
 *
 * The event's uuid and timestamp are derived from the instance id and the
 * UTC date, so several API replicas, a restart or the interval fallback all
 * send the same event and PostHog keeps one per install per day.
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { getDb, schema, eq, sql } from '@ordi/db';
import { MODULE_KEYS } from '@ordi/shared';
import { logger } from '../lib/logger';
import { needsSetup } from './setup-state';
import { SERVER_VERSION } from '../version';

/**
 * The PostHog project key the statistics go to. A project key is write-only
 * (it can send events, not read them), so it is safe in the source. Empty
 * means nothing is sent anywhere. ORDI_TELEMETRY_KEY replaces it when set to
 * a non-empty value (compose passes an unset variable as ""); to stop
 * sending, use ORDI_TELEMETRY=off, not an empty key.
 */
export const TELEMETRY_PROJECT_KEY = 'phc_Bsy8TGSDBcEykthp25hF8ypmmdquJTKXabdSCWRG3Lwg';
export const TELEMETRY_DEFAULT_HOST = 'https://eu.i.posthog.com';
export const TELEMETRY_EVENT = 'instance_heartbeat';
/** Bumped when a field changes meaning, so old and new installs can be told apart. */
export const TELEMETRY_SCHEMA_VERSION = 1;

/** Fixed namespace for the event's uuid v5; any constant uuid would do, this one must never change. */
const HEARTBEAT_NAMESPACE = '6f1c4a2e-8b0d-4f6e-9a57-3c2d1e0b9f84';

const DAY_MS = 24 * 3600_000;

// Read at call time, not at boot, so a test (or an operator reading the
// preview) sees the value the next send would use.
const off = (v: string | undefined) => !!v && ['off', '0', 'false', 'no', 'disabled'].includes(v.trim().toLowerCase());
const on = (v: string | undefined) => !!v && ['on', '1', 'true', 'yes', 'enabled'].includes(v.trim().toLowerCase());

/** The server's environment switches the statistics off, whatever the setting says. */
export function telemetryEnvDisabled(): boolean {
  return off(process.env.ORDI_TELEMETRY) || on(process.env.DO_NOT_TRACK);
}

export function telemetryTarget(): { host: string; key: string } {
  const host = (process.env.ORDI_TELEMETRY_HOST?.trim() || TELEMETRY_DEFAULT_HOST).replace(/\/+$/, '');
  const key = process.env.ORDI_TELEMETRY_KEY?.trim() || TELEMETRY_PROJECT_KEY;
  return { host, key };
}

/** A contributor's dev server is not an install: it sends only when asked to. */
function sendsFromThisBuild(): boolean {
  return process.env.NODE_ENV === 'production' || on(process.env.ORDI_TELEMETRY);
}

/** RFC 4122 version 5 (SHA-1, name-based) uuid. */
export function uuidV5(name: string, namespace = HEARTBEAT_NAMESPACE): string {
  const ns = Buffer.from(namespace.replace(/-/g, ''), 'hex');
  const hash = createHash('sha1').update(ns).update(name, 'utf8').digest();
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const h = hash.subarray(0, 16).toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function heartbeatUuid(instanceId: string, now: Date): string {
  return uuidV5(`${instanceId}:${now.toISOString().slice(0, 10)}`);
}

/**
 * The event's timestamp: the start of its UTC day, not the moment it was
 * built. PostHog deduplicates on uuid and timestamp together, so a second
 * send the same day (a restart, another replica) must repeat both.
 */
export function heartbeatTimestamp(now: Date): string {
  return `${now.toISOString().slice(0, 10)}T00:00:00.000Z`;
}

/**
 * activity_log.entity_type -> the module it belongs to. Entity types are
 * code constants, and only the module names below leave the install.
 */
const ENTITY_MODULE: Record<string, string> = {
  project: 'projects', task: 'projects', tasks: 'projects', comment: 'projects', cycle: 'projects',
  intake_item: 'projects', project_secret: 'projects', project_resource: 'projects', custom_field_group: 'settings',
  company: 'crm', companies: 'crm', contact: 'crm', note: 'crm', lead: 'crm', leads: 'crm', deal: 'crm', deals: 'crm',
  kb_space: 'kb', kb_page: 'kb', kb_page_comment: 'kb',
  time_entry: 'time', project_rate: 'time',
  invoice: 'finance', quote: 'finance', recurring_invoice: 'finance', recurring_payment: 'finance', expense: 'finance',
  credit_note: 'finance', ledger_transaction: 'finance', account: 'finance', overhead_settings: 'finance', payment: 'finance',
  employee: 'people', employees: 'people', leave_request: 'people', leave_balance: 'people', applicant: 'people',
  job_opening: 'people', compensation: 'people', interview: 'people',
  allocation: 'resourcing',
  dashboard: 'dashboards',
  agent: 'agents', agent_credential: 'agents', agent_proposal: 'agents', agent_automation: 'agents', agent_run: 'agents',
  mcp_connector: 'agents', assistant_settings: 'agents', assistant_voice_settings: 'agents',
  workspace: 'settings', user: 'settings', custom_field: 'settings', slack_connection: 'settings', git_connection: 'settings',
  secret_provider_connection: 'settings',
};
const PREFIX_MODULE: [string, string][] = [
  ['content_', 'content'], ['sales_', 'crm'], ['kb_', 'kb'], ['agent_', 'agents'], ['leave_', 'people'], ['project_', 'projects'],
];
export const TELEMETRY_MODULES = [
  'projects', 'crm', 'kb', 'time', 'finance', 'people', 'resourcing', 'dashboards', 'content', 'agents', 'settings', 'other',
] as const;

export function moduleOfEntity(entityType: string): (typeof TELEMETRY_MODULES)[number] {
  const direct = ENTITY_MODULE[entityType];
  if (direct) return direct as (typeof TELEMETRY_MODULES)[number];
  for (const [prefix, mod] of PREFIX_MODULE) if (entityType.startsWith(prefix)) return mod as (typeof TELEMETRY_MODULES)[number];
  return 'other';
}

/**
 * How big an install is, as a range: enough to tell a working install from
 * someone trying ordi, never the size of anyone's business. The exact count
 * never leaves this function.
 */
export const SIZE_BUCKETS = ['0', '1-10', '11-50', '51-200', '201-1000', '1000+'] as const;
export function sizeBucket(count: number): (typeof SIZE_BUCKETS)[number] {
  if (count <= 0) return '0';
  if (count <= 10) return '1-10';
  if (count <= 50) return '11-50';
  if (count <= 200) return '51-200';
  if (count <= 1000) return '201-1000';
  return '1000+';
}

/**
 * Whether this install runs on ordi cloud (ordi.one), whose tenants set
 * ORDI_HOSTING=cloud, or on someone's own server.
 */
export function hostingKind(): 'cloud' | 'self_hosted' {
  return process.env.ORDI_HOSTING?.trim().toLowerCase() === 'cloud' ? 'cloud' : 'self_hosted';
}

/**
 * Where the install's APP_URL points, as a label – the hostname itself never
 * leaves the server. `loopback` is someone trying ordi on their own machine
 * (the README's quick start runs on http://localhost:8080), `private` a
 * server on a home or office network, `public` one reachable by name or
 * address from the internet. Unset or unparseable is `unknown`: env.ts's
 * localhost fallback is not applied, so a missing APP_URL is not taken for a
 * trial.
 */
export type UrlScope = 'loopback' | 'private' | 'public' | 'unknown';
export const URL_SCOPES: readonly UrlScope[] = ['loopback', 'private', 'public', 'unknown'];

const PRIVATE_SUFFIXES = ['.local', '.lan', '.internal', '.home.arpa'];

export function urlScope(appUrl: string | undefined): UrlScope {
  const raw = appUrl?.trim();
  if (!raw) return 'unknown';
  let host: string;
  try {
    host = new URL(raw).hostname.toLowerCase();
  } catch {
    return 'unknown';
  }
  // IPv6 hostnames come bracketed; a fully qualified name may end in a dot.
  host = host.replace(/^\[(.*)\]$/, '$1').replace(/\.$/, '');
  if (!host) return 'unknown';

  if (host.includes(':')) return ipv6Scope(host);
  const v4 = ipv4Octets(host);
  if (v4) return ipv4Scope(v4);

  if (host === 'localhost' || host.endsWith('.localhost')) return 'loopback';
  if (!host.includes('.')) return 'private';
  if (PRIVATE_SUFFIXES.some((suffix) => host.endsWith(suffix))) return 'private';
  return 'public';
}

function ipv4Octets(host: string): number[] | null {
  const parts = host.split('.');
  if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p))) return null;
  const octets = parts.map(Number);
  return octets.every((o) => o <= 255) ? octets : null;
}

function ipv4Scope(octets: number[]): UrlScope {
  const [a, b] = octets as [number, number, number, number];
  if (a === 127 || octets.every((o) => o === 0)) return 'loopback';
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return 'private';
  if ((a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127)) return 'private';
  return 'public';
}

/** `host` is a canonical IPv6 address as URL gives it: lower-case, `::` compressed. */
function ipv6Scope(host: string): UrlScope {
  if (host === '::1' || host === '::') return 'loopback';
  // IPv4-mapped (::ffff:a.b.c.d, which URL writes as ::ffff:xxxx:xxxx).
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (mapped) {
    const hi = parseInt(mapped[1]!, 16); const lo = parseInt(mapped[2]!, 16);
    return ipv4Scope([hi >> 8, hi & 0xff, lo >> 8, lo & 0xff]);
  }
  const first = host.startsWith(':') ? 0 : parseInt(host.split(':')[0]!, 16);
  if ((first & 0xfe00) === 0xfc00) return 'private'; // fc00::/7, unique local
  if ((first & 0xffc0) === 0xfe80) return 'private'; // fe80::/10, link-local
  return 'public';
}

function deploymentKind(): string {
  if (process.env.KUBERNETES_SERVICE_HOST) return 'kubernetes';
  try {
    if (existsSync('/.dockerenv')) return 'docker';
  } catch { /* not knowable */ }
  return 'other';
}

/** The properties of one heartbeat: counts and switches only. */
export type TelemetryProperties = Record<string, string | number | boolean | string[]>;

export interface TelemetryEvent {
  event: string;
  distinct_id: string;
  uuid: string;
  timestamp: string;
  properties: TelemetryProperties;
}

const n = (v: unknown) => Number(v ?? 0);

/** The workspace row, made if this install has none yet: its instance id comes from the database default. */
async function settingsRow(): Promise<{ instanceId: string; telemetryEnabled: boolean; modules: unknown; createdAt: Date }> {
  const { db } = getDb();
  const read = () => db.select({
    instanceId: schema.workspaceSettings.instanceId,
    telemetryEnabled: schema.workspaceSettings.telemetryEnabled,
    modules: schema.workspaceSettings.modules,
    createdAt: schema.workspaceSettings.createdAt,
  }).from(schema.workspaceSettings).where(eq(schema.workspaceSettings.id, 'workspace'));
  let [row] = await read();
  if (!row) {
    await db.insert(schema.workspaceSettings).values({ id: 'workspace' }).onConflictDoNothing();
    [row] = await read();
  }
  return row!;
}

/**
 * The event this install would send now. Pure apart from reading counts:
 * the preview in Settings shows exactly what this returns.
 */
export async function buildHeartbeat(now = new Date()): Promise<TelemetryEvent> {
  const { db } = getDb();
  const ws = await settingsRow();
  // Raw sql takes no Date parameter: pass the instant as text and cast it.
  const at = (d: Date) => sql`${d.toISOString()}::timestamptz`;
  const d1 = at(new Date(now.getTime() - DAY_MS));
  const d7 = at(new Date(now.getTime() - 7 * DAY_MS));
  const d30 = at(new Date(now.getTime() - 30 * DAY_MS));
  const until = at(now);

  // A person is active in a window when they changed something (activity_log),
  // signed in (a session made then), or used a token of theirs – an MCP
  // client, the desktop app's or a script's – in it. Sessions are never
  // touched after sign-in and a token keeps only its last use, so neither
  // alone sees someone who reads all day without writing.
  const [people, active, activity, runs, agents, mcp, size, clients] = await Promise.all([
    db.execute(sql`
      select count(*) filter (where is_active) as active_users, count(*) as total_users,
        count(*) filter (where is_active and locale = 'uk') as locale_uk,
        count(*) filter (where is_active and locale = 'en') as locale_en,
        count(*) filter (where is_active and locale not in ('uk', 'en')) as locale_other
      from users where actor_type = 'user'`),
    db.execute(sql`
      with seen as (
        select actor_id as user_id, created_at as at from activity_log
          where actor_type = 'user' and actor_id is not null and created_at >= ${d30} and created_at <= ${until}
        union all
        select user_id, created_at from sessions where created_at >= ${d30} and created_at <= ${until}
        union all
        -- A person's own tokens only: an agent run's token (an automation run as its
        -- owner) is used while nobody is there.
        select user_id, last_used_at from api_tokens
          where purpose = 'personal' and last_used_at >= ${d30} and last_used_at <= ${until}
      )
      select
        count(distinct s.user_id) filter (where s.at >= ${d1}) as dau,
        count(distinct s.user_id) filter (where s.at >= ${d7}) as wau,
        count(distinct s.user_id) as mau
      from seen s join users u on u.id = s.user_id and u.actor_type = 'user'`),
    db.execute(sql`
      select entity_type, actor_type, (via is not null) as via,
        count(*) filter (where created_at >= ${d1}) as c1, count(*) as c30
      from activity_log where created_at >= ${d30} and created_at <= ${until}
      group by 1, 2, 3`),
    db.execute(sql`
      select subject, count(*) filter (where started_at >= ${d1}) as c1, count(*) as c30
      from agent_runs where started_at >= ${d30} and started_at <= ${until}
      group by 1`),
    db.execute(sql`
      select
        (select count(*) from agent_profiles p join users u on u.id = p.user_id where u.is_active) as ordi_agents,
        (select count(*) from agent_profiles p join users u on u.id = p.user_id where u.is_active and p.enabled) as ordi_agents_enabled,
        (select count(*) from external_agents e join users u on u.id = e.user_id where u.is_active and e.kind = 'team') as team_agents,
        (select count(*) from external_agents e join users u on u.id = e.user_id where u.is_active and e.kind = 'personal') as personal_agents`),
    // A connected MCP client is a token issued through the OAuth consent page,
    // or one made by hand for a client that cannot sign in through a browser.
    db.execute(sql`
      select count(*) as tokens, count(distinct t.user_id) as people
      from api_tokens t join users u on u.id = t.user_id and u.actor_type = 'user'
      where t.revoked_at is null and (t.oauth_client_id is not null or t.for_client)
        and t.last_used_at >= ${d30} and t.last_used_at <= ${until}`),
    // Live records only: not deleted, not archived. A task counts while its project is not deleted.
    db.execute(sql`
      select
        (select count(*) from projects where deleted_at is null and status <> 'archived') as projects,
        (select count(*) from companies where deleted_at is null and status <> 'archived') as clients,
        (select count(*) from tasks t join projects p on p.id = t.project_id
          where t.deleted_at is null and p.deleted_at is null) as tasks`),
    // A session lasts a fixed 30 days and is never renewed, so a live one
    // means its person signed in within the last 30 days. Sessions that do
    // not say which client made them are counted in neither.
    db.execute(sql`
      select
        count(distinct s.user_id) filter (where s.client = 'desktop') as desktop,
        count(distinct s.user_id) filter (where s.client = 'web') as web
      from sessions s join users u on u.id = s.user_id and u.actor_type = 'user' and u.is_active
      where s.expires_at > ${until} and s.created_at <= ${until}`),
  ]);

  const p: TelemetryProperties = {
    $geoip_disable: true,
    $process_person_profile: false,
    $lib: 'ordi-api',
    schema_version: TELEMETRY_SCHEMA_VERSION,
    app_version: SERVER_VERSION,
    hosting: hostingKind(),
    deployment: deploymentKind(),
    // Read at call time, like hostingKind(): env.appUrl is frozen at boot and
    // falls back to localhost, which would make an unset APP_URL look like a trial.
    url_scope: urlScope(process.env.APP_URL),
    // Whole days since the workspace row was made: a new install from one
    // that has been running since before the statistics existed.
    install_age_days: Math.max(0, Math.floor((now.getTime() - ws.createdAt.getTime()) / DAY_MS)),
  };

  const peopleRow = people[0] ?? {};
  p.users_active = n(peopleRow.active_users);
  p.users_total = n(peopleRow.total_users);
  // The interface language active people chose: a fixed list, nothing else.
  p.people_locale_uk = n(peopleRow.locale_uk);
  p.people_locale_en = n(peopleRow.locale_en);
  p.people_locale_other = n(peopleRow.locale_other);
  const activeRow = active[0] ?? {};
  p.dau = n(activeRow.dau);
  p.wau = n(activeRow.wau);
  p.mau = n(activeRow.mau);

  const peopleByClient = clients[0] ?? {};
  p.people_desktop_30d = n(peopleByClient.desktop);
  p.people_web_30d = n(peopleByClient.web);

  const sizeRow = size[0] ?? {};
  p.size_projects = sizeBucket(n(sizeRow.projects));
  p.size_clients = sizeBucket(n(sizeRow.clients));
  p.size_tasks = sizeBucket(n(sizeRow.tasks));

  const modules = (ws.modules ?? {}) as Record<string, boolean | undefined>;
  p.modules_enabled = MODULE_KEYS.filter((k) => modules[k] !== false);

  for (const mod of TELEMETRY_MODULES) { p[`activity_1d_${mod}`] = 0; p[`activity_30d_${mod}`] = 0; }
  let human1 = 0; let human30 = 0; let agent1 = 0; let agent30 = 0; let via1 = 0; let via30 = 0;
  for (const row of activity) {
    const mod = moduleOfEntity(String(row.entity_type));
    const c1 = n(row.c1); const c30 = n(row.c30);
    p[`activity_1d_${mod}`] = (p[`activity_1d_${mod}`] as number) + c1;
    p[`activity_30d_${mod}`] = (p[`activity_30d_${mod}`] as number) + c30;
    if (row.actor_type === 'agent') { agent1 += c1; agent30 += c30; }
    else if (row.actor_type === 'user') { human1 += c1; human30 += c30; }
    // Written through a client that names itself – the ordi assistant today.
    if (row.via === true) { via1 += c1; via30 += c30; }
  }
  p.actions_1d_people = human1;
  p.actions_30d_people = human30;
  p.actions_1d_agents = agent1;
  p.actions_30d_agents = agent30;
  p.actions_1d_assistant = via1;
  p.actions_30d_assistant = via30;

  // Runs that actually started (a queued run cancelled first is not counted).
  // A run is a task's, an assistant conversation's or an automation's (a check constraint says so).
  const subjects = ['task', 'conversation', 'automation'];
  let runs1 = 0; let runs30 = 0;
  for (const subject of subjects) p[`agent_runs_30d_${subject}`] = 0;
  for (const row of runs) {
    runs1 += n(row.c1); runs30 += n(row.c30);
    if (subjects.includes(String(row.subject))) p[`agent_runs_30d_${row.subject}`] = n(row.c30);
  }
  p.agent_runs_1d = runs1;
  p.agent_runs_30d = runs30;

  const agentsRow = agents[0] ?? {};
  p.agents_ordi = n(agentsRow.ordi_agents);
  p.agents_ordi_enabled = n(agentsRow.ordi_agents_enabled);
  p.agents_external_team = n(agentsRow.team_agents);
  p.agents_external_personal = n(agentsRow.personal_agents);

  const mcpRow = mcp[0] ?? {};
  p.mcp_clients_active_30d = n(mcpRow.tokens);
  p.mcp_people_active_30d = n(mcpRow.people);

  return {
    event: TELEMETRY_EVENT,
    distinct_id: ws.instanceId,
    uuid: heartbeatUuid(ws.instanceId, now),
    timestamp: heartbeatTimestamp(now),
    properties: p,
  };
}

export type HeartbeatOutcome = 'sent' | 'disabled_env' | 'disabled_setting' | 'not_production' | 'no_key' | 'not_set_up' | 'failed';

/** Whether the next heartbeat would be sent, and if not, why. */
export async function telemetryStatus(): Promise<{ enabled: boolean; envDisabled: boolean; keyConfigured: boolean; sends: boolean; host: string }> {
  const [ws, setUpPending] = await Promise.all([settingsRow(), needsSetup()]);
  const { host, key } = telemetryTarget();
  const envDisabled = telemetryEnvDisabled();
  return {
    enabled: ws.telemetryEnabled,
    envDisabled,
    keyConfigured: !!key,
    sends: ws.telemetryEnabled && !envDisabled && !!key && sendsFromThisBuild() && !setUpPending,
    host,
  };
}

/** Send today's heartbeat. Never throws; a failure is logged at debug level only. */
export async function sendHeartbeat(now = new Date()): Promise<HeartbeatOutcome> {
  try {
    if (telemetryEnvDisabled()) return 'disabled_env';
    const { host, key } = telemetryTarget();
    if (!key) return 'no_key';
    if (!sendsFromThisBuild()) return 'not_production';
    const ws = await settingsRow();
    if (!ws.telemetryEnabled) return 'disabled_setting';
    // A `docker compose up` nobody has finished setting up is not an install
    // yet. The next daily run or the next boot after setup sends.
    if (await needsSetup()) return 'not_set_up';
    const event = await buildHeartbeat(now);
    const res = await fetch(`${host}/i/v0/e/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: key, ...event }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      logger.debug({ status: res.status }, 'usage statistics: capture refused');
      return 'failed';
    }
    return 'sent';
  } catch (e) {
    logger.debug({ err: e }, 'usage statistics: not sent');
    return 'failed';
  }
}
