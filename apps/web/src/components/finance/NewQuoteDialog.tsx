/** The form for a new quote, from the quote list or a deal's page. The draft opens once it is made. */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { quotePath } from '@ordi/shared';
import { api, ApiError } from '../../lib/api';
import { useT } from '../../lib/i18n';
import { useNavigate } from '../../lib/router';
import { refreshFinance } from '../../lib/financeCache';
import { Dialog, toast } from '../overlays';
import { useCompanies } from './companies';
import { DocumentForm, type DocumentFormValues } from './DocumentForm';
import { useDefaultCurrency } from './workspace';

/** The deal a quote is offered for: its client, currency and amount (as one line) are filled in. */
export interface QuoteDeal { id: string; title: string; companyId: string; amount: string | number | null; currency: string }

export function NewQuoteDialog({ open, onClose, deal }: { open: boolean; onClose: () => void; deal?: QuoteDeal }) {
  const t = useT();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const companies = useCompanies().data?.data ?? [];
  const defaultCurrency = useDefaultCurrency();
  const create = useMutation({
    mutationFn: (v: DocumentFormValues) => api.post<{ id: string }>('/quotes', {
      companyId: v.companyId, issueDate: v.issueDate, validUntil: v.endDate, currency: v.currency, language: v.language,
      discountType: v.discountType, discountValue: v.discountValue, items: v.items, scope: v.scope,
      // Another client picked in the form is not this deal's any more.
      ...(deal && v.companyId === deal.companyId ? { dealId: deal.id } : {}),
    }),
    onSuccess: ({ id }) => {
      onClose();
      refreshFinance(qc);
      toast(t('common.saved'));
      navigate(quotePath(id));
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : t('common.saveFailed')),
  });
  return (
    <Dialog open={open} onClose={onClose} title={t('finance.newQuote')} width={560}>
      {open && (
        <DocumentForm
          kind="quote"
          mode="create"
          companies={companies}
          initial={deal ? {
            companyId: deal.companyId, currency: deal.currency,
            ...(Number(deal.amount) > 0 ? { items: [{ description: deal.title, quantity: 1, unitPrice: Number(deal.amount) }] } : {}),
          } : undefined}
          defaultCurrency={defaultCurrency}
          onSubmit={(v) => create.mutate(v)}
          onCancel={onClose}
          pending={create.isPending}
          submitLabel={t('finance.createDraft')}
        />
      )}
    </Dialog>
  );
}
