/**
 * What a run worker needs from the platform, as one interface.
 *
 * The worker is the process that executes model-authored code: it clones
 * the repository, drives the runtime and pushes the branch. Everything it
 * knows about a run arrives through this interface and nothing else, so the
 * process can live without DATABASE_URL, ENCRYPTION_KEY, AUTH_SECRET or any
 * other secret of the API's: a container that runs untrusted code holds
 * only what the one run in it needs - the model credential, the repository
 * token and the run's own API token - and each of those is scoped or
 * revoked when the run ends.
 *
 * Two implementations. `localRunBackend` (run-service.ts) calls the
 * services directly and is what the worker inside the API process uses.
 * `createHttpRunBackend` talks to `/api/v1/agent-worker/*` with a shared
 * secret and is what the standalone worker process uses. The worker loop
 * (workers/agent-runs.ts) is the same code over either.
 */
import type { RepoBinding } from './workspace';
import type { RuntimeOutcome, RuntimeUsage } from './runtime';
import type { RunEventType } from './run-events';

export interface WorkerInfo {
  workerId: string;
  concurrency: number;
  running: number;
  runtimeAvailable: boolean;
  version: string;
}

/**
 * What a run belongs to (plan 2026-11-28-001, KTD1): a task, worked in the
 * task's repository; a conversation with the assistant or an automation,
 * which have no repository and reach ordi through MCP only; or a pull
 * request it reviews (plan 2026-12-24-001), which reads a checkout and
 * reaches nothing.
 */
export type RunSubject = 'task' | 'conversation' | 'automation' | 'pull_request';

/** The run row, reduced to what the worker acts on. */
export interface ClaimedRun {
  id: string;
  /** Absent from an API before ORD-45: every run was a task's then. */
  subject?: RunSubject;
  /** Set for task runs; null for the other subjects. */
  taskId: string | null;
  projectId: string | null;
  conversationId?: string | null;
  automationId?: string | null;
  /** The event an automation's run was started by: such a run has a directory of its own (runSubjectOf). */
  eventId?: string | null;
  /** The pull request a review reads, and the review (pull_request_reviews). */
  pullRequestId?: string | null;
  reviewId?: string | null;
  agentUserId: string;
  trigger: string;
  sessionId: string | null;
  branch: string | null;
  prUrl: string | null;
  commentId: string | null;
}

/** Everything the worker needs to prepare the checkout and drive the runtime. */
export interface RunBundle {
  run: ClaimedRun;
  /** Absent from an API before ORD-45, which only ran tasks. */
  subject?: RunSubject;
  runtime: 'claude_code' | 'codex';
  profile: {
    model: string | null;
    maxTurns: number;
    maxRunMinutes: number;
    maxBudgetUsd: number | null;
    completionCategory: string;
    instructions: string;
  };
  agent: { id: string; name: string; email: string };
  /** The task and its project: null for a conversation or an automation. */
  task: { id: string; number: number; title: string; description: string } | null;
  project: { id: string; key: string; name: string } | null;
  /** Slugs only: the connectors' secrets stay on the API, behind the gateway. */
  connectors: string[];
  /** The credential chain in order, decrypted for this run. Empty means the run cannot start. */
  credentials: { id: string; kind: 'api_key' | 'subscription'; secret: string; provider: string; baseUrl: string | null }[];
  /**
   * Project secrets the agent may use (switched on for agents, the agent on
   * the project), as environment variables of the runtime. Decrypted by the
   * API for this run only; registered for scrubbing like the credential.
   */
  /** `mark` tells the value from others without holding it: which secrets a checkout's runs had (workspace.ts). */
  secrets?: { variable: string; value: string; mark?: string }[];
  repo: RepoBinding | null;
  /**
   * A review's checkout: this commit of `repo` and nothing newer. `refs` are
   * tried in order when the forge does not hand a commit out by its hash.
   */
  checkout?: { sha: string; refs: string[] } | null;
  /**
   * For a run sent to fix the agent's own pull request: `repo` is the pull
   * request's, and the run works on this branch as the forge has it, telling
   * the commit it found at `start`, where the API decides on it.
   */
  forgeBranch?: string | null;
  /** The task in ordi, for the pull request description; empty without a task. */
  taskUrl: string;
  /**
   * Another agent has runs on the task too (ORD-75): a new branch then
   * carries this agent's handle, so the two never push to one branch. Absent
   * from an API before it, and for the other subjects.
   */
  otherAgentsOnTask?: boolean;
}

/** The subject a claimed run belongs to, and its id: what the worker keys its directories by. */
export function runSubjectOf(run: ClaimedRun): { kind: RunSubject; id: string } {
  const kind = run.subject ?? 'task';
  // An event's run is its event's alone and goes beside the automation's
  // other event runs (ORD-49): its scratch directory, harness home and hold
  // are its own, by its id. A scheduled run keeps the automation's.
  if (kind === 'automation' && run.eventId) return { kind, id: run.id };
  // A review's checkout is one run's, removed with it: nothing continues in it.
  if (kind === 'pull_request') return { kind, id: run.id };
  const id = kind === 'conversation' ? run.conversationId : kind === 'automation' ? run.automationId : run.taskId;
  if (!id) throw new Error(`The ${kind} run ${run.id} names no ${kind}`);
  return { kind, id };
}

export interface ClaimOptions {
  /**
   * Long poll (plan 2026-11-28-001, R16): with nothing due, wait up to this
   * many seconds for a run to be queued instead of answering empty at once.
   */
  waitSeconds?: number;
  /** Ends the wait; a claim whose caller has gone claims nothing. */
  signal?: AbortSignal;
  /** The subjects this worker can run. Absent means tasks only: what a worker from before ORD-45 runs. */
  subjects?: readonly RunSubject[];
}

/** Everything this worker build can run. */
export const SUPPORTED_RUN_SUBJECTS: readonly RunSubject[] = ['task', 'conversation', 'automation', 'pull_request'];

export interface StartInput {
  branch: string | null;
  reused: boolean;
  repoFullName: string | null;
  pullRequestTemplate: string | null;
  /** With `forgeBranch`: the commit the forge has there. A worker from before it cannot run a follow-up. */
  headSha?: string | null;
}

/** The run is running: its identity, and what to tell the model. */
export interface RunStart {
  token: string;
  prompt: string;
  /** The brief again, for a session the runtime could not resume. */
  promptIfSessionLost: string;
  systemAppend: string;
  /** The block ids of the two briefs (ORD-61): the worker keeps them out of what it publishes. Absent from an API before it. */
  blockIds?: string[];
  /** A review's: the shape of its answer, which depends on what it was shown. */
  reportSchema?: Record<string, unknown>;
  /**
   * An assistant turn whose conversation has no title yet: the person's
   * message, which the worker asks the cheap model to name (R21).
   */
  titleSource?: string | null;
  /** The run gets no MCP server either: a text asked for in an editor (plan 2026-12-24-004, U2). */
  noTools?: boolean;
  /** An assistant turn's: the shape of its answer, when it is not prose. A worker that does not know it gets prose. */
  answerSchema?: Record<string, unknown>;
}

export interface PublishOutcome {
  pushed: boolean;
  prUrl: string | null;
  commits: number | null;
  /** Why the push failed, already redacted and explained; null when it did not. */
  error: string | null;
}

/** What the worker reports at the end; the platform decides what it means for the task. */
export interface RunReport {
  outcome: RuntimeOutcome;
  usedCredentialId: string | null;
  aborted: 'timeout' | 'cancelled' | null;
  /** What publishing the branch did; null when nothing was attempted. */
  publish: PublishOutcome | null;
  branch: string | null;
  /** The conversation's title the cheap model suggested, when the start asked for one. */
  title?: string | null;
}

export interface ParkInput {
  retryAt: string;
  reason: string;
  sessionId: string | null;
  branch: string | null;
  /** A review's: what the attempts so far cost. An API from before it drops the field. */
  usage?: RuntimeUsage;
}

export interface RunBackend {
  /** Where the runtime reaches ordi's MCP server and the connector gateway. */
  apiBase(): string;
  heartbeat(info: WorkerInfo): Promise<void>;
  /** Due runs for this worker, at most `limit`; stale runs of lost workers are recovered first. */
  claim(workerId: string, limit: number, opts?: ClaimOptions): Promise<ClaimedRun[]>;
  prepare(runId: string): Promise<RunBundle>;
  /** Mints the run token and builds the brief. Null when the run was cancelled meanwhile, or may not start on the commit it found. */
  start(runId: string, input: StartInput): Promise<RunStart | null>;
  /** `headSha`: the commit about to be pushed. An API from before it ignores the field. */
  progress(runId: string, input: { sessionId?: string | null; branch?: string | null; headSha?: string | null }): Promise<void>;
  touch(runId: string): Promise<void>;
  event(runId: string, type: RunEventType, payload: Record<string, unknown>): Promise<void>;
  /**
   * For the pruner (ORD-75), in order: true when an agent's directory on a
   * task may go, its last run there older than `olderThan` (ISO) and none
   * active. An API from before it refuses the call, and nothing is pruned.
   */
  prunableAgentDirs(dirs: { taskId: string; agentUserId: string }[], olderThan: string): Promise<boolean[]>;
  cancelRequested(runId: string): Promise<boolean>;
  /** A fresh repository binding for the push: installation tokens live an hour. */
  repository(runId: string): Promise<RepoBinding | null>;
  park(runId: string, input: ParkInput): Promise<void>;
  finish(runId: string, report: RunReport): Promise<void>;
  /** The run crashed before it could report. */
  fail(runId: string, error: string): Promise<void>;
  /**
   * Stores a credential the runtime rotated during this run – a Codex
   * subscription's refreshed tokens (ORD-70) – in place of the old secret.
   */
  saveCredential(runId: string, credentialId: string, secret: string): Promise<void>;
}
