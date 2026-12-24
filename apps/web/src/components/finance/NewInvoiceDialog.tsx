/** The form for a new invoice, from the invoice list or a client's page. The draft opens once it is made. */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../../lib/api';
import { useT } from '../../lib/i18n';
import { useNavigate } from '../../lib/router';
import { refreshFinance } from '../../lib/financeCache';
import { Dialog, toast } from '../overlays';
import { useCompanies, type FinanceCompany } from './companies';
import { DocumentForm, type DocumentFormValues } from './DocumentForm';
import { useDefaultCurrency } from './workspace';

export function NewInvoiceDialog({ open, onClose, company }: {
  open: boolean; onClose: () => void;
  /** The client it is for, when the page is about one. */
  company?: FinanceCompany;
}) {
  const t = useT();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const companies = useCompanies().data?.data ?? [];
  const defaultCurrency = useDefaultCurrency();
  const create = useMutation({
    mutationFn: ({ endDate, ...v }: DocumentFormValues) => api.post<{ id: string }>('/invoices', { ...v, dueDate: endDate }),
    onSuccess: (r) => {
      onClose();
      refreshFinance(qc);
      toast(t('common.saved'));
      if (r?.id) navigate(`/finance/invoices/${r.id}`);
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : t('common.saveFailed')),
  });
  return (
    <Dialog open={open} onClose={onClose} title={t('finance.newInvoice')} width={560}>
      {open && (
        <DocumentForm
          kind="invoice"
          mode="create"
          companies={company && !companies.some((c) => c.id === company.id) ? [company, ...companies] : companies}
          initial={company ? { companyId: company.id } : undefined}
          defaultCurrency={company?.defaultCurrency ?? defaultCurrency}
          onSubmit={(v) => create.mutate(v)}
          onCancel={onClose}
          pending={create.isPending}
          submitLabel={t('finance.createDraft')}
        />
      )}
    </Dialog>
  );
}
