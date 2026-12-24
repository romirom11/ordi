/**
 * One form for an invoice or quote, used to create a draft and to edit an
 * existing document: dates (a due date is optional – without one the invoice
 * is never overdue and prints no deadline), currency, language, the tax rate
 * applied to every line, a discount, and the line items. An invoice also
 * names the account it is paid to and, when the client pays the equivalent in
 * another currency (a USD invoice paid in UAH), that currency and the rate
 * typed in for it, the project it bills and its category. What an invoice
 * asks for (items, currency, tax, discount) and its category lock once it has been sent (the API refuses changes): its receivable is
 * booked. Dates, wording and where it is paid stay editable.
 * It renders as the DialogBody of the dialog it opens in.
 */
import { useEffect, useId, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Plus, Trash2 } from 'lucide-react';
import { paymentAccountsOf, equivalentAmount } from '@ordi/shared';
import { api } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { Link } from '../../lib/router';
import { Button, Input, Select, Checkbox, fmtMoney } from '../ui';
import { DialogBody } from '../overlays';
import { TAX_PER_LINE, documentItems, sharedTax, type DocumentItem, type FormLine } from './documentItems';
import { useLedgerAccounts } from './ledger';
import { useWorkspaceSettings } from './workspace';
import { DateField } from '../DatePicker';
import { currencyOptions } from '../../lib/currency';
import { byName } from '../../lib/queries';
import { useT, extendDict } from '../../lib/i18n';

extendDict({
  en: {
    'finance.issueDate': 'Issue date',
    'finance.dueDateOptional': 'Due date (optional)',
    'finance.validUntilOptional': 'Valid until (optional)',
    'finance.language': 'Document language',
    'finance.taxRate': 'Tax',
    'finance.noTax': 'No tax',
    'finance.discount': 'Discount',
    'finance.discountNone': 'None',
    'finance.discountPercent': 'Percent',
    'finance.discountFixed': 'Fixed amount',
    'finance.itemsLocked': 'Line items, currency, discount and category are fixed once an invoice has been sent. Cancel and duplicate it to change them.',
    'finance.quoteItemsLocked': 'Line items, currency and discount are fixed once a quote has been sent. Make a new quote to change them.',
    'finance.editInvoice': 'Edit invoice',
    'finance.subtotal': 'Subtotal',
    'finance.taxAmount': 'Tax',
    'finance.saveChanges': 'Save changes',
    'finance.lang.uk': 'Ukrainian',
    'finance.lang.en': 'English',
    'finance.paymentAccount': 'Paid to',
    'finance.paymentAccountNone': 'No {currency} account yet – add one in Settings → Invoices.',
    'finance.paysEquivalent': 'Client pays the equivalent in another currency',
    'finance.paymentCurrency': 'Currency paid in',
    'finance.exchangeRate': 'Rate: {currency} for 1 {base}',
    'finance.clientPays': 'Client pays',
    'finance.project': 'Project (optional)',
    'finance.noProject': 'No project',
    'finance.taxPerLine': 'Different on each line',
    'finance.taxPerLineHint': 'Each line keeps its own tax. A new line has none.',
    'finance.hiddenProject': 'A project you cannot open',
  },
  uk: {
    'finance.issueDate': 'Дата виставлення',
    'finance.dueDateOptional': 'Термін оплати (необов’язково)',
    'finance.validUntilOptional': 'Дійсна до (необов’язково)',
    'finance.language': 'Мова документа',
    'finance.taxRate': 'Податок',
    'finance.noTax': 'Без податку',
    'finance.discount': 'Знижка',
    'finance.discountNone': 'Немає',
    'finance.discountPercent': 'Відсоток',
    'finance.discountFixed': 'Фіксована сума',
    'finance.itemsLocked': 'Позиції, валюта, знижка і категорія надісланого рахунку не змінюються. Скасуйте його і продублюйте, щоб змінити.',
    'finance.quoteItemsLocked': 'Позиції, валюта і знижка надісланої пропозиції не змінюються. Створіть нову пропозицію, щоб змінити.',
    'finance.editInvoice': 'Редагувати рахунок',
    'finance.subtotal': 'Проміжна сума',
    'finance.taxAmount': 'Податок',
    'finance.saveChanges': 'Зберегти зміни',
    'finance.lang.uk': 'Українська',
    'finance.lang.en': 'Англійська',
    'finance.paymentAccount': 'Рахунок для оплати',
    'finance.paymentAccountNone': 'Рахунку в {currency} ще немає – додайте його в Налаштування → Інвойси.',
    'finance.paysEquivalent': 'Клієнт платить еквівалент в іншій валюті',
    'finance.paymentCurrency': 'Валюта оплати',
    'finance.exchangeRate': 'Курс: {currency} за 1 {base}',
    'finance.clientPays': 'Клієнт сплачує',
    'finance.project': 'Проєкт (необов’язково)',
    'finance.taxPerLine': 'Різний у позиціях',
    'finance.taxPerLineHint': 'Кожна позиція зберігає свій податок. У нової його немає.',
    'finance.noProject': 'Без проєкту',
    'finance.hiddenProject': 'Проєкт, до якого у вас немає доступу',
  },
});

export interface TaxRate { id: string; name: string; ratePercent: number | string }
export interface FormCompany { id: string; name: string; defaultCurrency?: string | null }

export interface DocumentFormValues {
  companyId: string;
  /** Invoice only: whose work it bills, and the income account it counts under (null: the default one). */
  projectId: string | null;
  incomeAccountId: string | null;
  issueDate: string;
  /** Due date for an invoice, valid-until for a quote; null when left empty. */
  endDate: string | null;
  currency: string;
  language: 'uk' | 'en';
  discountType: 'none' | 'percent' | 'fixed';
  discountValue: number;
  /** Invoice only: the account it is paid to, and the equivalent currency and rate when the client pays in another one. */
  paymentAccountId: string | null;
  paymentCurrency: string | null;
  exchangeRate: number | null;
  items: DocumentItem[];
}

export interface DocumentFormInitial {
  companyId?: string | null;
  projectId?: string | null;
  /** Its name, for a project missing from the reader's list: closed, or another client's by now. */
  projectName?: string | null;
  incomeAccountId?: string | null;
  issueDate?: string | null;
  endDate?: string | null;
  currency?: string | null;
  language?: string | null;
  discountType?: string | null;
  discountValue?: number | string | null;
  paymentAccountId?: string | null;
  paymentCurrency?: string | null;
  exchangeRate?: number | string | null;
  items?: { id?: string; description?: string | null; quantity?: number | string | null; unitPrice?: number | string | null; taxRateId?: string | null }[];
}

/** The system income account ("Client billing"): what an invoice counts under unless another is chosen. */
const DEFAULT_INCOME_CODE = '4000';

const emptyLine: FormLine = { description: '', quantity: '1', unitPrice: '', taxRateId: null };

function todayIso(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function useTaxRates() {
  return useQuery({ queryKey: ['taxRates'], queryFn: () => api.get<{ data: TaxRate[] }>('/tax-rates'), staleTime: 60_000 });
}

interface FormProject { id: string; name: string; companyId?: string | null; projectTypeId?: string | null }

/** The projects an invoice can be for: those whose type bills a client. The server refuses any other. */
function useBillableProjects(enabled: boolean): FormProject[] {
  const can = useCan();
  const on = enabled && can('projects.read');
  const projects = useQuery({ queryKey: ['projects', 'invoice-form'], queryFn: () => api.get<{ data: FormProject[] }>('/projects').then((r) => r.data), enabled: on });
  const types = useQuery({ queryKey: ['project-types'], queryFn: () => api.get<{ data: { id: string; revenueSource?: string }[] }>('/project-types').then((r) => r.data), enabled: on });
  return useMemo(() => {
    const billing = new Set((types.data ?? []).filter((x) => x.revenueSource === 'client_billing').map((x) => x.id));
    return (projects.data ?? []).filter((p) => !!p.projectTypeId && billing.has(p.projectTypeId));
  }, [projects.data, types.data]);
}

export function DocumentForm({ kind, mode, companies, initial, defaultCurrency, itemsEditable = true, onSubmit, onCancel, pending, submitLabel }: {
  kind: 'invoice' | 'quote';
  mode: 'create' | 'edit';
  /** Needed in create mode; an edit keeps the document's company. */
  companies?: FormCompany[];
  initial?: DocumentFormInitial;
  defaultCurrency?: string;
  itemsEditable?: boolean;
  /** `itemsChanged`: a line, or the tax on them, is not what the form opened with. */
  onSubmit: (values: DocumentFormValues, meta: { itemsChanged: boolean }) => void;
  onCancel?: () => void;
  pending: boolean;
  submitLabel: string;
}) {
  const t = useT();
  const uid = useId();
  const fid = (name: string) => `${uid}-${name}`;
  const taxRates = useTaxRates();
  const rates = taxRates.data?.data ?? [];

  const [companyId, setCompanyId] = useState(initial?.companyId ?? '');
  const [issueDate, setIssueDate] = useState(initial?.issueDate ?? todayIso());
  const [endDate, setEndDate] = useState<string>(initial?.endDate ?? '');
  const [currency, setCurrency] = useState(initial?.currency ?? defaultCurrency ?? 'USD');
  const [language, setLanguage] = useState<'uk' | 'en'>(initial?.language === 'uk' ? 'uk' : 'en');
  const [discountType, setDiscountType] = useState<'none' | 'percent' | 'fixed'>(
    initial?.discountType === 'percent' || initial?.discountType === 'fixed' ? initial.discountType : 'none',
  );
  const [discountValue, setDiscountValue] = useState(initial?.discountValue != null && Number(initial.discountValue) > 0 ? String(Number(initial.discountValue)) : '');
  const [items, setItems] = useState<FormLine[]>(
    initial?.items?.length
      ? initial.items.map((it) => ({ id: it.id, description: it.description ?? '', quantity: String(Number(it.quantity ?? 1)), unitPrice: String(Number(it.unitPrice ?? 0)), taxRateId: it.taxRateId ?? null }))
      : [{ ...emptyLine }],
  );
  const [opened] = useState(() => ({ items, tax: sharedTax(items) }));
  const [taxRateId, setTaxRateId] = useState<string>(opened.tax);

  // Where an invoice is paid: an account in the currency the client pays in,
  // which is the invoice's own unless they pay the equivalent in another.
  const ws = useWorkspaceSettings();
  const accounts = paymentAccountsOf(ws.data?.invoiceSettings);
  const [paymentAccountId, setPaymentAccountId] = useState(initial?.paymentAccountId ?? '');
  const [paysEquivalent, setPaysEquivalent] = useState(!!initial?.paymentCurrency);
  const [paymentCurrency, setPaymentCurrency] = useState(initial?.paymentCurrency ?? '');
  const [exchangeRate, setExchangeRate] = useState(initial?.exchangeRate != null ? String(Number(initial.exchangeRate)) : '');
  const payCurrency = paysEquivalent && paymentCurrency ? paymentCurrency : currency;
  const payAccounts = accounts.filter((a) => a.currency === payCurrency);

  // The account follows the currency paid in: the first one in it, unless the
  // one already chosen takes that currency too.
  useEffect(() => {
    if (kind !== 'invoice' || !ws.data) return;
    if (!payAccounts.some((a) => a.id === paymentAccountId)) setPaymentAccountId(payAccounts[0]?.id ?? '');
  }, [kind, ws.data, payCurrency, paymentAccountId, payAccounts]);

  const togglePaysEquivalent = (on: boolean) => {
    setPaysEquivalent(on);
    if (on && (!paymentCurrency || paymentCurrency === currency)) {
      const home = ws.data?.defaultCurrency;
      setPaymentCurrency(
        home && home !== currency ? home
          : accounts.find((a) => a.currency !== currency)?.currency ?? (currency === 'UAH' ? 'USD' : 'UAH'),
      );
    }
  };

  // A new invoice follows the company's own currency once one is picked.
  useEffect(() => {
    if (mode !== 'create' || !companyId) return;
    const c = companies?.find((x) => x.id === companyId);
    if (c?.defaultCurrency) setCurrency(c.defaultCurrency);
  }, [companyId, companies, mode]);

  const [projectId, setProjectId] = useState(initial?.projectId ?? '');
  const projects = useBillableProjects(kind === 'invoice');
  const clientProjects = projects.filter((p) => !p.companyId || p.companyId === companyId);
  const [incomeAccountId, setIncomeAccountId] = useState(initial?.incomeAccountId ?? '');
  const ledgerAccounts = useLedgerAccounts(kind === 'invoice').data ?? [];
  const categories = ledgerAccounts.filter((a) => a.type === 'revenue' && (!a.archived || a.id === initial?.incomeAccountId));
  const pickCompany = (id: string) => {
    setCompanyId(id);
    // A project of the client chosen before is not this one's.
    if (projects.find((p) => p.id === projectId)?.companyId) setProjectId('');
  };

  const setItem = (idx: number, patch: Partial<FormLine>) => setItems((arr) => arr.map((it, i) => (i === idx ? { ...it, ...patch } : it)));

  const subtotal = items.reduce((a, it) => a + Number(it.quantity || 0) * Number(it.unitPrice || 0), 0);
  const discount = discountType === 'percent' ? subtotal * (Number(discountValue || 0) / 100) : discountType === 'fixed' ? Number(discountValue || 0) : 0;
  const taxable = Math.max(0, subtotal - discount);
  const pctOf = (rateId: string | null) => Number(rates.find((r) => r.id === rateId)?.ratePercent ?? 0);
  // The discount is spread over the lines, so each is taxed at its own rate on what is left of it.
  const tax = subtotal > 0 ? documentItems(items, taxRateId).reduce((sum, it) => (
    sum + it.quantity * it.unitPrice * (taxable / subtotal) * pctOf(it.taxRateId) / 100
  ), 0) : 0;
  const total = taxable + tax;

  const equivalentOn = kind === 'invoice' && paysEquivalent;
  const rateValue = Number(exchangeRate);
  const equivalentValid = !equivalentOn || (!!paymentCurrency && paymentCurrency !== currency && rateValue > 0);
  const equivalentTotal = equivalentOn && equivalentValid ? equivalentAmount(total, rateValue) : null;

  const valid = (mode === 'edit' || !!companyId) && !!issueDate && items.every((it) => it.description.trim()) && equivalentValid;

  return (
    <DialogBody
      space="loose"
      onSubmit={(e) => {
        e.preventDefault();
        if (!valid) return;
        const documentLines = documentItems(items, taxRateId);
        onSubmit({
          companyId,
          projectId: projectId || null,
          incomeAccountId: incomeAccountId || null,
          issueDate,
          endDate: endDate || null,
          currency,
          language,
          discountType,
          discountValue: discountType === 'none' ? 0 : Number(discountValue || 0),
          paymentAccountId: kind === 'invoice' ? paymentAccountId || null : null,
          paymentCurrency: equivalentOn ? paymentCurrency : null,
          exchangeRate: equivalentOn ? rateValue : null,
          items: documentLines,
        }, { itemsChanged: JSON.stringify(documentLines) !== JSON.stringify(documentItems(opened.items, opened.tax)) });
      }}
    >
      {mode === 'create' && (
        <div className="space-y-1">
          <label htmlFor={fid('company')} className="text-xs font-medium text-muted-foreground">{t('common.company')}</label>
          <Select id={fid('company')} name="companyId" required value={companyId} onChange={(e) => pickCompany(e.target.value)} className="block w-full">
            <option value="">{t('common.select')}</option>
            {byName(companies ?? []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Select>
        </div>
      )}

      {kind === 'invoice' && (projects.length > 0 || !!initial?.projectId || categories.length > 0) && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {(projects.length > 0 || !!initial?.projectId) && (
            <div className="min-w-0 space-y-1">
              <label htmlFor={fid('project')} className="text-xs font-medium text-muted-foreground">{t('finance.project')}</label>
              <Select id={fid('project')} name="projectId" value={projectId} onChange={(e) => setProjectId(e.target.value)} className="block w-full">
                <option value="">{t('finance.noProject')}</option>
                {initial?.projectId && !clientProjects.some((p) => p.id === initial.projectId) && (
                  <option value={initial.projectId}>{initial.projectName ?? t('finance.hiddenProject')}</option>
                )}
                {byName(clientProjects).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </Select>
            </div>
          )}
          {categories.length > 0 && (
            <div className="min-w-0 space-y-1">
              <label htmlFor={fid('category')} className="text-xs font-medium text-muted-foreground">{t('finance.category')}</label>
              <Select id={fid('category')} name="incomeAccountId" value={incomeAccountId || categories.find((a) => a.code === DEFAULT_INCOME_CODE)?.id} onChange={(e) => setIncomeAccountId(e.target.value)} className="block w-full" disabled={!itemsEditable}>
                {categories.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
              </Select>
            </div>
          )}
        </div>
      )}

      {/* One column on a phone-width dialog, two from sm up. */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="min-w-0 space-y-1">
          <label htmlFor={fid('issueDate')} className="text-xs font-medium text-muted-foreground">{t('finance.issueDate')}</label>
          <DateField id={fid('issueDate')} name="issueDate" value={issueDate} onChange={(v) => setIssueDate(v ?? todayIso())} clearable={false} required />
        </div>
        <div className="min-w-0 space-y-1">
          <label htmlFor={fid('endDate')} className="text-xs font-medium text-muted-foreground">{kind === 'invoice' ? t('finance.dueDateOptional') : t('finance.validUntilOptional')}</label>
          <DateField id={fid('endDate')} name={kind === 'invoice' ? 'dueDate' : 'validUntil'} value={endDate} onChange={(v) => setEndDate(v ?? '')} min={issueDate} />
        </div>
        <div className="min-w-0 space-y-1">
          <label htmlFor={fid('currency')} className="text-xs font-medium text-muted-foreground">{t('common.currency')}</label>
          <Select id={fid('currency')} name="currency" value={currency} onChange={(e) => setCurrency(e.target.value)} className="block w-full" disabled={!itemsEditable}>
            {currencyOptions(currency).map((cur) => <option key={cur} value={cur}>{cur}</option>)}
          </Select>
        </div>
        <div className="min-w-0 space-y-1">
          <label htmlFor={fid('language')} className="text-xs font-medium text-muted-foreground">{t('finance.language')}</label>
          <Select id={fid('language')} name="language" value={language} onChange={(e) => setLanguage(e.target.value === 'uk' ? 'uk' : 'en')} className="block w-full">
            <option value="uk">{t('finance.lang.uk')}</option>
            <option value="en">{t('finance.lang.en')}</option>
          </Select>
        </div>
        <div className="min-w-0 space-y-1">
          <label htmlFor={fid('tax')} className="text-xs font-medium text-muted-foreground">{t('finance.taxRate')}</label>
          <Select id={fid('tax')} name="taxRateId" value={taxRateId} onChange={(e) => setTaxRateId(e.target.value)} className="block w-full" disabled={!itemsEditable} aria-describedby={taxRateId === TAX_PER_LINE ? fid('taxHint') : undefined}>
            {opened.tax === TAX_PER_LINE && <option value={TAX_PER_LINE}>{t('finance.taxPerLine')}</option>}
            <option value="">{t('finance.noTax')}</option>
            {rates.map((r) => <option key={r.id} value={r.id}>{r.name.includes(`${Number(r.ratePercent)}%`) ? r.name : `${r.name} ${Number(r.ratePercent)}%`}</option>)}
          </Select>
          {taxRateId === TAX_PER_LINE && <p id={fid('taxHint')} className="text-xs text-muted-foreground">{t('finance.taxPerLineHint')}</p>}
        </div>
        <div className="min-w-0 space-y-1">
          <label htmlFor={fid('discountType')} className="text-xs font-medium text-muted-foreground">{t('finance.discount')}</label>
          {/* The type select keeps room for its longest option ("Fixed amount")
            * and the amount takes what is left; when the column cannot hold
            * both they wrap instead of squeezing the select to its arrow. */}
          <div className="flex flex-wrap gap-2">
            <Select id={fid('discountType')} name="discountType" value={discountType} onChange={(e) => setDiscountType(e.target.value as 'none' | 'percent' | 'fixed')} className="block min-w-[8.5rem] flex-[1_1_8.5rem]" disabled={!itemsEditable}>
              <option value="none">{t('finance.discountNone')}</option>
              <option value="percent">{t('finance.discountPercent')}</option>
              <option value="fixed">{t('finance.discountFixed')}</option>
            </Select>
            {discountType !== 'none' && (
              <Input
                id={fid('discountValue')}
                name="discountValue"
                type="number" min={0} step="0.01"
                value={discountValue}
                onChange={(e) => setDiscountValue(e.target.value)}
                aria-label={`${t('finance.discount')}, ${discountType === 'percent' ? '%' : currency}`}
                className="min-w-[5rem] flex-[1_1_5rem]"
                disabled={!itemsEditable}
                placeholder={discountType === 'percent' ? '%' : currency}
              />
            )}
          </div>
        </div>
      </div>

      {kind === 'invoice' && (
        <div className="space-y-3 rounded-md border border-border p-3">
          <label className="flex items-center gap-2 text-[13px]">
            <Checkbox checked={paysEquivalent} onChange={togglePaysEquivalent} />
            {t('finance.paysEquivalent')}
          </label>
          {paysEquivalent && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="min-w-0 space-y-1">
                <label htmlFor={fid('paymentCurrency')} className="text-xs font-medium text-muted-foreground">{t('finance.paymentCurrency')}</label>
                <Select id={fid('paymentCurrency')} name="paymentCurrency" value={paymentCurrency} onChange={(e) => setPaymentCurrency(e.target.value)} className="block w-full">
                  {currencyOptions(paymentCurrency).filter((c) => c !== currency).map((cur) => <option key={cur} value={cur}>{cur}</option>)}
                </Select>
              </div>
              <div className="min-w-0 space-y-1">
                <label htmlFor={fid('exchangeRate')} className="text-xs font-medium text-muted-foreground">
                  {t('finance.exchangeRate').replace('{currency}', paymentCurrency || '…').replace('{base}', currency)}
                </label>
                <Input
                  id={fid('exchangeRate')} name="exchangeRate" type="number" min={0} step="any" required
                  value={exchangeRate} onChange={(e) => setExchangeRate(e.target.value)}
                  placeholder="41.25" className="block w-full"
                />
              </div>
            </div>
          )}
          {accounts.length > 0 && (
            <div className="min-w-0 space-y-1">
              <label htmlFor={fid('paymentAccount')} className="text-xs font-medium text-muted-foreground">{t('finance.paymentAccount')}</label>
              {payAccounts.length ? (
                <Select id={fid('paymentAccount')} name="paymentAccountId" value={paymentAccountId} onChange={(e) => setPaymentAccountId(e.target.value)} className="block w-full">
                  {payAccounts.map((a) => <option key={a.id} value={a.id}>{a.name.trim() || a.details.split('\n')[0]} · {a.currency}</option>)}
                </Select>
              ) : (
                <p className="text-xs text-warning">
                  <Link to="/settings/invoices" className="hover:underline">{t('finance.paymentAccountNone').replace('{currency}', payCurrency)}</Link>
                </p>
              )}
            </div>
          )}
        </div>
      )}

      <fieldset className="min-w-0 space-y-2">
        <legend className="sr-only">{t('finance.lineItems', 'Line items')}</legend>
        {!itemsEditable && <p className="text-xs text-muted-foreground">{t(kind === 'invoice' ? 'finance.itemsLocked' : 'finance.quoteItemsLocked')}</p>}
        {/* Column headings stay on screen once the fields hold values (a
          * placeholder does not). On a narrow dialog each line stacks and the
          * headings move onto the fields themselves. */}
        <div aria-hidden className="hidden grid-cols-[minmax(0,1fr)_4.5rem_6.5rem_1.75rem] gap-2 text-[11px] font-medium text-muted-foreground sm:grid">
          <span>{t('public.description')}</span>
          <span>{t('public.qty')}</span>
          <span>{t('finance.unitPrice')}</span>
          <span />
        </div>
        {items.map((it, i) => {
          const n = i + 1;
          const lineSuffix = <span className="sr-only">, {t('finance.lineN', 'line {n}').replace('{n}', String(n))}</span>;
          const labelClass = 'text-[11px] font-medium text-muted-foreground sm:sr-only';
          return (
            <div key={i} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_1.75rem] items-end gap-2 sm:grid-cols-[minmax(0,1fr)_4.5rem_6.5rem_1.75rem]">
              <div className="col-span-3 min-w-0 space-y-0.5 sm:col-span-1">
                <label htmlFor={fid(`line${n}-description`)} className={labelClass}>{t('public.description')}{lineSuffix}</label>
                <Input id={fid(`line${n}-description`)} name={`items.${i}.description`} required placeholder={t('public.description')} value={it.description} onChange={(e) => setItem(i, { description: e.target.value })} disabled={!itemsEditable} />
              </div>
              <div className="min-w-0 space-y-0.5">
                <label htmlFor={fid(`line${n}-quantity`)} className={labelClass}>{t('public.qty')}{lineSuffix}</label>
                <Input id={fid(`line${n}-quantity`)} name={`items.${i}.quantity`} type="number" min={0} step="0.01" placeholder={t('public.qty')} value={it.quantity} onChange={(e) => setItem(i, { quantity: e.target.value })} disabled={!itemsEditable} />
              </div>
              <div className="min-w-0 space-y-0.5">
                <label htmlFor={fid(`line${n}-unitPrice`)} className={labelClass}>{t('finance.unitPrice')}{lineSuffix}</label>
                <Input id={fid(`line${n}-unitPrice`)} name={`items.${i}.unitPrice`} type="number" min={0} step="0.01" placeholder={t('public.price')} value={it.unitPrice} onChange={(e) => setItem(i, { unitPrice: e.target.value })} disabled={!itemsEditable} />
              </div>
              {itemsEditable ? (
                <button type="button" className="grid h-8 w-7 place-items-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-destructive disabled:opacity-40" onClick={() => setItems((arr) => arr.filter((_, j) => j !== i))} disabled={items.length === 1} aria-label={t('finance.deleteLineN', 'Delete line {n}').replace('{n}', String(n))}>
                  <Trash2 size={14} />
                </button>
              ) : <span />}
            </div>
          );
        })}
        {itemsEditable && (
          <Button type="button" variant="outline" size="sm" onClick={() => setItems((arr) => [...arr, { ...emptyLine }])}><Plus size={13} /> {t('finance.addLine')}</Button>
        )}
      </fieldset>

      <div className="flex flex-wrap items-end justify-between gap-4 border-t border-border pt-3">
        <dl className="space-y-0.5 text-[13px] text-muted-foreground">
          {(discount > 0 || tax > 0) && <div className="flex gap-3"><dt>{t('finance.subtotal')}</dt><dd className="tabular-nums">{fmtMoney(subtotal, currency)}</dd></div>}
          {discount > 0 && <div className="flex gap-3"><dt>{t('finance.discount')}</dt><dd className="tabular-nums">-{fmtMoney(discount, currency)}</dd></div>}
          {tax > 0 && <div className="flex gap-3"><dt>{t('finance.taxAmount')}{taxRateId !== TAX_PER_LINE && ` (${pctOf(taxRateId)}%)`}</dt><dd className="tabular-nums">{fmtMoney(tax, currency)}</dd></div>}
          <div className="flex gap-3"><dt>{t('common.total')}</dt><dd className="font-semibold tabular-nums text-foreground">{fmtMoney(total, currency)}</dd></div>
          {equivalentTotal != null && <div className="flex gap-3"><dt>{t('finance.clientPays')}</dt><dd className="font-semibold tabular-nums text-foreground">{fmtMoney(equivalentTotal, paymentCurrency)}</dd></div>}
        </dl>
        <div className="ml-auto flex gap-2">
          {onCancel && <Button type="button" variant="ghost" size="sm" onClick={onCancel}>{t('common.cancel')}</Button>}
          <Button type="submit" size="sm" disabled={pending || !valid}>{submitLabel}</Button>
        </div>
      </div>
    </DialogBody>
  );
}
