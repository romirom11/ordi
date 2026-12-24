/**
 * One failed build of a pull request in full: the likely cause, what shows
 * it, what would fix it, the checks that failed and the log of the agent
 * that read them. Opened from the task and from the project's settings.
 */
import { ExternalLink } from 'lucide-react';
import { useCan } from '../../lib/auth';
import { useT, extendDict } from '../../lib/i18n';
import { useBuild, type Build, type BuildDetail } from '../../lib/reviews';
import { Link } from '../../lib/router';
import { QueryFeedback } from '../QueryFeedback';
import { RichText } from '../richtext/RichText';
import { Badge, Skeleton, Spinner, cn, fmtMoney, fmtRelative } from '../ui';
import { buildIsActive, buildLine, buildReason, buildNeedsDecision, notNeeded, originWords, whatToApprove } from './buildText';
import { FollowUpRun } from './FollowUp';
import { followUpLine } from './followUpText';
import { Heading, Log } from './ReviewDetails';
import { reviewDoc, webAddress } from './reviewText';

extendDict({
  en: {
    'builds.by': 'Read by {name}',
    'builds.fix': 'What would fix it',
    'builds.evidence': 'What shows it',
    'builds.checks': 'Failed checks',
    'builds.openIntegrations': 'Open Integrations',
  },
  uk: {
    'builds.by': 'Читає: {name}',
    'builds.fix': 'Як виправити',
    'builds.evidence': 'Що на це вказує',
    'builds.checks': 'Перевірки, що впали',
    'builds.openIntegrations': 'Відкрити «Інтеграції»',
  },
});

export function BuildBadge({ build: b }: { build: Pick<Build, 'status' | 'reason'> }) {
  const t = useT();
  return (
    <Badge className={cn('shrink-0', !notNeeded(b) && 'bg-destructive/10 text-destructive')}>
      {buildIsActive(b) && <Spinner className="h-2.5 w-2.5 border" />}
      {t('builds.failed')}
    </Badge>
  );
}

/** What became of it with the pull request's author, or why nobody read it, and what to do about that. */
function Outcome({ build: b, taskId, onOpenRun }: { build: BuildDetail; taskId?: string; onOpenRun?: (runId: string) => void }) {
  const t = useT();
  const can = useCan();
  const author = b.pullRequest.authorAgent?.name;
  const approve = whatToApprove(b, b.pullRequest.repository.provider, t);
  const decide = buildNeedsDecision(b, b.pullRequest);
  // A finished report speaks for itself; what went wrong around it is said here.
  const own = b.status === 'done' ? (b.reason ? buildReason(b.reason, t) : null) : buildLine(b, author, t);
  // Said by the line above while the author has it, or is waited for.
  const f = b.followUp && b.status !== 'sent' && b.followUp.status !== 'waiting' && (b.followUp.status !== 'needs_person' || decide) ? b.followUp : null;
  if (!own && !f) return null;
  return (
    <div className="space-y-1.5 text-[13px]">
      {own && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
          <span className="min-w-0 text-muted-foreground">{own}</span>
          {b.status === 'sent' && b.followUp?.run && <FollowUpRun run={b.followUp.run} projectId={b.projectId} taskId={taskId} onOpenRun={onOpenRun} />}
        </div>
      )}
      {approve && (
        <p>
          {approve}{' '}
          {can('integrations.manage')
            ? <Link to="/settings/integrations" className="whitespace-nowrap text-primary hover:underline">{t('builds.openIntegrations')}</Link>
            : t('builds.approve.ask')}
        </p>
      )}
      {f && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
          <span className={cn('min-w-0', decide ? 'font-medium text-warning' : 'text-muted-foreground')}>{followUpLine(f, author, t)}</span>
          {f.run && <FollowUpRun run={f.run} projectId={b.projectId} taskId={taskId} onOpenRun={onOpenRun} />}
        </div>
      )}
    </div>
  );
}

export function BuildDetails({ buildId, taskId, onOpenRun }: {
  buildId: string;
  /** The task this stands on. */
  taskId?: string;
  /** Shows a run of that task, further down the same page. */
  onOpenRun?: (runId: string) => void;
}) {
  const t = useT();
  const q = useBuild(buildId);
  const b = q.data;
  if (q.isPending) return <div className="space-y-2"><Skeleton className="h-4 w-2/3" /><Skeleton className="h-4 w-1/2" /></div>;
  if (!b) return <QueryFeedback pending={q.isFetching} onRetry={() => { void q.refetch(); }} />;

  const r = b.report;
  const facts = [
    b.agent && b.runId && t('builds.by').replace('{name}', () => b.agent!.name),
    t('reviews.commit').replace('{sha}', b.headSha.slice(0, 7)),
    fmtRelative(b.finishedAt ?? b.createdAt),
    b.costUsd > 0 && fmtMoney(b.costUsd, 'USD'),
  ].filter(Boolean);

  return (
    <div className="space-y-4">
      <p className="text-[11px] text-faint">{facts.join(' · ')}</p>
      <Outcome build={b} taskId={taskId} onOpenRun={onOpenRun} />
      {r && (
        <div>
          <RichText doc={reviewDoc(r.cause)} className="!text-[13px]" />
          <p className="mt-1.5 text-xs text-muted-foreground">{originWords(r, t)}</p>
        </div>
      )}
      {r?.fix && (
        <div>
          <Heading>{t('builds.fix')}</Heading>
          <RichText doc={reviewDoc(r.fix)} className="!text-[13px]" />
        </div>
      )}
      {!!r?.evidence.length && (
        <div>
          <Heading>{t('builds.evidence')}</Heading>
          <ul className="divide-y divide-border rounded-md border border-border bg-surface">
            {r.evidence.map((e, i) => (
              <li key={i} className="px-3 py-2.5">
                {(e.check || e.path) && (
                  <div className="mb-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
                    {e.check && <span className="min-w-0 break-words [overflow-wrap:anywhere]">{e.check}</span>}
                    {e.path && <span className="min-w-0 break-all font-mono">{e.path}{e.line ? `:${e.line}` : ''}</span>}
                  </div>
                )}
                {/* Copied from a log or the code: shown as it stands, never read as markup. */}
                <pre className="whitespace-pre-wrap break-words font-mono text-[12px] leading-relaxed [overflow-wrap:anywhere]">{e.quote}</pre>
              </li>
            ))}
          </ul>
        </div>
      )}
      {b.checks.length > 0 && (
        <div>
          <Heading>{t('builds.checks')}</Heading>
          <ul className="space-y-1 text-[13px]">
            {b.checks.map((c, i) => {
              const page = webAddress(c.url);
              return (
                <li key={i} className="min-w-0 break-words [overflow-wrap:anywhere]">
                  {page
                    ? <a href={page} target="_blank" rel="noreferrer noopener" className="text-primary hover:underline">{c.name} <ExternalLink size={12} aria-hidden className="inline align-[-1px]" /></a>
                    : c.name}
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {b.runId && <Log label={t('reviews.log')} runId={b.runId} active={buildIsActive(b)} />}
    </div>
  );
}
