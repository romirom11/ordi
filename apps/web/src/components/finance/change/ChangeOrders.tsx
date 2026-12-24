/** A project's change orders on its Scope tab, and the row a task they brought has. The money is there only for who may see it. */
import type { ComponentType, ReactNode } from 'react';
import { Plus } from 'lucide-react';
import { projectPath, quotePath, type ChangeOrderView, type ProjectChangeOrders } from '@ordi/shared';
import { useT } from '../../../lib/i18n';
import { Link } from '../../../lib/router';
import { QueryFeedback } from '../../QueryFeedback';
import { Button, Skeleton, cn, fmtMoney } from '../../ui';
import { fmtBillableHours } from '../hours';
import { changeState, useChangeOrders, type ChangeState } from './data';
import { fill } from './words';

const TONE: Record<ChangeState, string> = {
  draft: 'bg-muted text-muted-foreground', waiting: 'bg-primary/15 text-primary', accepted: 'bg-success/15 text-success',
  invoiced: 'bg-success/15 text-success', declined: 'bg-destructive/15 text-destructive', expired: 'bg-muted text-muted-foreground',
};

export function ChangePill({ change }: { change: Pick<ChangeOrderView, 'status' | 'invoiced'> }) {
  const t = useT();
  const state = changeState(change);
  return <span className={cn('inline-flex shrink-0 items-center whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium', TONE[state])}>{t(`change.state.${state}`)}</span>;
}

/** "+5 days", in the reader's language. */
const useDays = () => {
  const t = useT();
  return (n: number) => fill(t('change.plusDays'), { days: n });
};

export function ChangeOrders({ projectId, onNew }: { projectId: string; onNew?: () => void }) {
  const t = useT();
  const query = useChangeOrders(projectId);
  const rows = query.data?.data ?? [];
  // For somebody who can neither make one nor see any there is nothing to say.
  if (!query.isError && !rows.length && !onNew) return null;
  return (
    <section>
      <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1">
        <h2 className="text-sm font-medium">{t('change.list')}</h2>
        {onNew && <Button size="xs" variant="ghost" className="ml-auto" onClick={onNew}><Plus size={12} /> {t('change.new')}</Button>}
      </div>
      {query.isError && <QueryFeedback stale={!!query.data} pending={query.isFetching} onRetry={() => void query.refetch()} />}
      {query.isLoading ? <Skeleton className="h-14" /> : rows.length === 0 ? (
        !query.isError && <p className="text-[13px] text-muted-foreground">{t('change.none')}</p>
      ) : (
        <>
          <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
            {rows.map((c) => <li key={c.id}><Row change={c} /></li>)}
          </ul>
          {rows.length > 1 && query.data?.sums?.map((s) => <Sums key={s.currency} sums={s} />)}
        </>
      )}
    </section>
  );
}

function Row({ change: c }: { change: ChangeOrderView }) {
  const t = useT();
  const days = useDays();
  const facts = [c.number, c.hours ? fmtBillableHours(c.hours) : null, c.deadlineDays ? days(c.deadlineDays) : null].filter(Boolean);
  const body = (
    <>
      <span className="flex items-start gap-3">
        <span className="min-w-0 flex-1 break-words text-[13px] font-medium">{c.title}</span>
        {c.money && <span className="shrink-0 text-[13px] font-medium tabular-nums">{fmtMoney(c.money.amount, c.money.currency)}</span>}
      </span>
      <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
        <ChangePill change={c} /> <span className="tabular-nums">{facts.join(' · ')}</span>
      </span>
      {c.notApplied && <span className="mt-1.5 block text-xs text-warning">{t(`change.notApplied.${c.notApplied}`)}</span>}
    </>
  );
  // The document is for who may see money.
  return c.money
    ? <Link to={quotePath(c.id)} className="block px-4 py-3 transition-colors duration-150 hover:bg-muted/50">{body}</Link>
    : <div className="px-4 py-3">{body}</div>;
}

function Sums({ sums: s }: { sums: NonNullable<ProjectChangeOrders['sums']>[number] }) {
  const t = useT();
  const said = (['waiting', 'accepted', 'invoiced'] as const).filter((k) => s[k]).map((k) => fill(t(`change.sum.${k}`), { sum: fmtMoney(s[k], s.currency) })).join(', ');
  return <p className="mt-2 text-xs tabular-nums text-muted-foreground first-letter:uppercase">{said}</p>;
}

/** On a task a change order brought: which one. */
export function TaskChangeRow({ taskId, projectId, Row: PropertyRow }: { taskId: string; projectId: string; Row: ComponentType<{ label: string; children: ReactNode }> }) {
  const t = useT();
  const change = useChangeOrders(projectId).data?.data.find((c) => c.tasks.some((x) => x.id === taskId));
  if (!change) return null;
  return (
    <PropertyRow label={t('change.row')}>
      <Link
        to={change.money ? quotePath(change.id) : `${projectPath(projectId)}?section=scope`} title={change.title}
        className="flex min-h-7 items-center rounded-md px-1.5 py-1 font-mono text-xs transition-colors duration-150 hover:bg-muted"
      ><span className="truncate">{change.number}</span></Link>
    </PropertyRow>
  );
}
