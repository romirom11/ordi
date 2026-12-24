/**
 * The project's budget on its page (plan 2026-12-24-005, U2): what is used,
 * where it goes, and in one sentence whether that is enough. A click opens
 * what it is made of. A guest of the project has none. The server leaves the
 * money out for who may not see it, so the card shows what it is given.
 */
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Gauge } from 'lucide-react';
import { projectPath, type ProjectBudgetView } from '@ordi/shared';
import { api } from '../../../lib/api';
import { useCan } from '../../../lib/auth';
import { useT } from '../../../lib/i18n';
import { useNavigate, useSearchParams } from '../../../lib/router';
import { Skeleton } from '../../ui';
import { BudgetBar, Says } from './BudgetBar';
import { BudgetDetails } from './BudgetDetails';
import { BudgetDialog } from './BudgetDialog';
import { budgetKey, fill, line, monthOf, noForecast, notCounted, ofBudget, partsOf, runsOut, sentence } from './words';

export function ProjectBudget({ projectId, companyId, canSet }: { projectId: string; companyId?: string | null; canSet: boolean }) {
  const t = useT();
  const navigate = useNavigate();
  const team = useCan()('projects.read');
  const [editing, setEditing] = useState(false);
  const [clicked, setClicked] = useState(false);
  // A suggestion links here with the details open.
  const linked = useSearchParams().get('budget') === 'details';
  const { data, isLoading } = useQuery<ProjectBudgetView>({
    queryKey: budgetKey(projectId),
    queryFn: () => api.get<ProjectBudgetView>(`/projects/${projectId}/budget`),
    enabled: team,
  });
  if (isLoading) return <Skeleton className="h-24 rounded-xl" />;
  if (!team || !data) return null;

  const parts = partsOf(data);
  const dialog = canSet && <BudgetDialog projectId={projectId} companyId={companyId} view={data} open={editing} onClose={() => setEditing(false)} />;
  const [main, other] = parts;
  if (!main) {
    if (!canSet) return null;
    return (
      <>
        <button
          type="button" onClick={() => setEditing(true)}
          className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-[13px] text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground"
        >
          <Gauge size={14} className="text-faint" /> {t('budget.set')}
        </button>
        {dialog}
      </>
    );
  }

  const close = () => {
    setClicked(false);
    if (linked) navigate(projectPath(projectId));
  };
  const apart = notCounted(data, t);
  const later = runsOut(main, t) ?? noForecast(main, t);
  return (
    <>
      <button
        type="button" onClick={() => setClicked(true)} aria-label={`${t('budget.details')}. ${sentence(main, t)}`}
        className="block w-full rounded-xl border border-border bg-card p-3.5 text-left transition-colors duration-150 hover:border-border-strong"
      >
        <span className="mb-2 flex items-baseline justify-between gap-2">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-faint">{t('budget.title')}{main.month && ` · ${monthOf(main)}`}</span>
          <span className="text-[13px] tabular-nums">{ofBudget(main, t)}</span>
        </span>
        <BudgetBar part={main} />
        <Says part={main} className="mt-2" />
        {later && <span className="mt-0.5 block text-xs text-muted-foreground">{later}</span>}
        {other && (
          <span className="mt-2.5 block border-t border-border pt-2.5">
            <Says part={other} text={line(other, t)} />
          </span>
        )}
        {apart.length > 0 && <span className="mt-2 block text-xs text-faint">{fill(t('budget.notCounted'), { what: apart.join(', ') })}</span>}
        {data.payrollHidden && <span className="mt-2 block text-xs text-faint">{t('finance.payrollHidden')}</span>}
      </button>
      <BudgetDetails projectId={projectId} view={data} open={(clicked || linked) && !editing} onClose={close} onEdit={canSet ? () => { setClicked(true); setEditing(true); } : undefined} />
      {dialog}
    </>
  );
}
