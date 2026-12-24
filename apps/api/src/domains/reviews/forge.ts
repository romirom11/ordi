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
import { FAILED_CONCLUSIONS, githubPullRequest } from '../integrations/git-webhook';
import { githubAppConfigured, installationToken, repositoryReadToken } from '../integrations/github-app';
import type { PullRequestDelivery, PullRequestRepository } from '../integrations/pull-requests';
import { splitDiff } from './findings';
import { downloadLog, type DownloadedLog } from './log-download';

const { gitRepositories, gitConnections } = schema;

const TIMEOUT_MS = 20_000;
/** Files a review asks the forge for; a pull request past it is over any sensible line limit as well. */
const MAX_FILES = 1_000;
const MAX_DIFF_BYTES = 12 * 1024 * 1024;
/** Failed steps of one Bitbucket pipeline whose logs are read. */
const MAX_STEPS = 3;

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

/** An answer that is not a success, as a ForgeError. A spent rate limit is no refusal, though GitHub answers it with 403 as well. */
export async function statusError(res: Response, about: string): Promise<ForgeError> {
  const detail = await res.json().then((d) => String((d as { message?: string }).message ?? ''), () => '');
  const limited = res.status === 403 && (res.headers.get('x-ratelimit-remaining') === '0' || res.headers.has('retry-after') || /rate limit/i.test(detail));
  return new ForgeError(`The forge answered ${res.status} for ${about}${detail ? `: ${detail.slice(0, 200)}` : ''}`, res.status, limited || temporary(res.status));
}

const pause = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });
/** Between attempts of a call that only reads. */
let retryDelays = [1_000, 4_000];
/** Test seam: no waiting between attempts. */
export function setForgeRetryDelays(ms: number[] | null): void { retryDelays = ms ?? [1_000, 4_000]; }

/** A read of the forge, tried again when it did not answer. Never for a call that posts. */
export async function reading<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fn();
    } catch (e) {
      const failure = forgeError(e);
      if (!failure.retryable || attempt >= retryDelays.length) throw failure;
      await pause(retryDelays[attempt]!);
    }
  }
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
/** A check that fails on a commit now, as the forge lists it. */
export interface FailedCheck {
  name: string;
  url: string | null;
  /** Its own title and summary, or the description of a status. */
  description: string | null;
  /** What readCheck goes by; null for a check of which there is no more to read. */
  ref: { check: string | null; job: string | null };
}
export interface CheckDetails {
  annotations: Array<{ path: string | null; line: number | null; level: string; message: string }>;
  /** The logs of its failed jobs or steps. Raw: they may hold secrets. */
  logs: Array<DownloadedLog & { name: string | null }>;
  /** Whether there are logs that the connection may not read, or that could not be had. */
  missing: 'denied' | 'unavailable' | null;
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
  /** The checks that fail on the commit, each at its latest attempt. */
  failedChecks(sha: string): Promise<FailedCheck[]>;
  /** One of them in detail. A log that cannot be had is no failure; an answer that never came is. */
  readCheck(sha: string, check: FailedCheck): Promise<CheckDetails>;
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

/** A log, or why there is none. An answer that never came is thrown, for the caller to try again. */
async function logOrReason(download: () => Promise<DownloadedLog>, name: string | null): Promise<Pick<CheckDetails, 'logs' | 'missing'>> {
  try {
    return { logs: [{ ...await reading(download), name }], missing: null };
  } catch (e) {
    const failure = forgeError(e);
    return { logs: [], missing: failure.refused && (failure.status === 401 || failure.status === 403) ? 'denied' : 'unavailable' };
  }
}

const said = (...parts: unknown[]): string | null => parts.filter((p): p is string => typeof p === 'string' && p.trim() !== '').join('\n\n') || null;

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
    if (!res.ok) throw await statusError(res, path.split('?')[0]!);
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
    async failedChecks(sha) {
      const latest = new Map<string, any>();
      for (let page = 1; page <= 10; page += 1) {
        // `latest` leaves out the attempts before a re-run, failed or not.
        const { check_runs: rows } = await call<{ check_runs: any[] }>(`/commits/${sha}/check-runs?filter=latest&per_page=100&page=${page}`);
        for (const c of rows) {
          const key = `${c.app?.id}:${c.check_suite?.id}:${c.name}`;
          if (!(Number(latest.get(key)?.id) > Number(c.id))) latest.set(key, c);
        }
        if (rows.length < 100) break;
      }
      return [...latest.values()].filter((c) => c.status === 'completed' && FAILED_CONCLUSIONS.has(c.conclusion)).map((c) => ({
        name: String(c.name), url: c.html_url ?? c.details_url ?? null, description: said(c.output?.title, c.output?.summary),
        ref: {
          check: Number(c.output?.annotations_count) > 0 ? String(c.id) : null,
          // A job of Actions is a check run by the same id; its page names it too.
          job: c.app?.slug === 'github-actions' ? /\/job\/(\d+)/.exec(String(c.details_url ?? ''))?.[1] ?? String(c.id) : null,
        },
      }));
    },
    async readCheck(_sha, check) {
      const annotations = check.ref.check
        ? (await reading(() => call<any[]>(`/check-runs/${check.ref.check}/annotations?per_page=50`))).map((a) => ({
          path: typeof a.path === 'string' && a.path !== '.github' ? a.path : null, line: Number(a.start_line) || null, level: String(a.annotation_level ?? 'notice'),
          message: said(a.title, a.message) ?? '',
        }))
        : [];
      const { job } = check.ref;
      if (!job) return { annotations, logs: [], missing: null };
      return { annotations, ...await logOrReason(async () => downloadLog(`${base}/actions/jobs/${job}/logs`, `Bearer ${await r.token()}`), null) };
    },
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
    async failedChecks(sha) {
      // One status per key: a new attempt writes over the one before.
      return (await pages(`${repo}/commit/${sha}/statuses?pagelen=100`, 500)).filter((s) => s.state === 'FAILED').map((s) => {
        const url = typeof s.url === 'string' ? s.url : null;
        // Bitbucket's own Pipelines are known by their page. Any other build system keeps its logs to itself.
        const pipeline = url?.startsWith(`${BITBUCKET_WEB}/`) ? /\/pipelines\/(?:home#!\/)?results\/(\d+)/.exec(url)?.[1] ?? null : null;
        return { name: String(s.name || s.key || 'build'), url, description: pipeline ? null : said(s.description), ref: { check: null, job: pipeline } };
      });
    },
    async readCheck(sha, check) {
      const none = { annotations: [], logs: [] };
      if (!check.ref.job) return { ...none, missing: null };
      let steps: Array<{ uuid: string; name: string | null }>;
      let pipeline: string;
      try {
        // Pipelines are found by the whole hash, and a pull request names the commit by its first 12 characters.
        const { hash } = sha.length >= 40 ? { hash: sha } : await reading(() => call<{ hash: string }>(`${repo}/commit/${sha}`));
        const found = (await reading(() => pages(`${repo}/pipelines?target.commit.hash=${encodeURIComponent(hash)}&sort=-created_on&pagelen=50`, 200)))
          .find((p) => String(p.build_number) === check.ref.job && String(p.target?.commit?.hash ?? hash).startsWith(sha));
        if (!found) return { ...none, missing: 'unavailable' };
        pipeline = `${repo}/pipelines/${encodeURIComponent(String(found.uuid))}`;
        steps = (await reading(() => pages(`${pipeline}/steps?pagelen=100`, 200)))
          .filter((s) => ['FAILED', 'ERROR'].includes(s.state?.result?.name)).map((s) => ({ uuid: String(s.uuid), name: s.name ? String(s.name) : null }));
      } catch (e) {
        const failure = forgeError(e);
        if (!failure.refused) throw failure;
        return { ...none, missing: failure.status === 401 || failure.status === 403 ? 'denied' : 'unavailable' };
      }
      const read = await Promise.all(steps.slice(0, MAX_STEPS).map((s) =>
        logOrReason(() => downloadLog(`${BITBUCKET_API}${pipeline}/steps/${encodeURIComponent(s.uuid)}/log`, bitbucketAuthHeader(creds)), s.name)));
      const logs = read.flatMap((s) => s.logs);
      return { annotations: [], logs, missing: logs.length ? null : read.find((s) => s.missing)?.missing ?? 'unavailable' };
    },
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
