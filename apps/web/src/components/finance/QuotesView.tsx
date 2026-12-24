/** Finance → Quotes: the list, its status filter and the form for a new draft. */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { QUOTE_KINDS, QUOTE_STATUSES } from '@ordi/shared';
import { getAllPages } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { extendDict, useT } from '../../lib/i18n';
import { usePersistedState, oneOfPref, stringPref } from '../../lib/prefs';
import { useAssistantList } from '../assistant/AssistantContext';
import { oneFilter } from '../assistant/listFilters';
import { Button, Select } from '../ui';
import './change/i18n';
import { useCompanies } from './companies';
import { DocTable, docsEmpty, type DocRow } from './DocTable';
import { NewQuoteDialog } from './NewQuoteDialog';
import { StaleNotice } from './notices';
import { queryView } from './queryState';

extendDict({
  en: { 'quotes.kind': 'Documents', 'quotes.kind.quote': 'Quotes', 'quotes.kind.change_order': 'Change orders', 'quotes.kind.all': 'Quotes and change orders', 'quotes.noChanges': 'No change orders' },
  uk: { 'quotes.kind': 'Документи', 'quotes.kind.quote': 'Пропозиції', 'quotes.kind.change_order': 'Зміни до проєктів', 'quotes.kind.all': 'Пропозиції та зміни', 'quotes.noChanges': 'Змін до проєктів немає' },
});

const KINDS = [...QUOTE_KINDS, 'all'] as const;

export function QuotesView() {
  const t = useT();
  const can = useCan();
  const [status, setStatus] = usePersistedState('ordi:view:finance.quotes.status', '', stringPref());
  const [kind, setKind] = usePersistedState<(typeof KINDS)[number]>('ordi:view:finance.quotes.kind', 'quote', oneOfPref(KINDS, 'quote'));
  useAssistantList({ view: 'quotes', filters: status ? oneFilter('status', t(`finance.status.${status}`, status), status) : [] });
  const [showForm, setShowForm] = useState(false);
  const companies = useCompanies();
  const quotes = useQuery({ queryKey: ['quotes', status, kind], queryFn: () => getAllPages<DocRow>('/quotes', { status, kind }) });
  const rows = quotes.data ?? [];
  const { view, stale } = queryView(quotes, docsEmpty);

  return (
    <div className="launcher-gap p-6">
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <Select aria-label={t('quotes.kind')} value={kind} onChange={(e) => setKind(e.target.value as (typeof KINDS)[number])}>
          {KINDS.map((k) => <option key={k} value={k}>{t(`quotes.kind.${k}`)}</option>)}
        </Select>
        <Select aria-label={t('common.status')} value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">{t('common.allStatuses')}</option>
          {QUOTE_STATUSES.map((s) => <option key={s} value={s}>{t(`finance.status.${s}`, s)}</option>)}
        </Select>
        {can('finance.write') && <Button size="sm" className="ml-auto" onClick={() => setShowForm(true)}><Plus size={14} /> {t('finance.newQuote')}</Button>}
      </div>
      {stale && <StaleNotice className="mb-3" onRetry={() => void quotes.refetch()} retrying={quotes.isFetching} />}
      <DocTable rows={rows} view={view} onRetry={() => void quotes.refetch()} retrying={quotes.isFetching} kind="quote" mixed={kind === 'all'} noneTitle={kind === 'change_order' ? t('quotes.noChanges') : undefined} companies={companies.data?.data} />

      {can('finance.write') && <NewQuoteDialog open={showForm} onClose={() => setShowForm(false)} />}
    </div>
  );
}
