/**
 * New and edit for a recurring invoice, and "Make recurring" on an invoice.
 * Auto-send emails a client for real, later and with nobody looking, so the
 * form says whom it writes to and when it cannot.
 */
import { useId, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Repeat } from 'lucide-react';
import { addMonthsIso, computeDocumentTotals, type RECURRING_FREQUENCIES } from '@ordi/shared';
import { api, ApiError } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { currencyOptions } from '../../lib/currency';
import { extendDict, useT } from '../../lib/i18n';
import { byName } from '../../lib/queries';
import { Link } from '../../lib/router';
import { DateField } from '../DatePicker';
import { Dialog, DialogBody, DialogFooter, toast } from '../overlays';
import { Button, Select, Spinner, Switch, fmtMoney } from '../ui';
import { useTaxRates, type FormCompany } from './DocumentForm';
import type { FormLine } from './documentItems';
import { LineItemsEditor, emptyLine } from './LineItemsEditor';
import { useDefaultCurrency } from './workspace';

extendDict({
  en: {
    'recurring.new': 'New recurring invoice',
    'recurring.edit': 'Edit recurring invoice',
    'recurring.make': 'Make recurring',
    'recurring.frequency': 'How often',
    'recurring.every.weekly': 'Every week',
    'recurring.every.monthly': 'Every month',
    'recurring.every.quarterly': 'Every quarter',
    'recurring.every.yearly': 'Every year',
    'recurring.next': 'Next invoice',
    'recurring.first': 'First invoice',
    'recurring.end': 'Last day (optional)',
    'recurring.noProject': 'No project',
    'recurring.hiddenProject': 'A project you cannot open',
    'recurring.taxMixed': 'Different per line',
    'recurring.terms': 'Each invoice is due {n} days after it is issued, by the client’s payment terms.',
    'recurring.soon': 'It will be made within a day.',
    'recurring.endBeforeNext': 'The last day is before the next invoice, so none would be made.',
    'recurring.autoSend': 'Email it to the client by itself',
    'recurring.draftHint': 'Each invoice is left as a draft for you to check and send.',
    'recurring.sendHint': 'Every time, ordi emails the invoice with its PDF to {to}. Nobody checks it first.',
    'recurring.noEmail': 'This client has no billing email, so nothing can be sent: the invoices will stay drafts.',
    'recurring.addEmail': 'Open the client',
    'recurring.noMail': 'Email is not set up in ordi, so nothing can be sent: the invoices will stay drafts.',
    'recurring.mailSettings': 'Open email settings',
    'recurring.needsSend': 'Turning this on takes the permission to send invoices.',
    'recurring.cannotSave': 'This one emails the client by itself, so changing it takes the permission to send invoices. You can turn that off or pause it.',
    'recurring.noDiscount': 'The discount of this invoice is not repeated. Lower the prices if it should stay.',
    'recurring.noEquivalent': 'The exchange rate of this invoice is not repeated.',
    'recurring.changed': 'It changed while this form was open, perhaps because an invoice was just made. Close the form and open it again.',
    'recurring.saved': 'Recurring invoice saved',
  },
  uk: {
    'recurring.new': 'Новий повторюваний рахунок',
    'recurring.edit': 'Редагувати повторюваний рахунок',
    'recurring.make': 'Зробити повторюваним',
    'recurring.frequency': 'Як часто',
    'recurring.every.weekly': 'Щотижня',
    'recurring.every.monthly': 'Щомісяця',
    'recurring.every.quarterly': 'Щокварталу',
    'recurring.every.yearly': 'Щороку',
    'recurring.next': 'Наступний рахунок',
    'recurring.first': 'Перший рахунок',
    'recurring.end': 'Останній день (необовʼязково)',
    'recurring.noProject': 'Без проєкту',
    'recurring.hiddenProject': 'Проєкт, до якого у вас немає доступу',
    'recurring.taxMixed': 'Різний у позиціях',
    'recurring.terms': 'Термін оплати кожного рахунку в днях: {n}, за умовами клієнта.',
    'recurring.soon': 'Його буде створено протягом доби.',
    'recurring.endBeforeNext': 'Останній день раніше за наступний рахунок, тож жодного не буде створено.',
    'recurring.autoSend': 'Надсилати клієнту автоматично',
    'recurring.draftHint': 'Кожен рахунок лишається чернеткою, щоб ви перевірили її та надіслали.',
    'recurring.sendHint': 'Щоразу ordi надсилає рахунок із PDF на {to}. Ніхто його перед тим не перевіряє.',
    'recurring.noEmail': 'У клієнта немає email для рахунків, тож надіслати їх не вийде: вони лишатимуться чернетками.',
    'recurring.addEmail': 'Відкрити клієнта',
    'recurring.noMail': 'Пошту в ordi не налаштовано, тож надіслати рахунки не вийде: вони лишатимуться чернетками.',
    'recurring.mailSettings': 'Відкрити налаштування пошти',
    'recurring.needsSend': 'Щоб увімкнути, потрібен дозвіл надсилати рахунки.',
    'recurring.cannotSave': 'Цей рахунок надсилається клієнту автоматично, тож для змін потрібен дозвіл надсилати рахунки. Ви можете вимкнути надсилання або призупинити його.',
    'recurring.noDiscount': 'Знижка цього рахунку не повторюється. Зменште ціни, якщо вона має лишитися.',
    'recurring.noEquivalent': 'Курс цього рахунку не повторюється.',
    'recurring.changed': 'Поки форма була відкрита, рахунок змінився: можливо, щойно створено черговий. Закрийте форму і відкрийте її знову.',
    'recurring.saved': 'Повторюваний рахунок збережено',
  },
});

export const FREQUENCIES = ['weekly', 'monthly', 'quarterly', 'yearly'] as const satisfies typeof RECURRING_FREQUENCIES;
export type Frequency = (typeof FREQUENCIES)[number];

interface TemplateLine { description: string; quantity: number; unitPrice: number; taxRateId?: string | null }
export interface RecurringInvoice {
  id: string; companyId: string; companyName: string; billingEmail: string | null; paymentTermsDays: number;
  projectId: string | null; projectName: string | null; projectDeleted: boolean;
  frequency: Frequency; nextIssueDate: string; endDate: string | null; itemsTemplate: TemplateLine[];
  currency: string; language: 'uk' | 'en'; autoSend: boolean; status: 'active' | 'paused' | 'ended'; version: number;
  total: number; lastInvoice: { id: string; number: string; status: string; issueDate: string } | null;
}
export interface RecurringInvoices { data: RecurringInvoice[]; mailConfigured: boolean }

export function useRecurringInvoices() {
  return useQuery({ queryKey: ['recurring-invoices'], queryFn: () => api.get<RecurringInvoices>('/recurring-invoices') });
}

/** What a new rule starts from: nothing, or the invoice it repeats. */
export interface RecurringStart {
  companyId?: string; companyName?: string; billingEmail?: string | null; projectId?: string | null; currency?: string; language?: string | null; issueDate?: string | null;
  items?: { description?: string | null; quantity?: number | string | null; unitPrice?: number | string | null; taxRateId?: string | null }[];
  discountType?: string | null; paymentCurrency?: string | null;
}

interface RecurringCompany extends FormCompany { billingEmail?: string | null; paymentTermsDays?: number }
interface PickerProject { id: string; name: string; companyId: string | null; status: string }

// UTC, as the job that makes the invoices counts its days.
const today = () => new Date().toISOString().slice(0, 10);

function step(date: string, frequency: Frequency): string {
  if (frequency !== 'weekly') return addMonthsIso(date, { monthly: 1, quarterly: 3, yearly: 12 }[frequency]);
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 7);
  return d.toISOString().slice(0, 10);
}

/** One step after the invoice being repeated, past today; without one, the first of next month. */
function firstDate(from: string | null | undefined, frequency: Frequency): string {
  if (!from) return `${addMonthsIso(`${today().slice(0, 8)}01`, 1)}`;
  let date = step(from, frequency);
  while (date <= today()) date = step(date, frequency);
  return date;
}

const MIXED = 'mixed';

export function RecurringInvoiceDialog({ rule, start, onClose }: { rule?: RecurringInvoice; start?: RecurringStart; onClose: () => void }) {
  const t = useT();
  return (
    <Dialog open onClose={onClose} title={rule ? t('recurring.edit') : t('recurring.new')} width={620}>
      <RecurringInvoiceForm rule={rule} start={start} onClose={onClose} />
    </Dialog>
  );
}

function RecurringInvoiceForm({ rule, start, onClose }: { rule?: RecurringInvoice; start?: RecurringStart; onClose: () => void }) {
  const t = useT();
  const can = useCan();
  const qc = useQueryClient();
  const uid = useId();
  const fid = (name: string) => `${uid}-${name}`;
  const defaultCurrency = useDefaultCurrency();
  const rates = useTaxRates().data?.data ?? [];
  const mailConfigured = useRecurringInvoices().data?.mailConfigured;
  // The default page is the 50 newest companies – a picker needs all of them.
  const companies = useQuery({ queryKey: ['companies', 'finance'], queryFn: () => api.get<{ data: RecurringCompany[] }>('/companies?limit=200') }).data?.data ?? [];
  const projects = useQuery({ queryKey: ['projects', 'with-client'], queryFn: () => api.get<{ data: PickerProject[] }>('/projects') }).data?.data ?? [];

  const from: RecurringStart = rule ? { ...rule, items: rule.itemsTemplate } : start ?? {};
  const [companyId, setCompanyId] = useState(from.companyId ?? '');
  const [projectId, setProjectId] = useState(from.projectId ?? '');
  const [frequency, setFrequency] = useState<Frequency>(rule?.frequency ?? 'monthly');
  /** Null until it is picked: the date then follows how often. */
  const [picked, setPicked] = useState<string | null>(rule?.nextIssueDate ?? null);
  const nextIssueDate = picked ?? firstDate(start?.issueDate, frequency);
  const [endDate, setEndDate] = useState(rule?.endDate ?? '');
  const [currency, setCurrency] = useState(from.currency ?? defaultCurrency);
  const [language, setLanguage] = useState<'uk' | 'en'>(from.language === 'uk' ? 'uk' : 'en');
  const [autoSend, setAutoSend] = useState(rule?.autoSend ?? false);
  const [items, setItems] = useState<FormLine[]>(from.items?.length
    ? from.items.map((l) => ({ description: l.description ?? '', quantity: String(Number(l.quantity ?? 1)), unitPrice: String(Number(l.unitPrice ?? 0)), taxRateId: l.taxRateId ?? null }))
    : [{ ...emptyLine }]);
  const [startedMixed] = useState(() => new Set(items.map((i) => i.taxRateId ?? '')).size > 1);
  const [tax, setTax] = useState(startedMixed ? MIXED : items[0]?.taxRateId ?? '');
  const taxOf = (line: FormLine) => (tax === MIXED ? line.taxRateId ?? null : tax || null);

  const client = companies.find((c) => c.id === companyId);
  // The rule or the invoice says it for a client the list above does not reach.
  const own = from.companyId === companyId ? from.billingEmail : undefined;
  const to = client?.billingEmail ?? own;
  const clientKnown = !!client || own !== undefined;
  const termsDays = client?.paymentTermsDays ?? rule?.paymentTermsDays;
  // The client's own projects and those nobody is a client of; the chosen one stays listed whatever it is.
  const choices = byName(projects.filter((p) => p.id === projectId || (companyId && (p.companyId === companyId || !p.companyId) && p.status !== 'archived')));

  const { total } = computeDocumentTotals({ items: items.map((l) => ({
    quantity: Number(l.quantity || 0), unitPrice: Number(l.unitPrice || 0), taxRatePercent: Number(rates.find((r) => r.id === taxOf(l))?.ratePercent ?? 0),
  })) });

  const endsBefore = !!endDate && endDate < nextIssueDate;
  const mayNotSave = autoSend && rule?.status !== 'paused' && !can('finance.send');
  const valid = !!companyId && !endsBefore && !mayNotSave && items.every((l) => l.description.trim());

  const pickCompany = (id: string) => {
    setCompanyId(id);
    setProjectId('');
    const c = companies.find((x) => x.id === id);
    if (c?.defaultCurrency) setCurrency(c.defaultCurrency);
  };

  const save = useMutation({
    mutationFn: () => {
      const body = {
        projectId: projectId || null, frequency, nextIssueDate, endDate: endDate || null, currency, language, autoSend,
        itemsTemplate: items.map((l) => ({ description: l.description.trim(), quantity: Number(l.quantity || 0), unitPrice: Number(l.unitPrice || 0), taxRateId: taxOf(l) })),
      };
      return rule
        // One that ended goes on: the form asks for a later last day before it saves.
        ? api.patch(`/recurring-invoices/${rule.id}`, { ...body, version: rule.version, ...(rule.status === 'ended' ? { status: 'active' } : {}) })
        : api.post('/recurring-invoices', { companyId, ...body });
    },
    onSuccess: () => { toast(t('recurring.saved')); void qc.invalidateQueries({ queryKey: ['recurring-invoices'] }); onClose(); },
    onError: () => { void qc.invalidateQueries({ queryKey: ['recurring-invoices'] }); },
  });
  const error = save.error instanceof ApiError ? (save.error.status === 409 ? t('recurring.changed') : save.error.message) : save.error ? t('common.saveFailed') : null;

  const label = 'text-xs font-medium text-muted-foreground';
  return (
    <DialogBody space="loose" onSubmit={(e) => { e.preventDefault(); if (valid && !save.isPending) save.mutate(); }}>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="min-w-0 space-y-1">
          <label htmlFor={fid('company')} className={label}>{t('public.client')}</label>
          <Select id={fid('company')} required disabled={!!rule} value={companyId} onChange={(e) => pickCompany(e.target.value)} className="block w-full">
            <option value="">{t('common.select')}</option>
            {!client && companyId && <option value={companyId}>{rule?.companyName ?? start?.companyName}</option>}
            {byName(companies).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Select>
        </div>
        <div className="min-w-0 space-y-1">
          <label htmlFor={fid('project')} className={label}>{t('time.groupProject')}</label>
          <Select id={fid('project')} value={projectId} onChange={(e) => setProjectId(e.target.value)} className="block w-full">
            <option value="">{t('recurring.noProject')}</option>
            {projectId && !choices.some((p) => p.id === projectId) && <option value={projectId}>{rule?.projectName ?? t('recurring.hiddenProject')}</option>}
            {choices.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </Select>
        </div>
        <div className="min-w-0 space-y-1">
          <label htmlFor={fid('frequency')} className={label}>{t('recurring.frequency')}</label>
          <Select id={fid('frequency')} value={frequency} onChange={(e) => setFrequency(e.target.value as Frequency)} className="block w-full">
            {FREQUENCIES.map((f) => <option key={f} value={f}>{t(`recurring.every.${f}`)}</option>)}
          </Select>
        </div>
        <div className="min-w-0 space-y-1">
          <label htmlFor={fid('next')} className={label}>{t(rule ? 'recurring.next' : 'recurring.first')}</label>
          <DateField id={fid('next')} value={nextIssueDate} onChange={(v) => v && setPicked(v)} min={today()} clearable={false} aria-describedby={nextIssueDate <= today() ? fid('soon') : undefined} />
          {nextIssueDate <= today() && <p id={fid('soon')} className="text-xs text-muted-foreground">{t('recurring.soon')}</p>}
        </div>
        <div className="min-w-0 space-y-1">
          <label htmlFor={fid('end')} className={label}>{t('recurring.end')}</label>
          <DateField id={fid('end')} value={endDate} onChange={(v) => setEndDate(v ?? '')} min={nextIssueDate} aria-describedby={endsBefore ? fid('ends') : undefined} />
          {endsBefore && <p id={fid('ends')} className="text-xs text-destructive">{t('recurring.endBeforeNext')}</p>}
        </div>
        <div className="min-w-0 space-y-1">
          <label htmlFor={fid('language')} className={label}>{t('finance.language')}</label>
          <Select id={fid('language')} value={language} onChange={(e) => setLanguage(e.target.value === 'uk' ? 'uk' : 'en')} className="block w-full">
            <option value="uk">{t('finance.lang.uk')}</option>
            <option value="en">{t('finance.lang.en')}</option>
          </Select>
        </div>
        <div className="min-w-0 space-y-1">
          <label htmlFor={fid('currency')} className={label}>{t('common.currency')}</label>
          <Select id={fid('currency')} value={currency} onChange={(e) => setCurrency(e.target.value)} className="block w-full">
            {currencyOptions(currency).map((c) => <option key={c} value={c}>{c}</option>)}
          </Select>
        </div>
        <div className="min-w-0 space-y-1">
          <label htmlFor={fid('tax')} className={label}>{t('finance.taxRate')}</label>
          <Select id={fid('tax')} value={tax} onChange={(e) => setTax(e.target.value)} className="block w-full">
            {startedMixed && <option value={MIXED}>{t('recurring.taxMixed')}</option>}
            <option value="">{t('finance.noTax')}</option>
            {rates.map((r) => <option key={r.id} value={r.id}>{r.name.includes(`${Number(r.ratePercent)}%`) ? r.name : `${r.name} ${Number(r.ratePercent)}%`}</option>)}
          </Select>
        </div>
      </div>

      <div className="space-y-2">
        <LineItemsEditor items={items} onChange={setItems} />
        {start?.discountType && start.discountType !== 'none' && <p className="text-xs text-warning">{t('recurring.noDiscount')}</p>}
        {start?.paymentCurrency && <p className="text-xs text-warning">{t('recurring.noEquivalent')}</p>}
      </div>

      <div className="rounded-lg border border-border bg-muted/30 px-3 py-2.5 text-[13px]">
        <div className="flex items-center justify-between gap-3">
          <span className="font-medium">{t('recurring.autoSend')}</span>
          <Switch checked={autoSend} onChange={setAutoSend} disabled={!autoSend && !can('finance.send')} label={t('recurring.autoSend')} />
        </div>
        <div className="mt-1 space-y-1.5 text-xs text-muted-foreground" aria-live="polite">
          {!autoSend ? <p>{t(can('finance.send') ? 'recurring.draftHint' : 'recurring.needsSend')}</p>
            : mayNotSave ? <Warning>{t('recurring.cannotSave')}</Warning>
              : <>
                {to && <p className="[overflow-wrap:anywhere]">{t('recurring.sendHint').replace('{to}', to)}</p>}
                {clientKnown && !to && <Warning>{t('recurring.noEmail')} <Link to={`/companies/${companyId}`} className="text-primary hover:underline">{t('recurring.addEmail')}</Link></Warning>}
                {mailConfigured === false && <Warning>{t('recurring.noMail')}{can('settings.manage') && <> <Link to="/settings/email" className="text-primary hover:underline">{t('recurring.mailSettings')}</Link></>}</Warning>}
              </>}
        </div>
      </div>

      <div className="space-y-1 border-t border-border pt-3 text-[13px]">
        <p className="flex flex-wrap gap-x-2 text-muted-foreground">{t('common.total')} <span className="font-semibold tabular-nums text-foreground">{fmtMoney(total, currency)}</span> {t(`recurring.every.${frequency}`).toLowerCase()}</p>
        {termsDays != null && <p className="text-xs text-muted-foreground">{t('recurring.terms').replace('{n}', String(termsDays))}</p>}
        {error && <p role="alert" className="text-destructive">{error}</p>}
      </div>
      <DialogFooter>
        <Button type="button" variant="ghost" size="sm" onClick={onClose}>{t('common.cancel')}</Button>
        <Button type="submit" size="sm" disabled={!valid || save.isPending}>{save.isPending && <Spinner />} {rule ? t('common.save') : t('common.create')}</Button>
      </DialogFooter>
    </DialogBody>
  );
}

function Warning({ children }: { children: React.ReactNode }) {
  return <p className="flex gap-1.5"><AlertTriangle size={13} className="mt-0.5 shrink-0 text-warning" aria-hidden /><span>{children}</span></p>;
}
