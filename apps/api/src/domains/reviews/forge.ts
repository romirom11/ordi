/**
 * What reviews need of the forge (plan 2026-12-24-001, U2): the pull request
 * as it is now, its changed files, a checkout, and one posted review. GitHub
 * and Bitbucket Cloud, each through the connection the repository came with.
 *
 * Calls that post have no retry of their own: a call that timed out may have
 * been carried out, so the caller looks for the review's marker first.
 */
import { getDb, schema, eq } from '@ordi/db';
import type { DiffFile, DiffSide } from '@ordi/shared';
import { githubApiBase } from '../../lib/github-api';
import { legacyToken } from '../agents/repository';
import type { RepoBinding } from '../agents/workspace';
import { bbFetch, BITBUCKET_API, BITBUCKET_WEB, bitbucketAuthHeader, BitbucketApiError, bitbucketGitUser, bitbucketPullRequest, repoPath, type BitbucketCredentials } from '../integrations/bitbucket';
import { openBitbucketCredentials } from '../integrations/bitbucket-sync';
import { githubPullRequest } from '../integrations/git-webhook';
import { githubAppConfigured, installationToken, repositoryReadToken } from '../integrations/github-app';
import type { PullRequestDelivery, PullRequestRepository } from '../integrations/pull-requests';
import { splitDiff } from './findings';

const { gitRepositories, gitConnections } = schema;

const TIMEOUT_MS = 20_000;
/** Files a review asks the forge for; a pull request past it is over any sensible line limit as well. */
const MAX_FILES = 1_000;
const MAX_DIFF_BYTES = 12 * 1024 * 1024;

export class ForgeError extends Error {
  constructor(message: string, readonly status: number | null, readonly retryable: boolean) {
    super(message);
    this.name = 'ForgeError';
  }
  /** The forge said no – no access, no such pull request – and will say it again. */
  get refused(): boolean {
    return this.status !== null && !this.retryable;
  }
}

const temporary = (status: number) => status === 408 || status === 429 || status >= 500;

/** Any failure of a call as a ForgeError: one without a status never reached the forge, or got no answer. */
export function forgeError(e: unknown): ForgeError {
  if (e instanceof ForgeError) return e;
  const status = e instanceof BitbucketApiError ? e.status : typeof (e as { status?: unknown })?.status === 'number' ? (e as { status: number }).status : null;
  return new ForgeError((e as Error)?.message ?? 'The forge did not answer', status, status === null || temporary(status));
}

export interface ForgePullRequest {
  delivery: PullRequestDelivery;
  additions: number;
  deletions: number;
  changedFiles: number;
}

export interface InlineComment { path: string; line: number; side: DiffSide; body: string; key: string }

export interface PostInput {
  number: number;
  reviewId: string;
  /** The commit the comments are placed on; null lets the forge take the newest. */
  commitId: string | null;
  body: string;
  comments: InlineComment[];
  /** The body to use when `keys` of the comments could not be placed. */
  bodyWith: (keys: ReadonlySet<string>) => string;
}
export interface Posted { url: string; forgeId: string; /** Comments that ended up in the body. */ unplaced: string[] }

export interface Forge {
  provider: 'github' | 'bitbucket';
  repository: PullRequestRepository;
  pullRequest(number: number): Promise<ForgePullRequest>;
  /** The changed files, and the commit they are of when the forge says. */
  files(number: number): Promise<{ files: DiffFile[]; headSha: string | null }>;
  /** A repository binding that can only read, where the forge can make one. */
  readBinding(): Promise<RepoBinding>;
  checkoutRefs(pr: { number: number; headRef: string }): string[];
  /** The review as posted earlier, by its marker. */
  findPosted(number: number, reviewId: string): Promise<Posted | null>;
  post(input: PostInput): Promise<Posted>;
}

/** The forge behind a repository ordi is connected to; null when the connection cannot be used. */
export async function forgeOf(repositoryId: string): Promise<Forge | null> {
  const [r] = await getDb().db.select({
    id: gitRepositories.id, externalId: gitRepositories.externalId, fullName: gitRepositories.fullName, defaultBranch: gitRepositories.defaultBranch,
    provider: gitConnections.provider, instanceUrl: gitConnections.instanceUrl, installationId: gitConnections.installationId,
    credentials: gitConnections.credentials, status: gitConnections.status,
  }).from(gitRepositories).innerJoin(gitConnections, eq(gitConnections.id, gitRepositories.connectionId)).where(eq(gitRepositories.id, repositoryId));
  if (!r || r.status !== 'connected' || !/^[\w.-]+\/[\w.-]+$/.test(r.fullName)) return null;
  const common = { repositoryId: r.id, fullName: r.fullName, defaultBranch: r.defaultBranch };
  if (r.provider === 'bitbucket') {
    const creds = openBitbucketCredentials(r.credentials);
    return creds ? bitbucketForge(creds, common) : null;
  }
  if (r.provider !== 'github') return null;
  const htmlUrl = r.instanceUrl ?? 'https://github.com';
  if (r.installationId) {
    const app = await githubAppConfigured();
    if (!app) return null;
    const installationId = r.installationId;
    return githubForge({
      ...common, htmlUrl, instanceUrl: r.instanceUrl,
      token: () => installationToken(app, installationId), readToken: () => repositoryReadToken(app, installationId, r.externalId),
    });
  }
  const token = legacyToken(r.credentials);
  return token ? githubForge({ ...common, htmlUrl, instanceUrl: r.instanceUrl, token: async () => token, readToken: async () => token }) : null;
}

// ── GitHub ──

export const githubMarker = (reviewId: string) => `<!-- ordi-review:${reviewId} -->`;

function githubForge(r: {
  repositoryId: string; fullName: string; defaultBranch: string; htmlUrl: string; instanceUrl: string | null;
  token: () => Promise<string>; readToken: () => Promise<string>;
}): Forge {
  const base = `${githubApiBase(r.htmlUrl)}/repos/${r.fullName.split('/').map(encodeURIComponent).join('/')}`;
  async function call<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${base}${path}`, {
        method: init.method ?? 'GET',
        headers: {
          Authorization: `Bearer ${await r.token()}`, Accept: 'application/vnd.github+json', 'User-Agent': 'ordi',
          ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      throw forgeError(e);
    }
    if (!res.ok) {
      const detail = await res.json().then((d) => String((d as { message?: string }).message ?? ''), () => '');
      // GitHub answers a spent rate limit with 403 as well.
      const limited = res.status === 403 && (res.headers.get('x-ratelimit-remaining') === '0' || res.headers.has('retry-after') || /rate limit/i.test(detail));
      throw new ForgeError(`GitHub answered ${res.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`, res.status, limited || temporary(res.status));
    }
    return (await res.json()) as T;
  }

  const repository: PullRequestRepository = { id: r.repositoryId, fullName: r.fullName, provider: 'github', webUrl: r.htmlUrl };
  return {
    provider: 'github',
    repository,
    async pullRequest(number) {
      const pr = await call<any>(`/pulls/${number}`);
      const delivery = githubPullRequest(pr, 'other');
      if (!delivery) throw new ForgeError('GitHub described the pull request without its commit', 404, false);
      return { delivery, additions: Number(pr.additions) || 0, deletions: Number(pr.deletions) || 0, changedFiles: Number(pr.changed_files) || 0 };
    },
    async files(number) {
      const files: DiffFile[] = [];
      let headSha: string | null = null;
      for (let page = 1; files.length < MAX_FILES; page += 1) {
        const rows = await call<any[]>(`/pulls/${number}/files?per_page=100&page=${page}`);
        for (const f of rows) {
          headSha ??= /[?&]ref=([0-9a-f]{40,64})/.exec(String(f.contents_url ?? ''))?.[1] ?? null;
          files.push({
            path: String(f.filename), previousPath: f.previous_filename ?? null, status: String(f.status ?? 'modified'),
            additions: Number(f.additions) || 0, deletions: Number(f.deletions) || 0, patch: typeof f.patch === 'string' ? f.patch : null,
          });
        }
        if (rows.length < 100) break;
      }
      return { files, headSha };
    },
    async readBinding() {
      return {
        repositoryId: r.repositoryId, fullName: r.fullName, defaultBranch: r.defaultBranch, provider: 'github', instanceUrl: r.instanceUrl,
        token: await r.readToken().catch((e) => { throw forgeError(e); }), htmlUrl: r.htmlUrl,
      };
    },
    checkoutRefs: (pr) => [`refs/pull/${pr.number}/head`],
    async findPosted(number, reviewId) {
      for (let page = 1; page <= 20; page += 1) {
        const rows = await call<any[]>(`/pulls/${number}/reviews?per_page=100&page=${page}`);
        const hit = rows.find((v) => typeof v.body === 'string' && v.body.includes(githubMarker(reviewId)));
        if (hit) return { url: String(hit.html_url ?? ''), forgeId: String(hit.id), unplaced: [] };
        if (rows.length < 100) return null;
      }
      return null;
    },
    async post(input) {
      const send = (body: string, comments: InlineComment[], commitId: string | null) => call<any>(`/pulls/${input.number}/reviews`, {
        method: 'POST',
        body: {
          // Never an approval, never a request for changes (KD): a person decides.
          event: 'COMMENT', body: `${body}\n\n${githubMarker(input.reviewId)}`,
          ...(commitId ? { commit_id: commitId } : {}),
          ...(comments.length ? { comments: comments.map((c) => ({ path: c.path, line: c.line, side: c.side, body: c.body })) } : {}),
        },
      });
      try {
        const done = await send(input.body, input.comments, input.commitId);
        return { url: String(done.html_url ?? ''), forgeId: String(done.id), unplaced: [] };
      } catch (e) {
        // One line GitHub does not take refuses the whole review: everything goes in the body instead.
        if (!(e instanceof ForgeError) || e.status !== 422) throw e;
        const unplaced = input.comments.map((c) => c.key);
        const done = await send(input.bodyWith(new Set(unplaced)), [], null);
        return { url: String(done.html_url ?? ''), forgeId: String(done.id), unplaced };
      }
    },
  };
}

// ── Bitbucket Cloud ──

/** Bitbucket shows no HTML comments; a link definition nothing refers to is not shown either. */
export const bitbucketMarker = (reviewId: string, part: string) => `[//]: # (ordi-review:${reviewId}:${part})`;

function bitbucketForge(creds: BitbucketCredentials, r: { repositoryId: string; fullName: string; defaultBranch: string }): Forge {
  const repo = repoPath(r.fullName);
  const what = `reviewing a pull request of ${r.fullName}`;
  const call = <T>(path: string, init?: { method?: string; body?: unknown }) => bbFetch<T>(creds, path, what, init).catch((e) => { throw forgeError(e); });
  const pullRequest = (number: number) => `${repo}/pullrequests/${number}`;
  async function pages(path: string, max: number): Promise<any[]> {
    const out: any[] = [];
    let next: string | undefined = path;
    while (next && out.length < max) {
      // `next` is Bitbucket's own; the token goes nowhere else.
      if (next.startsWith('http') && !next.startsWith(`${BITBUCKET_API}/`)) break;
      const data: { values?: any[]; next?: string } = await call(next);
      out.push(...(data.values ?? []));
      next = data.next;
    }
    return out;
  }
  const diffstat = (number: number) => pages(`${pullRequest(number)}/diffstat?pagelen=100`, MAX_FILES);
  /** The comments of this review already there, by the part their marker names. */
  async function posted(number: number, reviewId: string): Promise<Map<string, any>> {
    const found = new Map<string, any>();
    for (const c of await pages(`${pullRequest(number)}/comments?pagelen=100`, 5_000)) {
      if (c.deleted) continue;
      const part = new RegExp(`ordi-review:${reviewId}:([\\w-]+)`).exec(String(c.content?.raw ?? ''))?.[1];
      if (part && !found.has(part)) found.set(part, c);
    }
    return found;
  }
  const comment = (number: number, raw: string, inline?: { path: string; to?: number; from?: number }) =>
    call<any>(`${pullRequest(number)}/comments`, { method: 'POST', body: { content: { raw }, ...(inline ? { inline } : {}) } });
  const asPosted = (c: any, unplaced: string[]): Posted => ({ url: String(c.links?.html?.href ?? ''), forgeId: String(c.id), unplaced });

  return {
    provider: 'bitbucket',
    repository: { id: r.repositoryId, fullName: r.fullName, provider: 'bitbucket', webUrl: BITBUCKET_WEB },
    async pullRequest(number) {
      const [pr, about, stat] = await Promise.all([call<any>(pullRequest(number)), call<any>(repo), diffstat(number)]);
      const delivery = bitbucketPullRequest('pullrequest:updated', { pullrequest: pr, repository: about });
      if (!delivery?.headSha) throw new ForgeError('Bitbucket described the pull request without its commit', 404, false);
      const sum = (key: string) => stat.reduce((n, f) => n + (Number(f[key]) || 0), 0);
      return { delivery, additions: sum('lines_added'), deletions: sum('lines_removed'), changedFiles: stat.length };
    },
    async files(number) {
      const stat = await diffstat(number);
      let res: Response;
      try {
        res = await fetch(`${BITBUCKET_API}${pullRequest(number)}/diff`, {
          headers: { Authorization: bitbucketAuthHeader(creds), Accept: 'text/plain', 'User-Agent': 'ordi' }, signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch (e) {
        throw forgeError(e);
      }
      if (!res.ok) throw new ForgeError(`Bitbucket answered ${res.status} for the diff`, res.status, temporary(res.status));
      const text = await res.text();
      const patches = text.length > MAX_DIFF_BYTES ? new Map<string, string>() : splitDiff(text);
      return {
        headSha: null,
        files: stat.map((f): DiffFile => {
          const path = String(f.new?.path ?? f.old?.path ?? '');
          return {
            path, previousPath: f.old?.path && f.old.path !== path ? String(f.old.path) : null, status: String(f.status ?? 'modified'),
            additions: Number(f.lines_added) || 0, deletions: Number(f.lines_removed) || 0, patch: patches.get(path) ?? null,
          };
        }),
      };
    },
    async readBinding() {
      return {
        repositoryId: r.repositoryId, fullName: r.fullName, defaultBranch: r.defaultBranch, provider: 'bitbucket', instanceUrl: null,
        token: creds.token, htmlUrl: BITBUCKET_WEB, gitUser: bitbucketGitUser(creds), ...(creds.email ? { apiUser: creds.email } : {}),
      };
    },
    checkoutRefs: (pr) => [`refs/heads/${pr.headRef}`],
    async findPosted(number, reviewId) {
      const summary = (await posted(number, reviewId)).get('summary');
      return summary ? asPosted(summary, []) : null;
    },
    /**
     * Bitbucket has no review to post at once: a comment per line, then the
     * summary. Each carries its marker, so a post that broke off goes on
     * where it stopped, and a line Bitbucket refuses moves to the summary.
     */
    async post(input) {
      const there = await posted(input.number, input.reviewId);
      const before = there.get('summary');
      if (before) return asPosted(before, []);
      const unplaced: string[] = [];
      for (const c of input.comments) {
        if (there.has(c.key)) continue;
        try {
          await comment(input.number, `${c.body}\n\n${bitbucketMarker(input.reviewId, c.key)}`, { path: c.path, ...(c.side === 'LEFT' ? { from: c.line } : { to: c.line }) });
        } catch (e) {
          const failure = forgeError(e);
          if (failure.retryable || failure.status === 401 || failure.status === 403) throw failure;
          unplaced.push(c.key);
        }
      }
      const body = unplaced.length ? input.bodyWith(new Set(unplaced)) : input.body;
      return asPosted(await comment(input.number, `${body}\n\n${bitbucketMarker(input.reviewId, 'summary')}`), unplaced);
    },
  };
}
