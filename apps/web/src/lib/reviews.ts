/**
 * Pull requests and their reviews by an agent (plan 2026-12-24-001, U2), as
 * GET /tasks/:id/pull-requests, /projects/:id/code-review and
 * /pull-request-reviews answer. Used by the task page and the project's
 * settings, so every key has one shape.
 */
import { useRef } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient, type QueryClient, type UseQueryResult } from '@tanstack/react-query';
import {
  AGENT_RUN_ACTIVE_STATUSES, type BuildReport, type ReviewBlocker, type ReviewComparison, type ReviewFinding, type ReviewFollowUpStatus,
} from '@ordi/shared';
import { api, ApiError, qs } from './api';
import { basisOf, planSave, type Basis, type SettingsField, type SettingsValues } from './reviewSettings';

/** What became of a review with the pull request's author, an agent of ordi. */
export interface FollowUp {
  status: ReviewFollowUpStatus;
  /** For not_sent. */
  reason: string | null;
  /** The author's latest run for the review. */
  run: { id: string; status: string; taskId: string; agent: { id: string; name: string } | null; createdAt: string } | null;
  /** Null when a person sent it, which takes no round, and when the round was given back: `sentBy` tells which. */
  round: number | null;
  maxRounds: number;
  /** Null when ordi sends it on its own. */
  sentBy: { id: string; name: string } | null;
}

export interface Review {
  id: string;
  pullRequestId: string;
  projectId: string;
  headSha: string;
  trigger: 'auto' | 'manual';
  requestedBy: { id: string; name: string } | null;
  agent: { id: string; name: string } | null;
  status: string;
  /** Why it was skipped, failed or not posted. */
  reason: string | null;
  counts: { major: number; minor: number; open: number } | null;
  comparison: { status: string; reason: string | null; ref: string; missing: number; notAskedFor: number; unclear: number } | null;
  postedUrl: string | null;
  runId: string | null;
  taskRunId: string | null;
  /** Null when no agent wrote the pull request, or nothing is to be fixed. */
  followUp: FollowUp | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface PullRequest {
  id: string;
  number: number;
  title: string;
  url: string;
  state: string;
  draft: boolean;
  isFork: boolean;
  headRef: string;
  headSha: string;
  baseRef: string | null;
  authorLogin: string | null;
  /** The agent of this project whose run opened it. */
  authorAgent: { id: string; name: string; taskId: string; roundsUsed: number; maxRounds: number } | null;
  repository: { id: string; fullName: string; provider: string };
  tasks: Array<{ id: string; ref: string; title: string }>;
  updatedAt: string;
  lastReview: Review | null;
  /** The latest failed build ordi took up; its `headSha` says whether it is of the present commit. */
  lastBuild: Build | null;
}

/** What ordi did about the failed checks of one commit (U4). */
export interface Build {
  id: string;
  pullRequestId: string;
  projectId: string;
  headSha: string;
  status: string;
  /** Why it was skipped or broke off. */
  reason: string | null;
  /** While it waits for other checks to fail with it; null also while it waits for the author. */
  dueAt: string | null;
  checks: Array<{ name: string; url: string | null }>;
  /** The project's agent that reads the logs; null when the author has it. */
  agent: { id: string; name: string } | null;
  runId: string | null;
  report: { cause: string; origin: string; confidence: string } | null;
  followUp: FollowUp | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface BuildDetail extends Omit<Build, 'report'> {
  report: BuildReport | null;
  costUsd: number;
  pullRequest: PullRequest;
}

/** A row of the project's list of failed builds. */
export interface ListedBuild extends Build {
  costUsd: number;
  pullRequest: ListedReview['pullRequest'];
}

export interface ReviewDetail extends Omit<Review, 'comparison'> {
  summary: string | null;
  findings: ReviewFinding[];
  comparison: ReviewComparison | null;
  costUsd: number;
  pullRequest: PullRequest;
}

/** A row of the project's list of reviews. */
export interface ListedReview extends Review {
  costUsd: number;
  pullRequest: { id: string; number: number; title: string; url: string; state: string };
}

export interface CodeReviewAgent { id: string; name: string; runtime: string; enabled: boolean; assignable: boolean }

export interface CodeReviewSettings {
  projectId: string;
  agent: { id: string; name: string } | null;
  reviewEnabled: boolean;
  /** Reacting to failed checks (U4). */
  ciEnabled: boolean;
  maxChangedLines: number;
  monthlyBudgetUsd: number;
  maxRunUsd: number;
  instructions: string;
  version: number;
  month: { spentUsd: number; reservedUsd: number };
  blockers: ReviewBlocker[];
  agents: CodeReviewAgent[];
  canEdit: boolean;
}

/** Whether a review is still going: queued, or reading the code. */
export const reviewIsActive = (r: { status: string } | null | undefined): boolean => r?.status === 'queued' || r?.status === 'running';

/** Whether what the page says of a review is about to change: it goes on, or its author is at work. */
const reviewMoves = (r: Pick<Review, 'status' | 'followUp'> | null | undefined): boolean => reviewIsActive(r)
  || r?.followUp?.status === 'waiting' || runs(r?.followUp);

const runs = (f: FollowUp | null | undefined) => (AGENT_RUN_ACTIVE_STATUSES as readonly string[]).includes(f?.run?.status ?? '');
/** The same of a failed build. */
const buildMoves = (b: Pick<Build, 'status' | 'followUp'> | null | undefined): boolean => b?.status === 'waiting' || b?.status === 'queued' || b?.status === 'running' || runs(b?.followUp);

/** The live stream refreshes these; while a review goes they also poll, for a stream that dropped. */
const POLL_MS = 5_000;
/** An edited title or description moves a pull request between tasks, and no event tells of it. */
const WATCH_MS = 60_000;

/** `watch`: the list may change on its own, so it is read again on the window's focus and once a minute while the page is visible. */
export function useTaskPullRequests(taskId: string, watch = false): UseQueryResult<PullRequest[]> {
  return useQuery({
    queryKey: ['task-pull-requests', taskId],
    queryFn: () => api.get<{ data: PullRequest[] }>(`/tasks/${taskId}/pull-requests`).then((r) => r.data),
    refetchInterval: (q) => ((q.state.data ?? []).some((pr) => reviewMoves(pr.lastReview) || buildMoves(pr.lastBuild)) ? POLL_MS : watch ? WATCH_MS : false),
    refetchOnWindowFocus: watch,
  });
}

export interface ReviewPage { data: ListedReview[]; nextCursor: string | null }

/** The project's reviews, newest first; `pullRequestId` narrows them to one pull request. */
export function useProjectReviews(projectId: string, opts: { limit: number; pullRequestId?: string; enabled?: boolean }): UseQueryResult<ReviewPage> {
  const q = qs({ limit: opts.limit, pullRequestId: opts.pullRequestId });
  return useQuery({
    queryKey: ['project-reviews', projectId, q],
    queryFn: () => api.get<ReviewPage>(`/projects/${projectId}/pull-request-reviews${q}`),
    enabled: opts.enabled ?? true,
    placeholderData: keepPreviousData,
    refetchInterval: (query) => ((query.state.data?.data ?? []).some(reviewMoves) ? POLL_MS : false),
  });
}

export function useReview(id: string): UseQueryResult<ReviewDetail> {
  return useQuery({
    queryKey: ['pull-request-review', id],
    queryFn: () => api.get<ReviewDetail>(`/pull-request-reviews/${id}`),
    refetchInterval: (q) => (reviewMoves(q.state.data) ? POLL_MS : false),
  });
}

export interface BuildPage { data: ListedBuild[]; nextCursor: string | null }

/** The project's failed builds, newest first. */
export function useProjectBuilds(projectId: string, opts: { limit: number }): UseQueryResult<BuildPage> {
  const q = qs({ limit: opts.limit });
  return useQuery({
    queryKey: ['project-builds', projectId, q],
    queryFn: () => api.get<BuildPage>(`/projects/${projectId}/pull-request-builds${q}`),
    placeholderData: keepPreviousData,
    refetchInterval: (query) => ((query.state.data?.data ?? []).some(buildMoves) ? POLL_MS : false),
  });
}

export function useBuild(id: string): UseQueryResult<BuildDetail> {
  return useQuery({
    queryKey: ['pull-request-build', id],
    queryFn: () => api.get<BuildDetail>(`/pull-request-builds/${id}`),
    refetchInterval: (q) => (buildMoves(q.state.data) ? POLL_MS : false),
  });
}

const settingsKey = (projectId: string) => ['code-review', projectId];

export function useCodeReviewSettings(projectId: string, enabled = true): UseQueryResult<CodeReviewSettings> {
  return useQuery({
    queryKey: ['code-review', projectId],
    queryFn: () => api.get<CodeReviewSettings>(`/projects/${projectId}/code-review`),
    enabled,
  });
}

/** `changed`: somebody else changed what the edit rests on, so nothing was saved. */
export type SaveOutcome = 'saved' | 'changed' | 'failed';

class ChangedElsewhere extends Error {}

/**
 * Changes to the settings. Saves run one after another, each over the
 * settings as they are by then, so leaving a field by a click on the switch
 * is not a conflict with oneself, nor is somebody else's change to another
 * field. `begin` marks where an edit starts and goes with its save: a field
 * changed elsewhere since then is never overwritten (reviewSettings.ts).
 */
export function useCodeReviewEdits(projectId: string, onFailed: (e: Error) => void) {
  const qc = useQueryClient();
  const key = settingsKey(projectId);
  /** What this page saved, in order. */
  const own = useRef<SettingsValues[]>([]);
  const cached = () => qc.getQueryData<CodeReviewSettings>(key);
  const keep = (s: CodeReviewSettings) => {
    // A read still on its way holds the settings as they were.
    void qc.cancelQueries({ queryKey: key });
    qc.setQueryData(key, s);
  };
  const path = `/projects/${projectId}/code-review`;
  const mutation = useMutation({
    scope: { id: `code-review:${projectId}` },
    mutationFn: async ({ changes, basis }: { changes: SettingsValues; basis: Basis }) => {
      let now = cached() ?? await api.get<CodeReviewSettings>(path);
      for (let attempt = 1; ; attempt += 1) {
        const plan = planSave(changes, basis, own.current, now);
        if ('changedElsewhere' in plan) throw new ChangedElsewhere();
        try {
          return await api.put<CodeReviewSettings>(path, { ...changes, version: plan.version });
        } catch (e) {
          // Changed elsewhere since the last read: look at what, and save over it when it was another field.
          if (!(e instanceof ApiError && e.status === 409) || attempt === 3) throw e;
          now = await api.get<CodeReviewSettings>(path);
          keep(now);
        }
      }
    },
    onSuccess: (saved, { changes }) => {
      own.current.push(changes);
      keep(saved);
      void qc.invalidateQueries({ queryKey: ['project-audit', projectId] });
    },
    // Here and not with mutate(): of several saves in a row, that would tell of the last one only.
    onError: (e) => {
      if (e instanceof ChangedElsewhere) return undefined;
      onFailed(e);
      return qc.invalidateQueries({ queryKey: key });
    },
  });
  return {
    saving: mutation.isPending,
    own: own.current as readonly SettingsValues[],
    /** Null until the settings are read. */
    begin: (fields: readonly SettingsField[]): Basis | null => {
      const s = cached();
      return s ? basisOf(s, fields, own.current.length) : null;
    },
    save: (changes: SettingsValues, basis: Basis): Promise<SaveOutcome> => mutation.mutateAsync({ changes, basis })
      .then(() => 'saved' as const, (e: unknown) => (e instanceof ChangedElsewhere ? 'changed' as const : 'failed' as const)),
  };
}

/** Everything that shows a review or a failed build: after one was asked for, and on news of the live stream. */
export function invalidateReviews(qc: QueryClient): void {
  for (const key of ['task-pull-requests', 'project-reviews', 'pull-request-review', 'project-builds', 'pull-request-build', 'code-review']) void qc.invalidateQueries({ queryKey: [key] });
}

/** Asks for a review: of a pull request ordi knows, or of one named by its address. */
export function useRequestReview(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (what: { pullRequestId: string } | { url: string }) => ('url' in what
      ? api.post<ReviewDetail>(`/projects/${projectId}/pull-requests/review`, { url: what.url })
      : api.post<ReviewDetail>(`/pull-requests/${what.pullRequestId}/review`, { projectId })),
    onSettled: () => invalidateReviews(qc),
  });
}

/** Sends a review back to the agent that wrote the pull request. */
export function useSendToAuthor(reviewId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<ReviewDetail>(`/pull-request-reviews/${reviewId}/send-to-author`, {}),
    onSuccess: (r) => { qc.setQueryData(['pull-request-review', reviewId], r); },
    onSettled: () => {
      invalidateReviews(qc);
      void qc.invalidateQueries({ queryKey: ['agent-runs'] });
    },
  });
}
