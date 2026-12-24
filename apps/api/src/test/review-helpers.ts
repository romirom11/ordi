/**
 * A forge and a reviewer for the tests of pull request reviews: GitHub and
 * Bitbucket answered from memory through a stubbed fetch, and a runtime
 * that gives the answer the test wrote. Neither is ever reached for real.
 */
import { createHash, generateKeyPairSync } from 'node:crypto';
import { setRuntimeAdapter, type RuntimeAdapter, type RuntimeOutcome, type RuntimeRunInput } from '../domains/agents/runtime';
import { localRunBackend, toClaimedRun } from '../domains/agents/run-service';
import { claimRuns } from '../domains/agents/runs';
import { SUPPORTED_RUN_SUBJECTS } from '../domains/agents/run-backend';
import type { GitRunner } from '../domains/agents/workspace';
import { executeRun } from '../workers/agent-runs';
import { app } from './helpers';

export const sha = (seed: string) => createHash('sha1').update(seed).digest('hex');

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
export const APP = {
  appId: '42', slug: 'ordi-kdnx', name: 'ordi KDNX', clientId: 'Iv1.abc', ownerLogin: 'kdnx', webhookSecret: 'reviews-webhook-secret',
  clientSecret: 'client-secret', privateKey, htmlUrl: 'https://github.com',
};

export interface FakeFile { path: string; patch: string | null; status?: string; additions?: number; deletions?: number }
export interface FakePr {
  number: number; head: string; title: string; body: string; draft: boolean; state: 'open' | 'closed'; merged: boolean; branch: string;
  files: FakeFile[]; additions: number; deletions: number; fork: boolean; updated: number;
}
export interface FakeReview { id: number; number: number; body: string; event?: string; commit_id?: string; comments: Array<{ path: string; line: number; side: string; body: string }> }

/** The patch most tests review: lines 10-12 after the change, with 11 added and one line removed. */
export const PATCH = '@@ -10,2 +10,3 @@ export function total(items) {\n   const rows = items;\n+  return rows[0].price;\n   // end\n@@ -30,2 +31,1 @@\n-  legacy();\n   done();';

const answer = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

export class FakeForge {
  prs = new Map<number, FakePr>();
  isPrivate: boolean | undefined = true;
  reviews: FakeReview[] = [];
  comments: Array<{ id: number; number: number; raw: string; inline?: { path: string; to?: number; from?: number }; deleted?: boolean }> = [];
  calls: Array<{ method: string; path: string; auth: string | null; body: any }> = [];
  /** What the next posts meet: a status (0: nothing), or `lost` – carried out, and the answer never came. */
  posts: Array<number | 'lost'> = [];
  /** What the next reads of a pull request meet. */
  reads: number[] = [];
  private clock = 0;
  private id = 100;

  pr(number: number, set: Partial<FakePr> = {}): FakePr {
    const files = set.files ?? [{ path: 'src/total.ts', patch: PATCH }];
    const pr: FakePr = {
      number, head: sha(`pr-${number}`), title: 'A change', body: '', draft: false, state: 'open', merged: false, branch: `change-${number}`, fork: false,
      additions: 1, deletions: 1, updated: ++this.clock, ...set, files,
    };
    this.prs.set(number, pr);
    return pr;
  }
  change(number: number, set: Partial<FakePr>): FakePr {
    return Object.assign(this.prs.get(number)!, { updated: ++this.clock }, set);
  }
  private time = (n: number) => new Date(Date.UTC(2026, 11, 24, 10, 0, n)).toISOString();

  github(pr: FakePr) {
    const base = { id: 1, full_name: 'kdnx/site', private: this.isPrivate };
    return {
      number: pr.number, title: pr.title, body: pr.body, state: pr.state, draft: pr.draft, merged: pr.merged, updated_at: this.time(pr.updated), user: { login: 'dev', id: 77 },
      head: { ref: pr.branch, sha: pr.head, repo: pr.fork ? { id: 9, full_name: 'stranger/site' } : base }, base: { ref: 'main', repo: base },
      additions: pr.additions, deletions: pr.deletions, changed_files: pr.files.length,
    };
  }
  bitbucket(pr: FakePr) {
    return {
      id: pr.number, title: pr.title, description: pr.body, state: pr.merged ? 'MERGED' : pr.state === 'open' ? 'OPEN' : 'DECLINED', draft: pr.draft, updated_on: this.time(pr.updated),
      author: { nickname: 'dev' }, source: { branch: { name: pr.branch }, commit: { hash: pr.head.slice(0, 12) }, repository: { full_name: pr.fork ? 'stranger/shop' : 'acme/shop' } },
      destination: { branch: { name: 'main' }, repository: { full_name: 'acme/shop' } },
    };
  }

  fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.hostname === 'ordi.internal') return app.request(url.pathname + url.search, init);
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    this.calls.push({ method, path: url.pathname, auth: new Headers(init.headers).get('authorization'), body });
    if (url.hostname === 'api.github.com') return this.onGithub(method, url, body);
    if (url.hostname === 'api.bitbucket.org') return this.onBitbucket(method, url, body);
    throw new Error(`The test reached for ${url.href}`);
  };

  private failing(queue: number[]): Response | null {
    const status = queue.shift();
    return status ? answer({ message: `status ${status}` }, status) : null;
  }

  private onGithub(method: string, url: URL, body: any): Response {
    if (url.pathname.endsWith('/access_tokens')) {
      return answer({ token: body?.permissions ? 'ghs_read_only_token' : 'ghs_push_capable_token', expires_at: new Date(Date.now() + 3600_000).toISOString() }, 201);
    }
    const m = /^\/repos\/kdnx\/site\/pulls\/(\d+)(\/files|\/reviews)?$/.exec(url.pathname);
    const pr = m && this.prs.get(Number(m[1]));
    if (!pr) return answer({ message: 'Not Found' }, 404);
    const page = Number(url.searchParams.get('page') ?? 1);
    if (m[2] === '/files') {
      return answer(pr.files.slice((page - 1) * 100, page * 100).map((f) => ({
        filename: f.path, status: f.status ?? 'modified', additions: f.additions ?? 1, deletions: f.deletions ?? 0, patch: f.patch ?? undefined,
        contents_url: `https://api.github.com/repos/kdnx/site/contents/${f.path}?ref=${pr.head}`,
      })));
    }
    if (m[2] === '/reviews') {
      if (method === 'GET') return answer(this.reviews.filter((r) => r.number === pr.number).slice((page - 1) * 100, page * 100).map((r) => ({ ...r, html_url: this.page(r) })));
      const fate = this.posts.shift();
      if (typeof fate === 'number' && fate) return answer({ message: fate === 422 ? 'Unprocessable Entity: line must be part of the diff' : `status ${fate}` }, fate);
      const review: FakeReview = { id: ++this.id, number: pr.number, body: body.body, event: body.event, commit_id: body.commit_id, comments: body.comments ?? [] };
      this.reviews.push(review);
      if (fate === 'lost') throw new TypeError('fetch failed');
      return answer({ id: review.id, html_url: this.page(review) });
    }
    return this.failing(this.reads) ?? answer(this.github(pr));
  }
  page = (r: { id: number; number: number }) => `https://github.com/kdnx/site/pull/${r.number}#pullrequestreview-${r.id}`;

  private onBitbucket(method: string, url: URL, body: any): Response {
    if (url.pathname === '/2.0/repositories/acme/shop') return answer({ full_name: 'acme/shop', is_private: this.isPrivate });
    const m = /^\/2\.0\/repositories\/acme\/shop\/pullrequests\/(\d+)(\/diffstat|\/diff|\/comments)?$/.exec(url.pathname);
    const pr = m && this.prs.get(Number(m[1]));
    if (!pr) return answer({ error: { message: 'not found' } }, 404);
    if (m[2] === '/diffstat') return answer({ values: pr.files.map((f) => ({ status: f.status ?? 'modified', lines_added: pr.additions, lines_removed: pr.deletions, old: { path: f.path }, new: { path: f.path } })) });
    if (m[2] === '/diff') return new Response(pr.files.map((f) => `diff --git a/${f.path} b/${f.path}\nindex 1..2 100644\n--- a/${f.path}\n+++ b/${f.path}\n${f.patch}`).join('\n'));
    if (m[2] === '/comments') {
      if (method === 'GET') return answer({ values: this.comments.filter((c) => c.number === pr.number).map((c) => ({ id: c.id, content: { raw: c.raw }, deleted: c.deleted ?? false, links: { html: { href: `https://bitbucket.org/c/${c.id}` } } })) });
      const fate = this.posts.shift();
      if (typeof fate === 'number' && fate) return answer({ error: { message: `status ${fate}` } }, fate);
      const comment = { id: ++this.id, number: pr.number, raw: body.content.raw, inline: body.inline };
      this.comments.push(comment);
      if (fate === 'lost') throw new TypeError('fetch failed');
      return answer({ id: comment.id, links: { html: { href: `https://bitbucket.org/c/${comment.id}` } } }, 201);
    }
    return this.failing(this.reads) ?? answer(this.bitbucket(pr));
  }
}

/** Git as far as a review's checkout asks it: every commit is there. */
export const fakeGit: GitRunner = async (args) => {
  const rev = args.includes('rev-parse') ? args.at(-1)!.replace(/\^\{commit\}$/, '') : '';
  return { stdout: rev, stderr: '' };
};

export interface Answer { summary?: string; findings?: unknown[]; resolved?: string[]; comparison?: unknown }
export const finding = (over: Record<string, unknown> = {}) => ({
  path: 'src/total.ts', line: 11, side: 'RIGHT', severity: 'major', title: 'Crashes on an empty list', body: 'rows[0] is undefined when there are no items.', sameAs: null, ...over,
});
export const comparison = (over: Record<string, unknown> = {}) => ({ summary: 'Mostly as asked.', missing: [], notAskedFor: [], unclear: [], ...over });

/** The reviewer: gives the queued answers in order, the plain one after them, and keeps what it was given. */
export class FakeReviewer {
  inputs: RuntimeRunInput[] = [];
  answers: Array<Answer | Partial<RuntimeOutcome> | ((input: RuntimeRunInput) => Promise<Answer | Partial<RuntimeOutcome>>)> = [];
  costUsd = 0.25;
  private restore: (() => void) | null = null;

  install(): void {
    const adapter: RuntimeAdapter = {
      runtime: 'claude_code',
      available: async () => ({ ok: true, version: 'test', error: null }),
      verify: async () => ({ ok: true, error: null, model: null }),
      suggestBranchSlug: async () => null,
      run: async (input) => {
        this.inputs.push(input);
        const next = this.answers.shift() ?? {};
        const given = typeof next === 'function' ? await next(input) : next;
        const base: RuntimeOutcome = {
          status: 'succeeded', sessionId: 's', report: null, message: '', error: null, retryAt: null,
          usage: { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, costUsd: this.costUsd, turns: 1, durationMs: 1 },
        };
        if ('status' in given || 'structured' in given) return { ...base, ...(given as Partial<RuntimeOutcome>) };
        const a = given as Answer;
        const onlyComparison = !JSON.stringify(input.reportSchema).includes('"findings"');
        return { ...base, structured: onlyComparison ? { comparison: a.comparison ?? comparison() } : { summary: a.summary ?? 'Adds a total.', findings: a.findings ?? [], resolved: a.resolved ?? [], comparison: a.comparison ?? null } };
      },
    };
    this.restore = setRuntimeAdapter(adapter);
  }
  reset(): void { this.inputs = []; this.answers = []; this.costUsd = 0.25; }
  uninstall(): void { this.restore?.(); }
}

/** Runs everything that is due, one after another. Returns how many runs that was. */
export async function workOff(): Promise<number> {
  for (let n = 0; ; n += 1) {
    const [claimed] = await claimRuns('review-worker', 1, SUPPORTED_RUN_SUBJECTS);
    if (!claimed) return n;
    await executeRun(localRunBackend, toClaimedRun(claimed));
  }
}
