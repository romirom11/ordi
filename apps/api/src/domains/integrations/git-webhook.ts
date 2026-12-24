/**
 * The pull request side of the incoming git webhook (plan 2026-12-24-001,
 * U1): what a delivery says about a pull request or about the checks of a
 * commit, for GitHub and Bitbucket. Linking tasks to branches, commits and
 * pull requests stays in the route (public/routes.ts) and git-links.ts.
 *
 * The route calls this only for a delivery whose signature it has checked.
 */
import { githubAppConfigured, getPullRequest } from './github-app';
import { bitbucketFailedCommit, bitbucketPullRequest, BITBUCKET_WEB } from './bitbucket';
import {
  recordFailedChecks, syncPullRequest,
  type PullRequestDelivery, type PullRequestRepository, type PullRequestState, type PullRequestSync,
} from './pull-requests';

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const COMMIT = /^[0-9a-f]{40,64}$/;

/** `2026-12-24T10:00:00Z` as a time; null for anything else. */
export function forgeTime(v: unknown): Date | null {
  const at = typeof v === 'string' ? new Date(v) : null;
  return at && !Number.isNaN(at.getTime()) ? at : null;
}

const GITHUB_ACTIONS: Record<string, PullRequestDelivery['action']> = {
  opened: 'opened', reopened: 'reopened', synchronize: 'updated', closed: 'closed', edited: 'other',
  ready_for_review: 'ready_for_review', converted_to_draft: 'converted_to_draft',
};

/** A pull request as GitHub's API and its webhooks both describe it. Null when it lacks what a row needs. */
export function githubPullRequest(pr: any, action: PullRequestDelivery['action'], repository?: any): PullRequestDelivery | null {
  const headRef = str(pr?.head?.ref);
  const headSha = str(pr?.head?.sha);
  if (!Number.isInteger(pr?.number) || !headRef || !headSha || !COMMIT.test(headSha)) return null;
  const base = pr.base?.repo ?? repository;
  const state: PullRequestState = pr.merged === true || pr.merged_at ? 'merged' : pr.state === 'closed' ? 'closed' : 'open';
  return {
    action, number: pr.number, title: str(pr.title) ?? '', body: str(pr.body) ?? '', state, draft: pr.draft === true,
    headRef, headSha, headRepo: str(pr.head.repo?.full_name),
    // The head repository is null once a fork is deleted.
    isFork: !pr.head.repo || (pr.head.repo.id != null && base?.id != null ? pr.head.repo.id !== base.id : pr.head.repo.full_name !== base?.full_name),
    repoPublic: typeof (repository ?? base)?.private === 'boolean' ? !(repository ?? base).private : null,
    baseRef: str(pr.base?.ref), authorLogin: str(pr.user?.login), authorId: pr.user?.id != null ? String(pr.user.id) : null,
    updatedAt: forgeTime(pr.updated_at),
  };
}

/** Conclusions that are a failure. Cancelled and action_required are a person's to settle. */
export const FAILED_CONCLUSIONS = new Set(['failure', 'timed_out', 'startup_failure']);

/** The commit whose checks failed, and the pull requests of this repository GitHub names for it (none for a fork's). */
export function githubFailedSuite(payload: any): { sha: string; numbers: number[] } | null {
  const suite = payload?.check_suite;
  if (payload?.action !== 'completed' || !FAILED_CONCLUSIONS.has(suite?.conclusion)) return null;
  const sha = str(suite.head_sha);
  if (!sha || !COMMIT.test(sha)) return null;
  const listed: any[] = Array.isArray(suite.pull_requests) ? suite.pull_requests : [];
  const numbers = listed
    .filter((p) => Number.isInteger(p?.number) && p.base?.repo?.id != null && p.base.repo.id === payload.repository?.id)
    .map((p) => p.number as number);
  return { sha, numbers: [...new Set(numbers)].slice(0, 10) };
}

export interface GitWebhookConnection {
  provider: string;
  instanceUrl: string | null;
  installationId: string | null;
}
export interface GitWebhookRepository { id: string; externalId: string; fullName: string }

/** The repository the payload is about, by the forge's id or its full name: never a guess. */
function repositoryOf(repositories: GitWebhookRepository[], payload: any): GitWebhookRepository | undefined {
  const ids = [payload?.repository?.id, payload?.repository?.uuid].filter((v) => v != null).map(String);
  return repositories.find((r) => ids.includes(r.externalId)) ?? repositories.find((r) => r.fullName === payload?.repository?.full_name);
}

function originOf(url: string): string {
  try { return new URL(url).origin; } catch { return 'https://github.com'; }
}

/** What happened, for the log: `#42 opened, ci_failed`. */
const told = (sync: PullRequestSync | null): string[] =>
  (sync?.transitions.length ? [`#${sync.pullRequest.number} ${sync.transitions.join(', ')}`] : []);

/**
 * Take what a verified delivery says about pull requests. Returns what
 * changed, in words for the log; empty when it was not about one.
 */
export async function handlePullRequestDelivery(input: {
  event: string | null; payload: any; connection: GitWebhookConnection; repositories: GitWebhookRepository[];
}): Promise<string[]> {
  const { event, payload, connection } = input;
  const found = repositoryOf(input.repositories, payload);
  if (!found) return [];

  if (connection.provider === 'github') {
    const app = connection.installationId ? await githubAppConfigured() : null;
    const repo: PullRequestRepository = {
      id: found.id, fullName: found.fullName, provider: 'github',
      webUrl: app ? originOf(app.htmlUrl) : connection.instanceUrl ?? 'https://github.com',
    };
    if (event === 'pull_request') {
      const action = GITHUB_ACTIONS[String(payload?.action)];
      const delivery = action ? githubPullRequest(payload.pull_request, action, payload.repository) : null;
      if (!delivery) return [];
      return told(await syncPullRequest(repo, delivery, { byApp: app?.slug ? payload.sender?.login === `${app.slug}[bot]` : undefined }));
    }
    if (event === 'check_suite') {
      const failed = githubFailedSuite(payload);
      if (!failed) return [];
      const result = await recordFailedChecks(repo.id, failed.sha);
      if (!result) return [];
      if (result.matched || !app || !failed.numbers.length) return result.announced.map((p) => `#${p.number} ci_failed`);
      // A pull request from before ordi kept them, or one whose opening is
      // still on its way: read it, and its new row is told of the failure.
      const out: string[] = [];
      for (const number of failed.numbers) {
        const delivery = githubPullRequest(await getPullRequest(app, connection.installationId!, repo.fullName, number), 'other');
        if (delivery) out.push(...told(await syncPullRequest(repo, delivery)));
      }
      return out;
    }
    return [];
  }

  if (connection.provider === 'bitbucket') {
    const repo: PullRequestRepository = { id: found.id, fullName: found.fullName, provider: 'bitbucket', webUrl: BITBUCKET_WEB };
    const sha = bitbucketFailedCommit(event, payload);
    if (sha) return ((await recordFailedChecks(repo.id, sha))?.announced ?? []).map((p) => `#${p.number} ci_failed`);
    const delivery = bitbucketPullRequest(event, payload);
    return delivery ? told(await syncPullRequest(repo, delivery)) : [];
  }
  return [];
}
