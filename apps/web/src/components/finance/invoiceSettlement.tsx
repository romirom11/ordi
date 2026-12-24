/**
 * What settles an invoice, on its page: the payments and credit notes with a
 * menu to correct or remove each, and the dialogs that record them. The
 * server decides what is allowed; the forms only say it before the request.
 */
import { useId, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Banknote, MoreHorizontal, Pencil, ReceiptText, Trash2 } from 'lucide-react';
import { equivalentAmount, settledAmount } from '@ordi/shared';
import { api, ApiError } from '../../lib/api';
import { refreshFinance } from '../../lib/financeCache';
import { extendDict, useT } from '../../lib/i18n';
import { toDayValue } from '../../lib/dates';
import { DateField } from '../DatePicker';
import { paymentCorrection } from './paymentCorrection';
import { ConfirmDialog, Dialog, DialogBody, DialogFooter, DropdownMenu, MenuItem, toast } from '../overlays';
import { Button, Card, IconButton, Input, Select, Textarea, fmtDate, fmtMoney } from '../ui';

extendDict({
  en: {
    'finance.settlement': 'Payments and credit notes',
    'finance.correctPayment': 'Correct payment',
    'finance.removePayment': 'Remove payment',
    'finance.removePaymentTitle': 'Remove the payment of {amount}?',
    'finance.removePaymentBody': 'The invoice will ask for this amount again. Do this only if the money never came.',
    'finance.removePaymentCanceledBody': 'The invoice stays canceled. Do this only if the money never came or was returned.',
    'finance.paymentCorrected': 'Payment corrected',
    'finance.paymentRemoved': 'Payment removed',
    'finance.addCreditNote': 'Credit note',
    'finance.creditNoteHint': 'Lowers what the client owes on this invoice. No money is returned.',
    'finance.creditNoteAdded': 'Credit note added',
    'finance.removeCreditNote': 'Remove credit note',
    'finance.removeCreditNoteTitle': 'Remove the credit note of {amount}?',
    'finance.removeCreditNoteBody': 'The invoice will ask for this amount again.',
    'finance.creditNoteRemoved': 'Credit note removed',
    'finance.reason': 'Reason',
    'finance.reasonPlaceholder': 'Discount agreed with the client',
    'finance.paymentNote': 'Note (optional)',
    'finance.leftToSettle': 'Up to {amount}',
    'finance.moreThanLeft': 'More than is left on the invoice: {amount}',
    'finance.rowActions': 'Actions for {name}',
    'finance.receivedAs': 'received {amount}',
  },
  uk: {
    'finance.settlement': 'Оплати і кредит-ноти',
    'finance.correctPayment': 'Виправити оплату',
    'finance.removePayment': 'Видалити оплату',
    'finance.removePaymentTitle': 'Видалити оплату {amount}?',
    'finance.removePaymentBody': 'Ця сума знову буде до сплати. Видаляйте, лише якщо гроші не надходили.',
    'finance.removePaymentCanceledBody': 'Рахунок залишиться скасованим. Видаляйте, лише якщо гроші не надходили або їх повернуто.',
    'finance.paymentCorrected': 'Оплату виправлено',
    'finance.paymentRemoved': 'Оплату видалено',
    'finance.addCreditNote': 'Кредит-нота',
    'finance.creditNoteHint': 'Зменшує суму, яку клієнт винен за цим рахунком. Гроші не повертаються.',
    'finance.creditNoteAdded': 'Кредит-ноту додано',
    'finance.removeCreditNote': 'Видалити кредит-ноту',
    'finance.removeCreditNoteTitle': 'Видалити кредит-ноту на {amount}?',
    'finance.removeCreditNoteBody': 'Ця сума знову буде до сплати.',
    'finance.creditNoteRemoved': 'Кредит-ноту видалено',
    'finance.reason': 'Причина',
    'finance.reasonPlaceholder': 'Знижка, узгоджена з клієнтом',
    'finance.paymentNote': 'Примітка (необов’язково)',
    'finance.leftToSettle': 'До {amount}',
    'finance.moreThanLeft': 'Більше, ніж залишилося за рахунком: {amount}',
    'finance.rowActions': 'Дії: {name}',
    'finance.receivedAs': 'отримано {amount}',
  },
});

export interface InvoicePayment {
  id: string; amount: number | string; date: string; method?: string | null; reference?: string | null; notes?: string | null;
  receivedAmount?: number | string | null; receivedCurrency?: string | null;
}
export interface InvoiceCreditNote { id: string; amount: number | string; date: string; reason: string }

/** What of an invoice its payments and credit notes need. */
export interface SettledInvoice {
  id: string; currency: string;
  /** Still owed, after payments and credit notes. */
  outstanding: number;
  /** Set when the client pays the equivalent in another currency, at this rate. */
  paymentCurrency?: string | null; exchangeRate?: number | string | null;
}

const cents = (n: number) => Math.round(n * 100) / 100;
const message = (e: unknown, fallback: string) => (e instanceof ApiError ? e.message : fallback);

/** Record a payment or, with `payment`, correct one. Mounted while open, so it starts from what it is given. */
export function PaymentDialog({ invoice, payment, onClose }: { invoice: SettledInvoice; payment?: InvoicePayment; onClose: () => void }) {
  const t = useT();
  const qc = useQueryClient();
  const uid = useId();
  const cur = invoice.currency;
  // A payment that came in another currency keeps it, also after the invoice moved to a different one.
  const payIn = payment?.receivedCurrency ?? (Number(invoice.exchangeRate) > 0 ? invoice.paymentCurrency : null) ?? null;
  const rate = payIn && payIn === invoice.paymentCurrency ? Number(invoice.exchangeRate) : 0;
  const left = cents(invoice.outstanding + Number(payment?.amount ?? 0));
  const [form, setForm] = useState(() => (payment ? {
    amount: String(Number(payment.amount)), received: payment.receivedAmount != null ? String(Number(payment.receivedAmount)) : '',
    date: payment.date, method: payment.method ?? 'bank', notes: payment.notes ?? '',
  } : {
    amount: String(left), received: rate ? String(equivalentAmount(left, rate) ?? '') : '', date: toDayValue(new Date()), method: 'bank', notes: '',
  }));
  const [opened] = useState(form);
  const amount = Number(form.amount);
  const tooMuch = cents(amount) > left && (!payment || form.amount !== opened.amount);
  const correction = paymentCorrection(opened, form, cur, payIn);

  const save = useMutation({
    mutationFn: () => {
      if (payment) return api.patch(`/payments/${payment.id}`, correction);
      return api.post(`/invoices/${invoice.id}/payments`, {
        amount, currency: cur, date: form.date, method: form.method, notes: form.notes.trim(),
        received: payIn && Number(form.received) > 0 ? { amount: Number(form.received), currency: payIn } : null,
      });
    },
    onSuccess: () => { onClose(); toast(t(payment ? 'finance.paymentCorrected' : 'finance.paymentRecorded')); refreshFinance(qc); },
    onError: (e) => toast.error(message(e, t(payment ? 'common.saveFailed' : 'finance.paymentFailed'))),
  });

  return (
    <Dialog open onClose={onClose} title={t(payment ? 'finance.correctPayment' : 'finance.recordPayment')} width={400}>
      <DialogBody onSubmit={(e) => {
        e.preventDefault();
        if (!(amount > 0) || tooMuch) return;
        if (payment && !Object.keys(correction).length) onClose();
        else save.mutate();
      }}>
        <div className="grid grid-cols-2 gap-3">
          {/* Paid as the equivalent: type what arrived, the invoice amount follows at the invoice's rate (and back). */}
          {payIn && (
            <div className="col-span-2 space-y-1">
              <label htmlFor={`${uid}-received`} className="text-xs font-medium text-muted-foreground">{t('finance.receivedIn').replace('{currency}', payIn)}</label>
              <Input
                id={`${uid}-received`} autoFocus type="number" min={0} step="0.01" value={form.received}
                onChange={(e) => {
                  const received = e.target.value;
                  setForm((f) => ({ ...f, received, ...(rate && Number(received) > 0 ? { amount: String(settledAmount(Number(received), rate, left)) } : {}) }));
                }}
              />
            </div>
          )}
          <div className="min-w-0 space-y-1">
            <label htmlFor={`${uid}-amount`} className="text-xs font-medium text-muted-foreground">{t('public.amount')}, {cur}</label>
            <Input
              id={`${uid}-amount`} autoFocus={!payIn} type="number" min={0} step="0.01" required value={form.amount} aria-invalid={tooMuch} aria-describedby={`${uid}-left`}
              onChange={(e) => {
                const value = e.target.value;
                setForm((f) => ({ ...f, amount: value, ...(rate && Number(value) > 0 ? { received: String(equivalentAmount(Number(value), rate) ?? '') } : {}) }));
              }}
            />
          </div>
          <div className="min-w-0 space-y-1">
            <label htmlFor={`${uid}-date`} className="text-xs font-medium text-muted-foreground">{t('common.date')}</label>
            <DateField id={`${uid}-date`} value={form.date} onChange={(v) => setForm((f) => ({ ...f, date: v ?? f.date }))} clearable={false} />
          </div>
          <Left id={`${uid}-left`} left={left} currency={cur} exceeded={tooMuch} />
          <div className="col-span-2 space-y-1">
            <label htmlFor={`${uid}-method`} className="text-xs font-medium text-muted-foreground">{t('finance.method')}</label>
            <Select id={`${uid}-method`} value={form.method} onChange={(e) => setForm((f) => ({ ...f, method: e.target.value }))} className="block w-full">
              {['bank', 'card', 'cash', 'other'].map((m) => <option key={m} value={m}>{t(`finance.method.${m}`)}</option>)}
            </Select>
          </div>
          <div className="col-span-2 space-y-1">
            <label htmlFor={`${uid}-notes`} className="text-xs font-medium text-muted-foreground">{t('finance.paymentNote')}</label>
            <Input id={`${uid}-notes`} value={form.notes} onChange={(e) => setForm((f) => ({ ...f, notes: e.target.value }))} />
          </div>
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" size="sm" disabled={save.isPending || !(amount > 0) || tooMuch}>{t('common.save')}</Button>
        </DialogFooter>
      </DialogBody>
    </Dialog>
  );
}

function Left({ id, left, currency, exceeded }: { id: string; left: number; currency: string; exceeded: boolean }) {
  const t = useT();
  return (
    <p id={id} role={exceeded ? 'alert' : undefined} className={exceeded ? 'col-span-2 text-xs text-destructive' : 'col-span-2 text-xs text-muted-foreground'}>
      {t(exceeded ? 'finance.moreThanLeft' : 'finance.leftToSettle').replace('{amount}', fmtMoney(left, currency))}
    </p>
  );
}

export function CreditNoteDialog({ invoice, onClose }: { invoice: SettledInvoice; onClose: () => void }) {
  const t = useT();
  const qc = useQueryClient();
  const uid = useId();
  const [form, setForm] = useState({ amount: '', date: toDayValue(new Date()), reason: '' });
  const amount = Number(form.amount);
  const tooMuch = cents(amount) > invoice.outstanding;
  const valid = amount > 0 && !tooMuch && !!form.reason.trim();
  const save = useMutation({
    mutationFn: () => api.post(`/invoices/${invoice.id}/credit-notes`, { amount, date: form.date, reason: form.reason.trim() }),
    onSuccess: () => { onClose(); toast(t('finance.creditNoteAdded')); refreshFinance(qc); },
    onError: (e) => toast.error(message(e, t('common.saveFailed'))),
  });
  return (
    <Dialog open onClose={onClose} title={t('finance.addCreditNote')} width={400}>
      <DialogBody onSubmit={(e) => { e.preventDefault(); if (valid) save.mutate(); }}>
        <p className="text-[13px] text-muted-foreground">{t('finance.creditNoteHint')}</p>
        <div className="grid grid-cols-2 gap-3">
          <div className="min-w-0 space-y-1">
            <label htmlFor={`${uid}-amount`} className="text-xs font-medium text-muted-foreground">{t('public.amount')}, {invoice.currency}</label>
            <Input id={`${uid}-amount`} autoFocus type="number" min={0} step="0.01" required value={form.amount} aria-invalid={tooMuch} aria-describedby={`${uid}-left`} onChange={(e) => setForm((f) => ({ ...f, amount: e.target.value }))} />
          </div>
          <div className="min-w-0 space-y-1">
            <label htmlFor={`${uid}-date`} className="text-xs font-medium text-muted-foreground">{t('common.date')}</label>
            <DateField id={`${uid}-date`} value={form.date} onChange={(v) => setForm((f) => ({ ...f, date: v ?? f.date }))} clearable={false} />
          </div>
          <Left id={`${uid}-left`} left={invoice.outstanding} currency={invoice.currency} exceeded={tooMuch} />
          <div className="col-span-2 space-y-1">
            <label htmlFor={`${uid}-reason`} className="text-xs font-medium text-muted-foreground">{t('finance.reason')}</label>
            <Textarea id={`${uid}-reason`} rows={2} required value={form.reason} placeholder={t('finance.reasonPlaceholder')} onChange={(e) => setForm((f) => ({ ...f, reason: e.target.value }))} className="w-full" />
          </div>
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" size="sm" disabled={save.isPending || !valid}>{t('common.save')}</Button>
        </DialogFooter>
      </DialogBody>
    </Dialog>
  );
}

type Removal = { kind: 'payment' | 'credit'; id: string; amount: number | string };

export function SettlementCard({ invoice, payments, creditNotes, editable, correctable }: {
  invoice: SettledInvoice; payments: InvoicePayment[]; creditNotes: InvoiceCreditNote[];
  /** The reader may record payments. */
  editable: boolean;
  /** A canceled invoice's payment can be removed, not corrected. */
  correctable: boolean;
}) {
  const t = useT();
  const qc = useQueryClient();
  const [correcting, setCorrecting] = useState<InvoicePayment | null>(null);
  // The last one asked about stays while its dialog fades out.
  const [removing, setRemoving] = useState<Removal | null>(null);
  const [confirming, setConfirming] = useState(false);
  const remove = useMutation({
    mutationFn: (r: Removal) => api.del(`/${r.kind === 'payment' ? 'payments' : 'credit-notes'}/${r.id}`),
    onSuccess: (_d, r) => { setConfirming(false); toast(t(r.kind === 'payment' ? 'finance.paymentRemoved' : 'finance.creditNoteRemoved')); refreshFinance(qc); },
    onError: (e) => toast.error(message(e, t('common.saveFailed'))),
  });
  const rows = [
    ...payments.map((p) => ({ kind: 'payment' as const, id: p.id, date: p.date, amount: p.amount, payment: p })),
    ...creditNotes.map((c) => ({ kind: 'credit' as const, id: c.id, date: c.date, amount: c.amount, note: c })),
  ].sort((a, b) => b.date.localeCompare(a.date));
  const of = (key: string, amount: number | string) => t(key).replace('{amount}', fmtMoney(amount, invoice.currency));

  return (
    <Card className="overflow-hidden">
      <div className="border-b border-border px-4 py-2.5 text-[13px] font-medium">{t('finance.settlement')}</div>
      {rows.length === 0 && <p className="px-4 py-5 text-[13px] text-muted-foreground">{t('finance.noPayments')}</p>}
      <ul className="divide-y divide-border">
        {rows.map((r) => {
          const name = r.kind === 'payment' ? t(`finance.method.${r.payment.method ?? 'bank'}`) : t('finance.addCreditNote');
          const detail = r.kind === 'payment'
            ? [r.payment.receivedCurrency && t('finance.receivedAs').replace('{amount}', fmtMoney(r.payment.receivedAmount ?? 0, r.payment.receivedCurrency)), r.payment.reference, r.payment.notes].filter(Boolean).join(' · ')
            : r.note.reason;
          return (
            <li key={r.id} className="flex items-center gap-3 px-4 py-2.5 text-[13px]">
              <span className={`grid h-6 w-6 shrink-0 place-items-center rounded-full ${r.kind === 'payment' ? 'bg-success/15 text-success' : 'bg-warning/15 text-warning'}`} aria-hidden>
                {r.kind === 'payment' ? <Banknote size={13} /> : <ReceiptText size={13} />}
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-baseline gap-x-2">
                  <span className="font-medium">{name}</span>
                  <span className="text-xs tabular-nums text-muted-foreground">{fmtDate(r.date)}</span>
                </div>
                {detail && <div className="break-words text-xs text-muted-foreground">{detail}</div>}
              </div>
              <span className="shrink-0 font-semibold tabular-nums">{fmtMoney(r.amount, invoice.currency)}</span>
              {editable && (correctable || r.kind === 'payment') && (
                <DropdownMenu align="end" trigger={<IconButton aria-label={t('finance.rowActions').replace('{name}', `${name}, ${fmtMoney(r.amount, invoice.currency)}`)}><MoreHorizontal size={15} /></IconButton>}>
                  {r.kind === 'payment' && correctable && <MenuItem icon={<Pencil size={14} />} onSelect={() => setCorrecting(r.payment)}>{t('finance.correctPayment')}</MenuItem>}
                  <MenuItem icon={<Trash2 size={14} />} danger onSelect={() => { setRemoving({ kind: r.kind, id: r.id, amount: r.amount }); setConfirming(true); }}>
                    {t(r.kind === 'payment' ? 'finance.removePayment' : 'finance.removeCreditNote')}
                  </MenuItem>
                </DropdownMenu>
              )}
            </li>
          );
        })}
      </ul>
      {correcting && <PaymentDialog invoice={invoice} payment={correcting} onClose={() => setCorrecting(null)} />}
      <ConfirmDialog
        open={confirming}
        onClose={() => setConfirming(false)}
        onConfirm={() => removing && remove.mutate(removing)}
        title={removing ? of(removing.kind === 'payment' ? 'finance.removePaymentTitle' : 'finance.removeCreditNoteTitle', removing.amount) : ''}
        body={t(removing?.kind === 'credit' ? 'finance.removeCreditNoteBody' : correctable ? 'finance.removePaymentBody' : 'finance.removePaymentCanceledBody')}
        confirmLabel={t(removing?.kind === 'credit' ? 'finance.removeCreditNote' : 'finance.removePayment')}
        danger
        pending={remove.isPending}
      />
    </Card>
  );
}
