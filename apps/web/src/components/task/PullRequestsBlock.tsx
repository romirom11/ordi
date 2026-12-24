/**
 * The pull requests that name this task, each with its last review by an
 * agent (plan 2026-12-24-001, R26): what it found, how the change compares
 * with the task, and the run's log. A failed build of its present commit has
 * a line of its own (U4). Branches, commits and pull requests ordi
 * has no record of stay in the sidebar's GitBlock.
 */
import { useState } from 'react';
import { ChevronRight, ExternalLink, GitPullRequest, ScanSearch } from 'lucide-react';
import { useT, extendDict } from '../../lib/i18n';
import { Link } from '../../lib/router';
import {
  reviewIsActive, useCodeReviewSettings, useProjectReviews, useTaskPullRequests, type Build, type PullRequest, type Review,
} from '../../lib/reviews';
import { QueryFeedback } from '../QueryFeedback';
import { ReviewBadge, ReviewDetails, reviewOutcome } from '../reviews/ReviewDetails';
import { webAddress } from '../reviews/reviewText';
import { BuildBadge, BuildDetails } from '../reviews/BuildDetails';
import { buildLine, buildNeedsDecision, currentBuild, looksUnrelated } from '../reviews/buildText';
import { DecisionBadge, NeedsDecision } from '../reviews/FollowUp';
import { canAskForReview, giveWorkRule, reviewerRefusal, useAskForReview, type GiveWork } from '../reviews/useAskForReview';
import { Badge, Button, Spinner, cn, fmtRelative } from '../ui';
import { runStatusClass } from './AgentRunsBlock';
import { StateBadge } from './GitBlock';

extendDict({
  en: {
    'pulls.title': 'Pull requests',
    'pulls.draft': 'Draft',
    'pulls.neverReviewed': 'Not reviewed yet',
    'pulls.earlier': 'Earlier reviews',
    'pulls.setUp': 'Set up reviews by an agent',
  },
  uk: {
    'pulls.title': 'Пулреквести',
    'pulls.draft': 'Чернетка',
    'pulls.neverReviewed': 'Ревʼю ще не було',
    'pulls.earlier': 'Попередні ревʼю',
    'pulls.setUp': 'Налаштувати ревʼю агентом',
  },
});

/** What a review on this page needs to be sent to its author, and to show the run that came of it. */
interface OnTask { taskId: string; taskClosed: boolean; mayGiveWork: GiveWork; onOpenRun: (runId: string) => void }

/** A review of an earlier commit: its findings say which have been fixed since. */
function EarlierReview({ review, pr, onTask }: { review: Review; pr: PullRequest; onTask: OnTask }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <li className="py-1.5">
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="flex w-full items-start gap-2 text-left">
        <ChevronRight size={13} aria-hidden className={cn('mt-1 shrink-0 text-faint transition-transform duration-[250ms] ease-smooth-out', open && 'rotate-90')} />
        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <ReviewBadge status={review.status} />
          <NeedsDecision reviews={[review]} pr={pr} />
          <span>{reviewOutcome(review, t)}</span>
          <span className="text-faint">{fmtRelative(review.finishedAt ?? review.createdAt)}</span>
        </span>
      </button>
      {open && <div className="pb-1 pl-[21px] pt-2"><ReviewDetails reviewId={review.id} {...onTask} /></div>}
    </li>
  );
}

/** The failed build of the present commit: what became of it in a line, and the report behind it. */
function FailedBuild({ build: b, pr, onTask }: { build: Build; pr: PullRequest; onTask: OnTask }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-2 pl-[22px]">
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="flex w-full items-start gap-1.5 text-left">
        <ChevronRight size={13} aria-hidden className={cn('mt-0.5 shrink-0 text-faint transition-transform duration-[250ms] ease-smooth-out', open && 'rotate-90')} />
        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <BuildBadge build={b} />
          {buildNeedsDecision(b, pr) && <DecisionBadge />}
          {!open && looksUnrelated(b) && <span>{t('builds.unrelated')}</span>}
          {/* Opened, the report says it in full. */}
          {!open && <span className="line-clamp-2 min-w-0 basis-full break-words text-foreground [overflow-wrap:anywhere] sm:basis-auto">{buildLine(b, pr.authorAgent?.name, t)}</span>}
          {!open && b.status === 'sent' && b.followUp?.run && <Badge className={cn('shrink-0', runStatusClass(b.followUp.run.status))}>{t(`runs.status.${b.followUp.run.status}`, '–')}</Badge>}
        </span>
      </button>
      {open && <div className="pl-[19px] pt-2.5"><BuildDetails buildId={b.id} taskId={onTask.taskId} onOpenRun={onTask.onOpenRun} /></div>}
    </div>
  );
}

function PullRequestRow({ pr, projectId, canAsk, onTask }: { pr: PullRequest; projectId: string; canAsk: boolean; onTask: OnTask }) {
  const t = useT();
  const last = pr.lastReview;
  const active = reviewIsActive(last);
  const outcome = last && reviewOutcome(last, t);
  const [open, setOpen] = useState(active);
  const { ask, pending } = useAskForReview(projectId);
  // Once its author's rounds are used, an earlier review may be the one a person has to decide on: the closed row says so too.
  const roundsUsed = pr.state === 'open' && !!pr.authorAgent && pr.authorAgent.roundsUsed >= pr.authorAgent.maxRounds;
  const earlierQ = useProjectReviews(projectId, { limit: 20, pullRequestId: pr.id, enabled: !!last && (open || roundsUsed) });
  const earlier = (earlierQ.data?.data ?? []).filter((r) => r.id !== last?.id);
  const page = webAddress(pr.url);
  const build = currentBuild(pr);
  const name = <><span className="text-muted-foreground">#{pr.number}</span> {pr.title}</>;

  return (
    <div className="border-b border-border py-2.5 last:border-0">
      <div className="flex items-start gap-2">
        {last ? (
          <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="flex min-w-0 flex-1 items-start gap-2 text-left">
            <ChevronRight size={14} aria-hidden className={cn('mt-0.5 shrink-0 text-faint transition-transform duration-[250ms] ease-smooth-out', open && 'rotate-90')} />
            <span className="min-w-0 break-words text-[13px] font-medium [overflow-wrap:anywhere]">{name}</span>
          </button>
        ) : (
          <span className="flex min-w-0 flex-1 items-start gap-2">
            <GitPullRequest size={14} aria-hidden className="mt-0.5 shrink-0 text-faint" />
            <span className="min-w-0 break-words text-[13px] font-medium [overflow-wrap:anywhere]">{name}</span>
          </span>
        )}
        {pr.state === 'open' && pr.draft ? <Badge className="text-[10px]">{t('pulls.draft')}</Badge> : <StateBadge state={pr.state} />}
        {page && (
          <a
            href={page} target="_blank" rel="noreferrer noopener" aria-label={t('reviews.openPullRequest')} title={t('reviews.openPullRequest')}
            className="-my-0.5 shrink-0 rounded p-1 text-faint transition-colors duration-150 hover:bg-muted hover:text-foreground"
          >
            <ExternalLink size={13} />
          </a>
        )}
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1.5 pl-[22px]">
        {last ? <ReviewBadge status={last.status} /> : <span className="text-xs text-faint">{t('pulls.neverReviewed')}</span>}
        {last && <NeedsDecision reviews={[last, ...earlier]} pr={pr} />}
        {outcome && <span className="min-w-0 text-xs text-muted-foreground">{outcome}</span>}
        {last && <span className="text-xs text-faint">{fmtRelative(last.finishedAt ?? last.createdAt)}</span>}
        {canAsk && pr.state === 'open' && (
          <Button
            size="xs" variant="outline" className="ml-auto"
            disabled={pending || active} title={active ? t('reviews.activeAlready') : undefined}
            onClick={() => ask({ pullRequestId: pr.id }, () => setOpen(true))}
          >
            {pending ? <Spinner className="h-3 w-3" /> : <ScanSearch size={13} />} {t(last?.counts ? 'reviews.askAgain' : 'reviews.ask')}
          </Button>
        )}
      </div>
      {build && <FailedBuild key={build.id} build={build} pr={pr} onTask={onTask} />}
      {open && last && (
        <div className="mt-3 pl-[22px]">
          <ReviewDetails key={last.id} reviewId={last.id} {...onTask} />
          {earlier.length > 0 && (
            <div className="mt-4">
              <h4 className="mb-1 text-xs font-semibold">{t('pulls.earlier')}</h4>
              <ul className="divide-y divide-border">{earlier.map((r) => <EarlierReview key={r.id} review={r} pr={pr} onTask={onTask} />)}</ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Hidden for a task no pull request names. */
export function PullRequestsBlock({ taskId, taskClosed, projectId, canWrite, hasRepos, onOpenRun }: {
  taskId: string;
  /** The task is done or cancelled: its agent is sent nothing. */
  taskClosed: boolean;
  projectId: string;
  /** Task write on the project: asking for a review needs it. */
  canWrite: boolean;
  /** The project has repositories, so the list may change on its own, and one that failed to load is worth a word. */
  hasRepos: boolean;
  /** Shows a run in the task's list of them. */
  onOpenRun: (runId: string) => void;
}) {
  const t = useT();
  const q = useTaskPullRequests(taskId, hasRepos);
  const pulls = q.data ?? [];
  const settings = useCodeReviewSettings(projectId, pulls.length > 0).data;
  if (!pulls.length && !(q.isError && hasRepos)) return null;
  const canAsk = canAskForReview(settings, canWrite);
  const onTask: OnTask = { taskId, taskClosed, mayGiveWork: giveWorkRule(settings, canWrite), onOpenRun };
  const refusal = canWrite && settings && pulls.some((pr) => pr.state === 'open') ? reviewerRefusal(settings) : null;

  return (
    <>
      <section>
        <div className="mb-2 flex items-center justify-between gap-2">
          <h2 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-faint">
            <GitPullRequest size={13} /> {t('pulls.title')}
          </h2>
          {settings && !settings.agent && settings.canEdit && (
            <Link to={`/projects/${projectId}?section=settings&at=code-review`} className="text-xs text-primary hover:underline">{t('pulls.setUp')}</Link>
          )}
        </div>
        {pulls.length === 0 ? (
          <QueryFeedback pending={q.isFetching} onRetry={() => { void q.refetch(); }} />
        ) : (
          <div className="rounded-lg border border-border bg-card px-3">
            {pulls.map((pr) => <PullRequestRow key={pr.id} pr={pr} projectId={projectId} canAsk={canAsk} onTask={onTask} />)}
          </div>
        )}
        {refusal && <p className="mt-2 text-xs text-muted-foreground">{t(`reviews.refused.${refusal}`)}</p>}
      </section>
      {/* The block owns its separator, as the runs below it do. */}
      <div className="my-6 h-px bg-border" />
    </>
  );
}
