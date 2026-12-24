import { useT } from '../../lib/i18n';
import { useRequestReview, type CodeReviewSettings } from '../../lib/reviews';
import { toast } from '../overlays';
import { requestProblem, reviewReason } from './reviewText';

/**
 * Why this person may not give the project's reviewer work: it has left the
 * project, or its owner does not let them. Null when they may, and when no
 * agent is chosen. The API decides the same way.
 */
export function reviewerRefusal(settings: Pick<CodeReviewSettings, 'agent' | 'agents'>): 'gone' | 'policy' | null {
  if (!settings.agent) return null;
  const agent = settings.agents.find((a) => a.id === settings.agent!.id);
  if (!agent) return 'gone';
  return agent.assignable === true ? null : 'policy';
}

/** Whether this person may ask the project's reviewer for a review: they write in the project, and may give the chosen agent work. */
export function canAskForReview(settings: Pick<CodeReviewSettings, 'agent' | 'agents'> | undefined, canWrite: boolean): boolean {
  return canWrite && !!settings?.agent && reviewerRefusal(settings) === null;
}

export type GiveWork = (agentId: string) => boolean;

/** Whether this person may give an agent work in the project: they write in it, and the agent is on it, switched on and theirs to assign. */
export function giveWorkRule(settings: Pick<CodeReviewSettings, 'agents'> | undefined, canWrite: boolean): GiveWork {
  return (agentId) => canWrite && !!settings?.agents.some((a) => a.id === agentId && a.enabled && a.assignable);
}

/** Asks for a review and says what came of it: queued, or not started and why. */
export function useAskForReview(projectId: string, onProblem?: (message: string) => void) {
  const t = useT();
  const request = useRequestReview(projectId);
  return {
    pending: request.isPending,
    ask: (what: { pullRequestId: string } | { url: string }, onStarted?: () => void) => request.mutate(what, {
      onSuccess: (r) => {
        if (r.status === 'skipped') toast.info(t('reviews.askedSkipped').replace('{reason}', reviewReason(r, t) ?? ''));
        else toast(t('reviews.askedQueued'));
        onStarted?.();
      },
      onError: (e) => (onProblem ?? toast.error)(requestProblem(e, t)),
    }),
  };
}
