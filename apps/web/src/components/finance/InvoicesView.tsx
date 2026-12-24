/** Finance → Invoices: every invoice, by status, and the way to a new one. */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { getAllPages } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { useT } from '../../lib/i18n';
import { usePersistedState, stringPref } from '../../lib/prefs';
import { useOpen } from '../../lib/router';
import { DocTable, StaleNotice, docsEmpty, type DocRow } from '../../pages/Finance';
import { useAssistantList } from '../assistant/AssistantContext';
import { oneFilter } from '../assistant/listFilters';
import { Button, Select } from '../ui';
import { BillHoursButton } from './BillHours';
import { useCompanies } from './companies';
import { NewInvoiceDialog } from './NewInvoiceDialog';
import { queryView } from './queryState';

export function InvoicesView() {
  const t = useT();
  const open = useOpen();
  const can = useCan();
  const [status, setStatus] = usePersistedState('ordi:view:finance.invoices.status', '', stringPref());
  useAssistantList({ view: 'invoices', filters: status ? oneFilter('status', t(`finance.status.${status}`, status), status) : [] });
  const [showForm, setShowForm] = useState(false);
  const companies = useCompanies();
  const invoices = useQuery({ queryKey: ['invoices', status], queryFn: () => getAllPages<DocRow>('/invoices', { status }) });
  const { view, stale } = queryView(invoices, docsEmpty);

  return (
    <div className="launcher-gap p-6">
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <Select aria-label={t('common.status')} value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">{t('common.allStatuses')}</option>
          {['draft', 'sent', 'viewed', 'partially_paid', 'paid', 'canceled'].map((s) => <option key={s} value={s}>{t(`finance.status.${s}`, s.replace('_', ' '))}</option>)}
        </Select>
        {can('finance.write') && (
          <div className="ml-auto flex gap-2">
            <BillHoursButton />
            <Button size="sm" onClick={() => setShowForm(true)}><Plus size={14} /> {t('finance.newInvoice')}</Button>
          </div>
        )}
      </div>
      {stale && <StaleNotice className="mb-3" onRetry={() => void invoices.refetch()} retrying={invoices.isFetching} />}
      <DocTable rows={invoices.data ?? []} view={view} onRetry={() => void invoices.refetch()} retrying={invoices.isFetching} kind="invoice" companies={companies.data?.data} onRow={(id, e) => open(`/finance/invoices/${id}`, e)} />
      <NewInvoiceDialog open={showForm} onClose={() => setShowForm(false)} />
    </div>
  );
}
