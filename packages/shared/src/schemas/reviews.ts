/** Agents that review pull requests (plan 2026-12-24-001, U2). */
import { z } from 'zod';
import { idSchema } from './common';
import type { ReviewSeverity } from '../review-prompt';
import type { DiffSide } from '../review-diff';

export const REVIEW_STATUSES = ['queued', 'running', 'done', 'skipped', 'failed'] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

/** Why no review ran (status `skipped`). Most of them also say why the project cannot review at all (`blockers`). */
export const REVIEW_SKIP_REASONS = [
  'no_repository', 'no_agent', 'agent_disabled', 'agent_not_on_project', 'wrong_runtime', 'no_credential',
  'too_large', 'budget', 'closed', 'draft', 'forge_refused', 'fork_unsupported',
] as const;
/** Why a review broke off (status `failed`). */
export const REVIEW_FAIL_REASONS = ['cancelled', 'timeout', 'max_turns', 'run_budget', 'bad_output', 'forge_refused', 'forge_error', 'run_failed'] as const;
/** Why a finished review (status `done`) is not on the forge. */
export const REVIEW_NOT_POSTED_REASONS = ['nothing_new', 'closed', 'became_public', 'no_repository', 'forge_refused', 'forge_error'] as const;
/** Every value `reason` can take, whatever the status. */
export const REVIEW_REASONS = [...new Set([...REVIEW_SKIP_REASONS, ...REVIEW_FAIL_REASONS, ...REVIEW_NOT_POSTED_REASONS])];
export type ReviewReason = (typeof REVIEW_SKIP_REASONS)[number] | (typeof REVIEW_FAIL_REASONS)[number] | (typeof REVIEW_NOT_POSTED_REASONS)[number];

/** Why a project cannot review now. Shown in its settings beside what blocks the agent. */
export type ReviewBlocker = Extract<ReviewReason, 'no_repository' | 'no_agent' | 'agent_disabled' | 'agent_not_on_project' | 'wrong_runtime' | 'no_credential' | 'budget'>;

/**
 * What became of a review of an agent's own pull request (R28-R31): its
 * findings wait for the author to finish what it is doing, were sent to it,
 * wait for a person because both rounds are used, or were not sent.
 */
export const REVIEW_FOLLOW_UP_STATUSES = ['waiting', 'sent', 'needs_person', 'not_sent'] as const;
export type ReviewFollowUpStatus = (typeof REVIEW_FOLLOW_UP_STATUSES)[number];

/**
 * Why a review is not sent to its author on its own (`reason` of not_sent),
 * and the code a request to send it is refused with. Checked when it is sent
 * and again when the author's run starts, which then ends as cancelled with
 * the reason here. A person asking by hand is not refused for the last group.
 */
export const REVIEW_NOT_SENT_REASONS = [
  'closed', 'task_gone', 'task_closed', 'other_project', 'no_repository', 'agent_disabled', 'agent_not_on_project',
  'head_moved', 'head_not_by_author', 'task_reassigned', 'newer_review', 'not_started',
] as const;
export type ReviewNotSentReason = (typeof REVIEW_NOT_SENT_REASONS)[number];
/** Only the answer to a request: there is nothing to record on the review. */
export const REVIEW_SEND_REFUSALS = ['not_by_agent', 'not_finished', 'nothing_to_fix', 'already_sent', 'author_running', 'rounds_used'] as const;
export type ReviewSendRefusal = ReviewNotSentReason | (typeof REVIEW_SEND_REFUSALS)[number];

/** How often reviews and failed builds together go back to a pull request's author on their own (KD6). */
export const FOLLOW_UP_ROUNDS = 2;

// ── A failed build (U4) ──

/**
 * What ordi does about the failed checks of one commit, once: it waits a few
 * minutes for others that fail with it (or, with follow_up `waiting`, for the
 * author to finish), and then either the project's agent reads the logs
 * (queued, running, done) or the agent that wrote the pull request fixes it
 * (sent). `skipped`: nothing was to be done, or nobody could, by the reason.
 */
export const BUILD_STATUSES = ['waiting', 'queued', 'running', 'done', 'sent', 'skipped', 'failed'] as const;
export type BuildStatus = (typeof BUILD_STATUSES)[number];

/** Skipped because it no longer matters: nobody has to do anything about these. */
export const BUILD_NOT_NEEDED_REASONS = ['recovered', 'head_moved', 'closed', 'draft', 'switched_off'] as const;
/** Skipped although it matters. */
export const BUILD_SKIP_REASONS = [
  ...BUILD_NOT_NEEDED_REASONS,
  'no_repository', 'no_agent', 'agent_disabled', 'agent_not_on_project', 'wrong_runtime', 'no_credential', 'too_large', 'budget', 'forge_refused', 'fork_unsupported',
  // The checks themselves, or the logs when nothing else says what failed, are closed to the connection: Settings > Integrations says what to approve.
  'checks_not_readable', 'logs_not_readable',
  // The checks failed without a word: an outside one with nothing but its name.
  'nothing_to_read',
] as const;
/** Why reading it broke off (status `failed`). secrets_unavailable: a secrets provider did not answer, so a log could not be cleaned of the project's secrets. */
export const BUILD_FAIL_REASONS = ['cancelled', 'timeout', 'max_turns', 'run_budget', 'bad_output', 'forge_error', 'secrets_unavailable', 'run_failed'] as const;
/** Done, and yet: the agent could not leave its explanation on the task. The report is on the pull request alone. */
export const BUILD_DONE_REASONS = ['task_not_told'] as const;
export const BUILD_REASONS = [...BUILD_SKIP_REASONS, ...BUILD_FAIL_REASONS, ...BUILD_DONE_REASONS] as const;
export type BuildReason = (typeof BUILD_REASONS)[number];

/** A finding as stored and shown. */
export interface ReviewFinding {
  id: string;
  severity: ReviewSeverity;
  path: string | null;
  line: number | null;
  side: DiffSide | null;
  title: string;
  body: string;
  /** Whether it was placed as a comment on its line; false: it stands in the summary. */
  inline: boolean;
  /** Set by a later review of the same pull request that found it fixed. */
  resolvedAt: string | null;
  resolvedByReviewId: string | null;
}

/** The change against the task. */
export interface ReviewComparison {
  status: 'done' | 'skipped' | 'failed';
  /** Why there is none, for skipped and failed. */
  reason: ReviewReason | null;
  taskId: string;
  ref: string;
  summary: string;
  missing: string[];
  notAskedFor: string[];
  unclear: string[];
}

const usd = (max: number) => z.number().positive().max(max).transform((n) => Math.round(n * 100) / 100).pipe(z.number().positive());

/** PUT /projects/:id/code-review: the fields to change; what is left out stays. */
export const codeReviewSettingsSchema = z.object({
  agentUserId: idSchema.nullable().optional(),
  reviewEnabled: z.boolean().optional(),
  /** React to failed checks: the agent explains them, or the pull request's author fixes them. */
  ciEnabled: z.boolean().optional(),
  maxChangedLines: z.number().int().min(1).max(50_000).optional(),
  monthlyBudgetUsd: usd(100_000).optional(),
  maxRunUsd: usd(1_000).optional(),
  instructions: z.string().trim().max(4_000).optional(),
  /** The version read before the edit; 0 when the project had no settings yet. Refused when it has moved. */
  version: z.number().int().min(0).optional(),
});
export type CodeReviewSettingsInput = z.infer<typeof codeReviewSettingsSchema>;

/** GET /projects/:id/pull-requests, GET /projects/:id/pull-request-reviews, GET /projects/:id/pull-request-builds. */
export const pullRequestListQuerySchema = z.object({
  state: z.enum(['open', 'merged', 'closed', 'all']).default('open'),
  cursor: z.string().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});
export const reviewListQuerySchema = pullRequestListQuerySchema.omit({ state: true }).extend({
  /** Only those of this pull request. */
  pullRequestId: idSchema.optional(),
});

/** POST /pull-requests/:id/review: which project reviews, when the repository belongs to several. */
export const requestReviewSchema = z.object({ projectId: idSchema.optional() });

/** POST /projects/:id/pull-requests/review: a pull request by its page or its number, known to ordi or not. */
export const requestReviewByRefSchema = z.object({
  url: z.string().trim().url().max(500).optional(),
  number: z.number().int().positive().max(2_147_483_647).optional(),
  /** Needed with `number` when the project has several repositories. */
  repositoryId: idSchema.optional(),
}).refine((v) => (v.url === undefined) !== (v.number === undefined), 'Give the pull request\'s url or its number, not both');
export type RequestReviewByRefInput = z.infer<typeof requestReviewByRefSchema>;
