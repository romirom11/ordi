/**
 * The RunBackend for a worker process without the database: every call is
 * a request to `/api/v1/agent-worker/*`, authenticated with the shared
 * worker secret. What comes back is what `run-service.ts` would have
 * returned in-process.
 */
import type { RepoBinding } from './workspace';
import type { RunEventType } from './run-events';
import type { ClaimedRun, ParkInput, RunBackend, RunBundle, RunReport, RunStart, RunSubject, StartInput, WorkerInfo } from './run-backend';

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface HttpRunBackendOptions {
  /** The API's origin, e.g. http://ordi-api:3000 – without /api. */
  apiUrl: string;
  secret: string;
  /** Test seam: the app's own request handler instead of a socket. */
  fetch?: FetchLike;
}

export class AgentWorkerApiError extends Error {
  constructor(readonly path: string, readonly status: number, body: string) {
    super(`agent worker API ${path} failed with ${status}: ${body.slice(0, 300)}`);
    this.name = 'AgentWorkerApiError';
  }
}

/** Calls that end a run are retried: the alternative is a run left `running` until the stale sweep. */
const RETRIES = 3;
/** How long a worker newer than the API goes on without asking for reviews. */
const OLD_API_RECHECK_MS = 5 * 60_000;

export function createHttpRunBackend(options: HttpRunBackendOptions): RunBackend {
  const origin = options.apiUrl.replace(/\/+$/, '').replace(/\/api$/i, '');
  const doFetch: FetchLike = options.fetch ?? ((url, init) => fetch(url, init));

  async function call<T>(path: string, body?: unknown, method: 'POST' | 'GET' = 'POST', signal?: AbortSignal): Promise<T> {
    const response = await doFetch(`${origin}/api/v1/agent-worker${path}`, {
      method, signal,
      headers: { authorization: `Bearer ${options.secret}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    if (!response.ok) throw new AgentWorkerApiError(path, response.status, text);
    return (text ? JSON.parse(text) : undefined) as T;
  }

  async function withRetries<T>(fn: () => Promise<T>): Promise<T> {
    let last: unknown;
    for (let attempt = 0; attempt < RETRIES; attempt++) {
      try {
        return await fn();
      } catch (e) {
        last = e;
        // A refusal will not change on retry; only a failure to reach the API might.
        if (e instanceof AgentWorkerApiError && e.status < 500) throw e;
        await new Promise((resolve) => setTimeout(resolve, 2_000 * (attempt + 1)));
      }
    }
    throw last;
  }

  /** Until then the API is taken to be older than reviews: it refuses a claim that names them. */
  let withoutReviewsUntil = 0;

  return {
    apiBase: () => `${origin}/api/v1`,
    heartbeat: (info: WorkerInfo) => call<void>('/heartbeat', info),
    claim: async (workerId, limit, opts) => {
      const wait = opts?.waitSeconds ? `?wait=${Math.max(0, Math.floor(opts.waitSeconds))}` : '';
      const ask = async (subjects: readonly RunSubject[] | undefined) =>
        (await call<{ data: ClaimedRun[] }>(`/claim${wait}`, { workerId, limit, ...(subjects ? { subjects } : {}) }, 'POST', opts?.signal)).data;
      const subjects = opts?.subjects;
      const older = subjects?.filter((s) => s !== 'pull_request');
      if (!subjects || older!.length === subjects.length) return ask(subjects);
      if (Date.now() < withoutReviewsUntil) return ask(older);
      try {
        return await ask(subjects);
      } catch (e) {
        // An API from before reviews refuses the whole claim over a subject it
        // does not know: go on with the rest, and try again in a while.
        if (!(e instanceof AgentWorkerApiError) || (e.status !== 400 && e.status !== 422)) throw e;
        withoutReviewsUntil = Date.now() + OLD_API_RECHECK_MS;
        return ask(older);
      }
    },
    prepare: (runId) => call<RunBundle>(`/runs/${runId}/prepare`, {}),
    start: async (runId, input: StartInput) => (await call<{ started: RunStart | null }>(`/runs/${runId}/start`, input)).started,
    progress: (runId, input) => call<void>(`/runs/${runId}/progress`, input),
    touch: (runId) => call<void>(`/runs/${runId}/touch`, {}),
    event: (runId, type: RunEventType, payload) => call<void>(`/runs/${runId}/events`, { type, payload }),
    prunableAgentDirs: async (dirs, olderThan) => (await call<{ prunable: boolean[] }>('/dirs/prunable', { dirs, olderThan })).prunable,
    cancelRequested: async (runId) => (await call<{ cancel: boolean }>(`/runs/${runId}/control`, undefined, 'GET')).cancel,
    repository: async (runId) => (await call<{ repo: RepoBinding | null }>(`/runs/${runId}/repository`, undefined, 'GET')).repo,
    park: (runId, input: ParkInput) => withRetries(() => call<void>(`/runs/${runId}/park`, input)),
    finish: (runId, report: RunReport) => withRetries(() => call<void>(`/runs/${runId}/finish`, report)),
    fail: (runId, error) => withRetries(() => call<void>(`/runs/${runId}/fail`, { error })),
    // Retried: a lost save leaves the stored credential with a spent refresh token.
    saveCredential: (runId, credentialId, secret) => withRetries(() => call<void>(`/runs/${runId}/credentials/${encodeURIComponent(credentialId)}`, { secret })),
  };
}
