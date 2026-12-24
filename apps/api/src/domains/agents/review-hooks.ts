/**
 * Where the run machinery hands a review's run to the reviews domain (plan
 * 2026-12-24-001, U2): what it reads, what it is told, what its answer means
 * and what a retry is; and what a task run sent to fix a review's findings
 * is told (U3). A run about a failed build (`build_id`, U4) goes the same way. The reviews domain registers these when its routes
 * load, so the agents domain does not import it back – as automations do
 * (automation-hooks.ts).
 */
import type { ReviewNotSentReason } from '@ordi/shared';
import type { Actor } from '../../context';
import type { DbOrTx, RunRow } from './runs';
import type { RunReport } from './run-backend';
import type { RepoBinding } from './workspace';
import type { FollowUpBrief } from './prompt';

export interface PreparedReview {
  repo: RepoBinding;
  checkout: { sha: string; refs: string[] };
}

/** Why a follow-up may not start any more: a reason for its review or failed build, that nothing is left to do, or that the project wants none for failed builds. */
export type FollowUpStop = ReviewNotSentReason | 'nothing_to_fix' | 'recovered' | 'switched_off';

export interface ReviewHooks {
  /**
   * Brings the pull request up to date and decides what is read. Throws
   * ReviewRunEnded when there is nothing left to run: the run is then over.
   */
  prepare(run: RunRow): Promise<PreparedReview>;
  /** The rules, the brief and the shape of the answer. `blockId` marks the brief's blocks. */
  start(run: RunRow, blockId: string): Promise<{ prompt: string; systemAppend: string; reportSchema: Record<string, unknown> }>;
  /**
   * Stores what the run found, before the run is marked as ended. False:
   * the answer is not one, and the run failed.
   */
  report(run: RunRow, outcome: RunReport['outcome'], secrets: string[]): Promise<boolean>;
  /** The run ended, however it ended: what was found is posted and the review settled. Never throws. */
  finished(run: RunRow): Promise<void>;
  /** A person asks for the run again: a new review (R12). Returns its run, or throws why there is none. */
  retry(actor: Actor, run: RunRow): Promise<string>;
  /**
   * A follow-up on the agent's own pull request (trigger `review` or `ci`),
   * before anything is prepared: the pull request's repository and branch.
   * Throws ReviewRunEnded when it may not run any more.
   */
  prepareFollowUp(run: RunRow): Promise<{ repo: RepoBinding; branch: string }>;
  /**
   * The same decision again for the commit the worker found on the branch
   * (`headSha`), before the agent starts; and what the follow-up is to look at:
   * the review, or the failed build. Throws ReviewRunEnded.
   */
  startFollowUp(run: RunRow, headSha: string): Promise<FollowUpBrief | null>;
  /**
   * A follow-up ends, however it ends: its round and its review, or failed build, are settled
   * in the transaction in which `close` marks the run as ended. `stop`: ordi
   * decided that it may not start; `byPerson`: somebody cancelled it.
   */
  endFollowUp(run: RunRow, end: { stop?: FollowUpStop; byPerson?: boolean }, close: (tx: DbOrTx) => Promise<void>): Promise<void>;
  /** Retry on a follow-up: the review sent to its author again. A failed build is not. Returns the new run, or throws why there is none. */
  retryFollowUp(actor: Actor, run: RunRow): Promise<string>;
}

/** Nothing is left for the run to do, or to do it with: the run ends with this status. */
export class ReviewRunEnded extends Error {
  constructor(readonly status: 'succeeded' | 'cancelled' | 'failed', message: string, readonly stop?: FollowUpStop) {
    super(message);
    this.name = 'ReviewRunEnded';
  }
}

let hooks: ReviewHooks | null = null;

export function registerReviewHooks(h: ReviewHooks): void {
  hooks = h;
}

export function reviewHooks(): ReviewHooks | null {
  return hooks;
}
