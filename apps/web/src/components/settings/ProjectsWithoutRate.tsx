import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api';
import { extendDict, useT } from '../../lib/i18n';
import { Link } from '../../lib/router';
import { fmtBillableHours } from '../finance/hours';
import { useModules } from '../ModuleGate';
import { QueryFeedback } from '../QueryFeedback';
import { Skeleton } from '../ui';
import { RowList, SubHead } from './primitives';

extendDict({
  en: {
    'noRate.title': 'Projects without an hourly rate',
    'noRate.hint': 'Client projects where hours have no price yet. Open one to set its rate.',
    'noRate.empty': 'Every client project has a rate.',
    'noRate.waiting': '{h} waiting for a rate',
  },
  uk: {
    'noRate.title': 'Проєкти без погодинної ставки',
    'noRate.hint': 'Клієнтські проєкти, де години ще не мають ціни. Відкрийте проєкт, щоб вказати ставку.',
    'noRate.empty': 'Усі клієнтські проєкти мають ставку.',
    'noRate.waiting': 'чекають на ставку: {h}',
  },
});

interface Row { projectId: string; projectName: string; companyName: string; unratedHours: number }

/** Settings → Finance: the client projects nobody has priced. */
export function ProjectsWithoutRateBlock() {
  const t = useT();
  const time = useModules().enabled('time');
  const q = useQuery({ queryKey: ['projects-without-rate'], queryFn: () => api.get<{ data: Row[] }>('/time/rates/missing'), enabled: time });
  if (!time) return null;
  const rows = q.data?.data ?? [];
  return (
    <div>
      <SubHead title={t('noRate.title')} desc={t('noRate.hint')} />
      {q.isLoading ? <Skeleton className="h-20 w-full" />
        : !q.data ? <QueryFeedback pending={q.isFetching} onRetry={() => void q.refetch()} />
        : (
          <RowList>
            {rows.length === 0 && <p className="px-3 py-2.5 text-[13px] text-muted-foreground">{t('noRate.empty')}</p>}
            {rows.map((r) => (
              <Link
                key={r.projectId} to={`/projects/${r.projectId}?section=settings`}
                className="flex flex-wrap items-baseline justify-between gap-x-3 border-b border-border px-3 py-2.5 text-[13px] transition-colors last:border-0 hover:bg-muted/50"
              >
                <span className="min-w-0"><span className="font-medium">{r.projectName}</span> <span className="text-muted-foreground">{r.companyName}</span></span>
                {r.unratedHours > 0 && <span className="text-xs tabular-nums text-warning">{t('noRate.waiting').replace('{h}', fmtBillableHours(r.unratedHours))}</span>}
              </Link>
            ))}
          </RowList>
        )}
    </div>
  );
}
