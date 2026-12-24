/**
 * The repository a run works in, with a token that can clone and push.
 *
 * On the API side, not the worker's: minting an installation token needs
 * the GitHub App's private key, and a legacy connection keeps its token
 * encrypted with ENCRYPTION_KEY. The worker receives the finished binding
 * through its backend and never sees either.
 */
import { getDb, schema, eq, and } from '@ordi/db';
import { decrypt } from '../../lib/crypto';
import { githubAppConfigured, installationToken } from '../integrations/github-app';
import { BITBUCKET_WEB, bitbucketGitUser } from '../integrations/bitbucket';
import { openBitbucketCredentials } from '../integrations/bitbucket-sync';
import type { DbOrTx } from './runs';
import type { RepoBinding } from './workspace';

const { projectRepositories, gitRepositories, gitConnections } = schema;

/**
 * The first repository bound to the project, with a usable token, or null;
 * with `repositoryId`, that one and no other.
 */
export async function resolveRepository(projectId: string, repositoryId?: string): Promise<RepoBinding | null> {
  const { db } = getDb();
  const rows = await db.select({
    repositoryId: gitRepositories.id, fullName: gitRepositories.fullName, defaultBranch: gitRepositories.defaultBranch,
    provider: gitConnections.provider, instanceUrl: gitConnections.instanceUrl, installationId: gitConnections.installationId,
    credentials: gitConnections.credentials, status: gitConnections.status,
  }).from(projectRepositories)
    .innerJoin(gitRepositories, eq(gitRepositories.id, projectRepositories.repositoryId))
    .innerJoin(gitConnections, eq(gitConnections.id, gitRepositories.connectionId))
    .where(and(eq(projectRepositories.projectId, projectId), repositoryId ? eq(projectRepositories.repositoryId, repositoryId) : undefined));
  for (const r of rows) {
    if (r.status !== 'connected') continue;
    if (r.provider === 'github') {
      const htmlUrl = r.instanceUrl ?? 'https://github.com';
      if (r.installationId) {
        const app = await githubAppConfigured();
        if (!app) continue;
        const token = await installationToken(app, r.installationId);
        return { repositoryId: r.repositoryId, fullName: r.fullName, defaultBranch: r.defaultBranch, provider: 'github', instanceUrl: r.instanceUrl, token, htmlUrl };
      }
      const token = legacyToken(r.credentials);
      if (token) return { repositoryId: r.repositoryId, fullName: r.fullName, defaultBranch: r.defaultBranch, provider: 'github', instanceUrl: r.instanceUrl, token, htmlUrl };
      continue;
    }
    if (r.provider === 'bitbucket') {
      const creds = openBitbucketCredentials(r.credentials);
      if (!creds) continue;
      return {
        repositoryId: r.repositoryId, fullName: r.fullName, defaultBranch: r.defaultBranch, provider: 'bitbucket',
        instanceUrl: null, token: creds.token, htmlUrl: BITBUCKET_WEB,
        gitUser: bitbucketGitUser(creds), ...(creds.email ? { apiUser: creds.email } : {}),
      };
    }
    const token = legacyToken(r.credentials);
    if (token && r.instanceUrl) {
      return { repositoryId: r.repositoryId, fullName: r.fullName, defaultBranch: r.defaultBranch, provider: r.provider, instanceUrl: r.instanceUrl, token, htmlUrl: r.instanceUrl };
    }
  }
  return null;
}

/** Whether the project has this repository, through a connection that is there. */
export async function hasLiveRepository(db: DbOrTx, projectId: string, repositoryId: string): Promise<boolean> {
  const [row] = await db.select({ id: gitRepositories.id }).from(projectRepositories)
    .innerJoin(gitRepositories, eq(gitRepositories.id, projectRepositories.repositoryId))
    .innerJoin(gitConnections, eq(gitConnections.id, gitRepositories.connectionId))
    .where(and(eq(projectRepositories.projectId, projectId), eq(projectRepositories.repositoryId, repositoryId), eq(gitConnections.status, 'connected')));
  return Boolean(row);
}

/** The token of a connection made with one, not with an app. */
export function legacyToken(credentials: unknown): string | null {
  try {
    const parsed = JSON.parse(decrypt(credentials as string)) as { token?: string };
    return parsed.token ?? null;
  } catch {
    return null;
  }
}
