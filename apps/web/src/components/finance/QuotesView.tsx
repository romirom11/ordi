/** Finance → Quotes: the list, its status filter and the form for a new draft. */
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { QUOTE_STATUSES, quotePath } from '@ordi/shared';
import { api, ApiError, getAllPages } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { useT } from '../../lib/i18n';
import { usePersistedState, stringPref } from '../../lib/prefs';
import { useNavigate } from '../../lib/router';
import { useAssistantList } from '../assistant/AssistantContext';
import { oneFilter } from '../assistant/listFilters';
import { Button, Select } from '../ui';
import { Dialog, toast } from '../overlays';
import { useCompanies } from './companies';
import { DocTable, docsEmpty, type DocRow } from './DocTable';
import { DocumentForm, type DocumentFormValues } from './DocumentForm';
import { StaleNotice } from './notices';
import { queryView } from './queryState';
import { useDefaultCurrency } from './workspace';

export function QuotesView() {
  const t = useT();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const can = useCan();
  const [status, setStatus] = usePersistedState('ordi:view:finance.quotes.status', '', stringPref());
  useAssistantList({ view: 'quotes', filters: status ? oneFilter('status', t(`finance.status.${status}`, status), status) : [] });
  const [showForm, setShowForm] = useState(false);
  const companies = useCompanies();
  const quotes = useQuery({ queryKey: ['quotes', status], queryFn: () => getAllPages<DocRow>('/quotes', { status }) });
  const defaultCurrency = useDefaultCurrency();
  const create = useMutation({
    mutationFn: (v: DocumentFormValues) =>
      api.post<{ id: string }>('/quotes', {
        companyId: v.companyId,
        issueDate: v.issueDate,
        validUntil: v.endDate,
        currency: v.currency,
        language: v.language,
        discountType: v.discountType,
        discountValue: v.discountValue,
        items: v.items,
      }),
    onSuccess: ({ id }) => {
      setShowForm(false);
      qc.invalidateQueries({ queryKey: ['quotes'] });
      toast(t('common.saved'));
      navigate(quotePath(id));
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : t('common.saveFailed')),
  });
  const rows = quotes.data ?? [];
  const { view, stale } = queryView(quotes, docsEmpty);

  return (
    <div className="launcher-gap p-6">
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <Select aria-label={t('common.status')} value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">{t('common.allStatuses')}</option>
          {QUOTE_STATUSES.map((s) => <option key={s} value={s}>{t(`finance.status.${s}`, s)}</option>)}
        </Select>
        {can('finance.write') && <Button size="sm" className="ml-auto" onClick={() => setShowForm(true)}><Plus size={14} /> {t('finance.newQuote')}</Button>}
      </div>
      {stale && <StaleNotice className="mb-3" onRetry={() => void quotes.refetch()} retrying={quotes.isFetching} />}
      <DocTable rows={rows} view={view} onRetry={() => void quotes.refetch()} retrying={quotes.isFetching} kind="quote" companies={companies.data?.data} />

      {can('finance.write') && (
        <Dialog open={showForm} onClose={() => setShowForm(false)} title={t('finance.newQuote')} width={560}>
          {showForm && (
            <DocumentForm kind="quote" mode="create" companies={companies.data?.data ?? []} defaultCurrency={defaultCurrency} onSubmit={(v) => create.mutate(v)} onCancel={() => setShowForm(false)} pending={create.isPending} submitLabel={t('finance.createDraft')} />
          )}
        </Dialog>
      )}
    </div>
  );
}
