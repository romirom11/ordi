/**
 * Where the run machinery hands a review's run to the reviews domain (plan
 * 2026-12-24-001, U2): what it reads, what it is told, what its answer means
 * and what a retry is. The reviews domain registers these when its routes
 * load, so the agents domain does not import it back – as automations do
 * (automation-hooks.ts).
 */
import type { Actor } from '../../context';
import type { RunRow } from './runs';
import type { RunReport } from './run-backend';
import type { RepoBinding } from './workspace';

export interface PreparedReview {
  repo: RepoBinding;
  checkout: { sha: string; refs: string[] };
}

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
}

/** Nothing is left for the run to do, or to do it with: the run ends with this status. */
export class ReviewRunEnded extends Error {
  constructor(readonly status: 'succeeded' | 'cancelled' | 'failed', message: string) {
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
