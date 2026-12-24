/** A review of an agent's own pull request, on its way back to that agent (plan 2026-12-24-001, U3). */
import { CornerUpLeft } from 'lucide-react';
import { useT } from '../../lib/i18n';
import { useSendToAuthor, type FollowUp, type Review, type ReviewDetail } from '../../lib/reviews';
import { Link } from '../../lib/router';
import { runStatusClass } from '../task/AgentRunsBlock';
import { Badge, Button, Spinner, cn } from '../ui';
import { awaitsDecision, canSendToAuthor, followUpLine, needsDecision, onItsWay, sendProblem } from './followUpText';
import type { GiveWork } from './useAskForReview';

export function DecisionBadge() {
  return <Badge className="shrink-0 bg-warning/10 text-warning">{useT()('reviews.followUp.decide')}</Badge>;
}

/** On a closed row, for the one outcome somebody has to act on. */
export function NeedsDecision({ reviews, pr }: { reviews: readonly Review[]; pr: { state: string } }) {
  return awaitsDecision(reviews, pr) ? <DecisionBadge /> : null;
}

/** How the author's run goes, and the way to it: down the same page when it is of the task that is open. */
export function FollowUpRun({ run, projectId, taskId, onOpenRun }: { run: NonNullable<FollowUp['run']>; projectId: string; taskId?: string; onOpenRun?: (runId: string) => void }) {
  const t = useT();
  const link = 'text-xs text-primary hover:underline';
  return (
    <>
      <Badge className={cn('shrink-0', runStatusClass(run.status))}>{t(`runs.status.${run.status}`, '–')}</Badge>
      {onOpenRun && run.taskId === taskId
        ? <button type="button" className={link} onClick={() => onOpenRun(run.id)}>{t('reviews.followUp.openRun')}</button>
        : <Link to={`/projects/${projectId}/tasks/${run.taskId}?run=${run.id}`} className={link}>{t('reviews.followUp.openRun')}</Link>}
    </>
  );
}

/** What became of the review, the agent's run that came of it, and a person's way to send it. */
export function FollowUpLine({ review: r, taskId, taskClosed, mayGiveWork, onOpenRun }: {
  review: ReviewDetail; taskId?: string; taskClosed?: boolean; mayGiveWork: GiveWork; onOpenRun?: (runId: string) => void;
}) {
  const t = useT();
  const send = useSendToAuthor(r.id);
  const pr = r.pullRequest;
  const decide = needsDecision(r, pr);
  // Once it is merged, closed or fixed, nobody has to decide any more.
  const f = r.followUp?.status === 'needs_person' && !decide ? null : r.followUp;
  const author = pr.authorAgent;
  const canSend = canSendToAuthor(r, pr, mayGiveWork, author && author.taskId === taskId ? taskClosed : undefined);
  if (!f && !canSend && !send.isError) return null;
  // Also for one that ended before the agent started: its log says more.
  const run = f?.status === 'sent' || f?.status === 'not_sent' ? f.run : null;
  return (
    <div>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 text-[13px]">
        {f && <span className={cn('min-w-0', decide ? 'font-medium text-warning' : 'text-muted-foreground')}>{followUpLine(f, author?.name, t)}</span>}
        {run && <FollowUpRun run={run} projectId={r.projectId} taskId={taskId} onOpenRun={onOpenRun} />}
        {canSend && author && (
          <Button size="xs" variant="outline" disabled={send.isPending} onClick={() => send.mutate()} className="max-w-full">
            {send.isPending ? <Spinner className="h-3 w-3" /> : <CornerUpLeft size={13} aria-hidden />}
            <span className="truncate">{t('reviews.followUp.send').replace('{agent}', () => author.name)}</span>
          </Button>
        )}
      </div>
      {send.isError && !onItsWay(f) && <p role="alert" className="mt-1 text-xs text-destructive">{sendProblem(send.error as { status?: number; details?: unknown }, t)}</p>}
    </div>
  );
}
