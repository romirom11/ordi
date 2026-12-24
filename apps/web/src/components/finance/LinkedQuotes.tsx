/** The quotes of a deal or a project, for people who may see money. A project with none has no section; a deal offers to make one. */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { FileText, Plus } from 'lucide-react';
import { quotePath } from '@ordi/shared';
import { getAllPages } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { extendDict, useT } from '../../lib/i18n';
import { Link } from '../../lib/router';
import { useModules } from '../ModuleGate';
import { Button, EmptySection, fmtDate, fmtMoney } from '../ui';
import { SectionHeader } from '../crm/detail';
import { NewQuoteDialog, type QuoteDeal } from './NewQuoteDialog';
import { StatusPill } from './status';

extendDict({
  en: { 'quotes.linked': 'Quotes', 'quotes.create': 'Create quote', 'quotes.none': 'No quotes for this deal yet' },
  uk: { 'quotes.linked': 'Пропозиції', 'quotes.create': 'Створити пропозицію', 'quotes.none': 'До цієї угоди ще немає пропозицій' },
});

interface QuoteRow { id: string; number: string; status: string; total: string; currency: string; issueDate: string }

type Props = { projectId: string; deal?: undefined } | { deal: QuoteDeal; projectId?: undefined };

/** A wrapper, not a branch: without finance.read the list would only collect 403s. */
export function LinkedQuotes(props: Props) {
  const can = useCan();
  const on = useModules().enabled('finance');
  return on && can('finance.read') ? <List {...props} /> : null;
}

function List({ projectId, deal }: Props) {
  const t = useT();
  const can = useCan();
  const [creating, setCreating] = useState(false);
  const by = deal ? { dealId: deal.id } : { projectId: projectId! };
  const quotes = useQuery({ queryKey: ['quotes', 'linked', by], queryFn: () => getAllPages<QuoteRow>('/quotes', by) });
  const rows = quotes.data ?? [];
  const write = !!deal && can('finance.write');
  if (!quotes.isSuccess || (!rows.length && !write)) return null;
  return (
    <section>
      {deal ? (
        <SectionHeader
          icon={<FileText size={15} />}
          title={t('quotes.linked')}
          count={rows.length}
          action={write && <Button size="xs" variant="ghost" onClick={() => setCreating(true)}><Plus size={13} /> {t('quotes.create')}</Button>}
        />
      ) : (
        // As the project page heads its other sections.
        <h2 className="mb-2 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wider text-faint">
          {t('quotes.linked')} <span>{rows.length}</span>
        </h2>
      )}
      {rows.length === 0 ? <EmptySection icon={<FileText size={14} />} title={t('quotes.none')} /> : (
        <ul className="divide-y divide-border rounded-lg border border-border">
          {rows.map((q) => (
            <li key={q.id}>
              <Link to={quotePath(q.id)} className="flex min-h-10 flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-[13px] transition-colors hover:bg-muted/50">
                <span className="font-mono">{q.number}</span>
                <StatusPill status={q.status} />
                <span className="ml-auto font-medium tabular-nums">{fmtMoney(q.total, q.currency)}</span>
                <span className="hidden w-24 text-right text-xs text-faint sm:block">{fmtDate(q.issueDate)}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
      {deal && <NewQuoteDialog open={creating} onClose={() => setCreating(false)} deal={deal} />}
    </section>
  );
}
