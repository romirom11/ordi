/**
 * What the GitHub App may do against what ordi uses (plan 2026-12-24-001,
 * R8). GitHub changes the permissions and events of an existing app only by
 * hand on the app's page, and each installation keeps the old ones until its
 * owner approves the new. `GET /app` and `GET /app/installations/{id}` tell
 * the two steps apart.
 */
import { getDb, schema, eq, and, isNotNull } from '@ordi/db';
import type { GithubAppConfig } from '../../lib/runtime-config';
import { githubApiBase } from '../../lib/github-api';
import { logger } from '../../lib/logger';
import { GITHUB_APP_EVENTS, GITHUB_APP_PERMISSIONS, buildAppJwt } from './github-app';

export interface GithubAppMissing {
  permissions: { name: string; access: string }[];
  events: string[];
}
export interface GithubAppAccess {
  /** What the app itself does not ask for yet, and its Permissions & events page. Null: nothing missing. */
  app: (GithubAppMissing & { settingsUrl: string }) | null;
  /** Accounts that have yet to approve what ordi uses, each with its installation's page. */
  installations: (GithubAppMissing & { id: string; account: string; url: string })[];
}

const RANK: Record<string, number> = { read: 1, write: 2, admin: 3 };

/** What `granted` lacks of what ordi uses; null when nothing. */
export function missingAccess(granted: { permissions?: Record<string, string>; events?: string[] }): GithubAppMissing | null {
  const permissions = Object.entries(GITHUB_APP_PERMISSIONS)
    .filter(([name, access]) => (RANK[granted.permissions?.[name] ?? ''] ?? 0) < RANK[access]!)
    .map(([name, access]) => ({ name, access }));
  const events = GITHUB_APP_EVENTS.filter((e) => !granted.events?.includes(e));
  return permissions.length || events.length ? { permissions, events } : null;
}

interface AppInfo { slug?: string; owner?: { login?: string; type?: string }; permissions?: Record<string, string>; events?: string[] }
interface InstallationInfo { html_url?: string; account?: { login?: string }; permissions?: Record<string, string>; events?: string[] }

/** The app's Permissions & events page: under its owner's settings, a person's or an organization's. */
export function appSettingsUrl(app: Pick<GithubAppConfig, 'htmlUrl' | 'slug'>, info: Pick<AppInfo, 'slug' | 'owner'>): string {
  const login = info.owner?.login;
  // An enterprise's app has no login to build the address from: its public page links on.
  if (!login) return app.htmlUrl;
  const owner = info.owner?.type === 'Organization' ? `/organizations/${encodeURIComponent(login)}` : '';
  return `${new URL(app.htmlUrl).origin}${owner}/settings/apps/${encodeURIComponent(info.slug ?? app.slug)}/permissions`;
}

const FRESH_MS = 5 * 60_000;
/** GitHub not answering is asked again sooner, but not on every page load. */
const FAILED_MS = 30_000;
let cache: { appId: string; until: number; value: Promise<GithubAppAccess | null> } | null = null;

/** The next read asks GitHub again: an installation was approved, or a person pressed "Check again". */
export function forgetGithubAppAccess(): void {
  cache = null;
}

/** Null when GitHub cannot be asked: the page then says nothing. Never throws. */
export function githubAppAccess(app: GithubAppConfig): Promise<GithubAppAccess | null> {
  if (cache && cache.appId === app.appId && cache.until > Date.now()) return cache.value;
  const entry = {
    appId: app.appId, until: Date.now() + FRESH_MS,
    value: readAccess(app).catch((e: unknown) => {
      logger.warn({ err: e }, 'could not read the GitHub App\'s permissions');
      entry.until = Date.now() + FAILED_MS;
      return null;
    }),
  };
  cache = entry;
  return entry.value;
}

async function readAccess(app: GithubAppConfig): Promise<GithubAppAccess> {
  const read = async <T>(path: string): Promise<T | null> => {
    const res = await fetch(`${githubApiBase(app.htmlUrl)}${path}`, {
      headers: { Authorization: `Bearer ${buildAppJwt(app.appId, app.privateKey)}`, Accept: 'application/vnd.github+json', 'User-Agent': 'ordi' },
      signal: AbortSignal.timeout(10_000),
    });
    // An installation removed on GitHub has nothing left to approve.
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`github ${path} failed: ${res.status}`);
    return (await res.json()) as T;
  };
  const connections = await getDb().db.select({ installationId: schema.gitConnections.installationId, account: schema.gitConnections.accountLogin })
    .from(schema.gitConnections)
    .where(and(eq(schema.gitConnections.provider, 'github'), eq(schema.gitConnections.status, 'connected'), isNotNull(schema.gitConnections.installationId)));
  const [info, ...installed] = await Promise.all([
    read<AppInfo>('/app'),
    ...connections.map(async (c) => ({ ...c, info: await read<InstallationInfo>(`/app/installations/${encodeURIComponent(c.installationId!)}`) })),
  ]);
  if (!info) throw new Error('github does not know the app');
  const missing = missingAccess(info);
  const origin = new URL(app.htmlUrl).origin;
  return {
    app: missing && { ...missing, settingsUrl: appSettingsUrl(app, info) },
    installations: installed.flatMap((i) => {
      const lacks = i.info ? missingAccess(i.info) : null;
      if (!lacks) return [];
      const page = i.info!.html_url;
      return [{
        ...lacks, id: i.installationId!, account: i.info!.account?.login ?? i.account ?? '',
        url: page?.startsWith(`${origin}/`) ? page : `${origin}/settings/installations/${encodeURIComponent(i.installationId!)}`,
      }];
    }),
  };
}
