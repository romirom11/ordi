/**
 * One review of a pull request in full: what the agent wrote, its findings,
 * how the change compares with the task, where it was posted and the log of
 * its runs. Opened from the task and from the project's list of reviews.
 */
import { useState, type ReactNode } from 'react';
import { Check, ExternalLink, FileSearch } from 'lucide-react';
import type { ReviewComparison, ReviewFinding } from '@ordi/shared';
import { useT, extendDict } from '../../lib/i18n';
import { Link } from '../../lib/router';
import { reviewIsActive, useReview, type Review } from '../../lib/reviews';
import { QueryFeedback } from '../QueryFeedback';
import { RichText } from '../richtext/RichText';
import { Disclosure } from '../settings/primitives';
import { EventLine, LogLine, RunLog, type RunEvent } from '../task/AgentRunsBlock';
import { Badge, Skeleton, Spinner, cn, fmtMoney, fmtRelative } from '../ui';
import { FollowUpLine } from './FollowUp';
import type { GiveWork } from './useAskForReview';
import { reasonWords, reviewCounts, reviewDoc, reviewLine, reviewLogLine, reviewReason, webAddress } from './reviewText';

extendDict({
  en: {
    'reviews.by': 'Reviewer: {name}',
    'reviews.auto': 'started on its own',
    'reviews.manual': 'asked for by hand',
    'reviews.manualBy': 'asked for by {name}',
    'reviews.commit': 'commit {sha}',
    'reviews.waiting': 'Waiting for the agent to start.',
    'reviews.reading': 'The agent is reading the change. What it finds appears here.',
    'reviews.findingsTitle': 'Findings',
    'reviews.severity.major': 'Important',
    'reviews.severity.minor': 'Minor',
    'reviews.fixed': 'Fixed',
    'reviews.compared': 'Compared with {ref}',
    'reviews.comparedClean': 'The change does what the task asks, and nothing more.',
    'reviews.notCompared': 'The change was not compared with the task. {reason}',
    'reviews.missing': 'Missing',
    'reviews.notAskedFor': 'Not asked for',
    'reviews.unclear': 'Unclear',
    'reviews.open': 'Open the review on {host}',
    'reviews.openPullRequest': 'Open the pull request',
    'reviews.log': 'Log',
    'reviews.comparisonLog': 'Log of the comparison with the task',
  },
  uk: {
    'reviews.by': 'Перевіряє: {name}',
    'reviews.auto': 'почато автоматично',
    'reviews.manual': 'на прохання людини',
    'reviews.manualBy': 'на прохання: {name}',
    'reviews.commit': 'коміт {sha}',
    'reviews.waiting': 'Чекає, доки агент почне.',
    'reviews.reading': 'Агент читає зміни. Те, що він знайде, зʼявиться тут.',
    'reviews.findingsTitle': 'Зауваження',
    'reviews.severity.major': 'Важливе',
    'reviews.severity.minor': 'Дрібне',
    'reviews.fixed': 'Виправлено',
    'reviews.compared': 'Порівняння із {ref}',
    'reviews.comparedClean': 'Зміни роблять те, що просить задача, і нічого зайвого.',
    'reviews.notCompared': 'Зміни не порівняно із задачею. {reason}',
    'reviews.missing': 'Бракує',
    'reviews.notAskedFor': 'Поза задачею',
    'reviews.unclear': 'Незрозуміло',
    'reviews.open': 'Відкрити ревʼю на {host}',
    'reviews.openPullRequest': 'Відкрити пулреквест',
    'reviews.log': 'Журнал',
    'reviews.comparisonLog': 'Журнал порівняння із задачею',
  },
});

const STATUS_CLASS: Record<string, string> = {
  queued: 'bg-primary/10 text-primary',
  running: 'bg-primary/10 text-primary',
  done: 'bg-success/10 text-success',
  skipped: 'bg-warning/10 text-warning',
  failed: 'bg-destructive/10 text-destructive',
};

export function ReviewBadge({ status }: { status: string }) {
  const t = useT();
  return (
    <Badge className={cn('shrink-0', STATUS_CLASS[status])}>
      {reviewIsActive({ status }) && <Spinner className="h-2.5 w-2.5 border" />}
      {t(`reviews.status.${status}`, '–')}
    </Badge>
  );
}

/** What a review came to, in one line: what it found, or why there is none. */
export function reviewOutcome(r: Review, t: ReturnType<typeof useT>): string {
  return [...reviewCounts(r, t), reviewReason(r, t)].filter(Boolean).join(' · ');
}

/** The host's own name where people know it by one, else its address. */
function hostName(url: string): string {
  const host = new URL(url).hostname;
  return host === 'github.com' ? 'GitHub' : host === 'bitbucket.org' ? 'Bitbucket' : host;
}

export function Heading({ children }: { children: ReactNode }) {
  return <h4 className="mb-1.5 text-xs font-semibold text-foreground">{children}</h4>;
}

function Finding({ finding: f }: { finding: ReviewFinding }) {
  const t = useT();
  return (
    <li className="px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Badge className={cn('text-[10px]', f.severity === 'major' && !f.resolvedAt && 'bg-warning/10 text-warning')}>{t(`reviews.severity.${f.severity}`)}</Badge>
        {f.resolvedAt && <Badge className="bg-success/10 text-[10px] text-success"><Check size={10} aria-hidden /> {t('reviews.fixed')}</Badge>}
        {f.path && <span className="min-w-0 break-all font-mono text-[11px] text-muted-foreground">{f.path}{f.line ? `:${f.line}` : ''}</span>}
      </div>
      <div className={cn(f.resolvedAt && 'opacity-60')}>
        <RichText doc={reviewLine(f.title)} className="mt-1 !text-[13px] font-medium" />
        <RichText doc={reviewDoc(f.body)} className="mt-0.5 !text-[13px] !text-muted-foreground" />
      </div>
    </li>
  );
}

function Comparison({ comparison: c, projectId, taskId }: { comparison: ReviewComparison; projectId: string; taskId?: string }) {
  const t = useT();
  const title = t('reviews.compared').split('{ref}');
  const parts = (['missing', 'notAskedFor', 'unclear'] as const).filter((k) => c[k].length > 0);
  return (
    <div>
      <Heading>
        {title[0]}
        {c.taskId === taskId ? c.ref : <Link to={`/projects/${projectId}/tasks/${c.taskId}`} className="text-primary hover:underline">{c.ref}</Link>}
        {title[1]}
      </Heading>
      {c.status !== 'done' ? (
        <p className="text-[13px] text-muted-foreground">{t('reviews.notCompared').replace('{reason}', reasonWords(c.reason, t))}</p>
      ) : (
        <div className="space-y-2">
          {c.summary && <RichText doc={reviewDoc(c.summary)} className="!text-[13px] !text-muted-foreground" />}
          {parts.length === 0 && !c.summary && <p className="text-[13px] text-muted-foreground">{t('reviews.comparedClean')}</p>}
          {parts.map((k) => (
            <div key={k}>
              <p className="text-xs font-medium text-muted-foreground">{t(`reviews.${k}`)}</p>
              <ul className="mt-0.5 list-disc space-y-0.5 pl-5 marker:text-faint">
                {c[k].map((item, i) => <li key={i}><RichText doc={reviewLine(item)} className="!text-[13px]" /></li>)}
              </ul>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function ReviewLogLine({ event }: { event: RunEvent }) {
  const line = reviewLogLine(event, useT());
  if (line === 'hidden') return null;
  if (!line) return <EventLine event={event} />;
  return (
    <LogLine at={event.createdAt} icon={<FileSearch size={11} />}>
      <p className={cn('break-words text-[12px] [overflow-wrap:anywhere]', line.failed ? 'text-destructive' : 'text-muted-foreground')}>{line.text}</p>
    </LogLine>
  );
}

/** A run's log behind its heading, read only once somebody opens it. */
export function Log({ label, runId, active }: { label: string; runId: string; active: boolean }) {
  const [open, setOpen] = useState(active);
  return (
    <Disclosure label={label} open={open} onOpenChange={setOpen}>
      {open && <div className="pt-1"><RunLog runId={runId} active={active} renderEvent={(e) => <ReviewLogLine event={e} />} /></div>}
    </Disclosure>
  );
}

export function ReviewDetails({ reviewId, taskId, taskClosed, mayGiveWork, onOpenRun }: {
  reviewId: string;
  /** The task this stands on, which needs no link to itself. */
  taskId?: string;
  /** That task is done or cancelled. */
  taskClosed?: boolean;
  mayGiveWork: GiveWork;
  /** Shows a run of that task, further down the same page. */
  onOpenRun?: (runId: string) => void;
}) {
  const t = useT();
  const q = useReview(reviewId);
  const r = q.data;
  if (q.isPending) return <div className="space-y-2"><Skeleton className="h-4 w-2/3" /><Skeleton className="h-4 w-1/2" /></div>;
  if (!r) return <QueryFeedback pending={q.isFetching} onRetry={() => { void q.refetch(); }} />;

  const active = reviewIsActive(r);
  const posted = webAddress(r.postedUrl);
  const facts = [
    r.agent && t('reviews.by').replace('{name}', r.agent.name),
    r.trigger === 'auto' ? t('reviews.auto') : r.requestedBy ? t('reviews.manualBy').replace('{name}', r.requestedBy.name) : t('reviews.manual'),
    t('reviews.commit').replace('{sha}', r.headSha.slice(0, 7)),
    fmtRelative(r.finishedAt ?? r.createdAt),
    r.costUsd > 0 && fmtMoney(r.costUsd, 'USD'),
  ].filter(Boolean);

  return (
    <div className="space-y-4">
      <p className="text-[11px] text-faint">{facts.join(' · ')}</p>
      <FollowUpLine review={r} taskId={taskId} taskClosed={taskClosed} mayGiveWork={mayGiveWork} onOpenRun={onOpenRun} />
      {active && !r.summary && <p className="text-[13px] text-muted-foreground">{t(r.status === 'queued' ? 'reviews.waiting' : 'reviews.reading')}</p>}
      {r.summary && <RichText doc={reviewDoc(r.summary)} className="!text-[13px]" />}
      {r.findings.length > 0 && (
        <div>
          <Heading>{t('reviews.findingsTitle')}</Heading>
          <ul className="divide-y divide-border rounded-md border border-border bg-surface">
            {r.findings.map((f) => <Finding key={f.id} finding={f} />)}
          </ul>
        </div>
      )}
      {r.comparison && <Comparison comparison={r.comparison} projectId={r.projectId} taskId={taskId} />}
      {posted && (
        <a href={posted} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-1 text-[13px] text-primary hover:underline">
          {t('reviews.open').replace('{host}', hostName(posted))} <ExternalLink size={12} aria-hidden />
        </a>
      )}
      {(r.runId || r.taskRunId) && (
        <div>
          {r.runId && <Log label={t('reviews.log')} runId={r.runId} active={active && !r.taskRunId} />}
          {r.taskRunId && <Log label={t('reviews.comparisonLog')} runId={r.taskRunId} active={active} />}
        </div>
      )}
    </div>
  );
}
