/**
 * One dialog for a new expense and for correcting one. A project brings its
 * client along; the category picker adds a missing category for those who may
 * (finance.settings). An edit sends only what changed, so a project the
 * person cannot open stays on the expense, unnamed.
 */
import { useId, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { api, ApiError, getAllPages } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { currencyOptions } from '../../lib/currency';
import { toDayValue } from '../../lib/dates';
import { useT, extendDict } from '../../lib/i18n';
import { byName } from '../../lib/queries';
import { DateField } from '../DatePicker';
import { Dialog, DialogBody, DialogFooter, MenuItem, toast } from '../overlays';
import { SearchSelect, type SearchSelectOption } from '../SearchSelect';
import { Button, Input, Select, Spinner } from '../ui';
import { useExpenseCategories } from './expenseCategories';
import { clientForProject } from './expenseClient';
import { useDefaultCurrency } from './workspace';

extendDict({
  en: {
    'expenses.new': 'New expense',
    'expenses.edit': 'Edit expense',
    'expenses.client': 'Client',
    'expenses.noCategory': 'No category',
    'expenses.noProject': 'No project',
    'expenses.noClient': 'No client',
    'expenses.hiddenProject': 'Project you cannot open',
    'expenses.newCategory': 'New category',
    'expenses.categoryName': 'Category name',
    'expenses.amountRequired': 'Enter an amount above zero',
    'expenses.descriptionPlaceholder': 'What was bought',
    'expenses.payrollCategory': 'This category is for payroll. You have no access to costs, so you will not see this expense once it is saved.',
  },
  uk: {
    'expenses.new': 'Нова витрата',
    'expenses.edit': 'Редагувати витрату',
    'expenses.client': 'Клієнт',
    'expenses.noCategory': 'Без категорії',
    'expenses.noProject': 'Без проєкту',
    'expenses.noClient': 'Без клієнта',
    'expenses.hiddenProject': 'Проєкт без доступу',
    'expenses.newCategory': 'Нова категорія',
    'expenses.categoryName': 'Назва категорії',
    'expenses.amountRequired': 'Введіть суму, більшу за нуль',
    'expenses.descriptionPlaceholder': 'Що купили',
    'expenses.payrollCategory': 'Це категорія для зарплат. У вас немає доступу до собівартості, тож після збереження ви не побачите цієї витрати.',
  },
});

export interface Expense {
  id: string; description: string; amount: string; currency: string; date: string;
  categoryId: string | null; categoryName: string | null;
  projectId: string | null; projectName: string | null;
  companyId: string | null; companyName: string | null;
}

export interface ExpenseProject { id: string; name: string; key?: string | null; companyId?: string | null }

/** Every project the person can open, whatever its status: costs also come in after the work is done. */
export function useExpenseProjects() {
  return useQuery({
    queryKey: ['projects', 'expenses'],
    queryFn: () => api.get<{ data: ExpenseProject[] }>('/projects').then((r) => r.data),
    staleTime: 5 * 60_000,
  });
}

const options = (none: string, rows: { id: string; name: string; key?: string | null }[]): SearchSelectOption[] => [
  { value: '', label: none },
  ...byName(rows).map((r) => ({ value: r.id, label: r.name, ...(r.key ? { hint: r.key } : {}) })),
];

/** The list, with what the expense names already even when the person's own list does not have it. */
const withCurrent = <T extends { id: string; name: string }>(rows: T[] | undefined, id: string | null | undefined, name: string): (T | { id: string; name: string })[] =>
  (!id || rows?.some((r) => r.id === id) ? rows ?? [] : [...(rows ?? []), { id, name }]);

function Field({ label, htmlFor, children }: { label: string; htmlFor?: string; children: ReactNode }) {
  return (
    <div className="min-w-0 space-y-1">
      <label htmlFor={htmlFor} className="text-xs font-medium text-muted-foreground">{label}</label>
      {children}
    </div>
  );
}

function Picker({ label, value, options: list, onChange, footer }: {
  label: string; value: string; options: SearchSelectOption[]; onChange: (v: string) => void; footer?: ReactNode;
}) {
  const current = list.find((o) => o.value === value)?.label;
  return (
    <Field label={label}>
      <SearchSelect className="w-full" value={value} options={list} onChange={onChange} footer={footer} ariaLabel={current ? `${label}: ${current}` : label} />
    </Field>
  );
}

function CategoryPicker({ value, current, onChange, name, setName }: {
  value: string; current?: Expense; onChange: (id: string) => void;
  /** The new category being typed, kept until it exists and is picked; null when none is. */
  name: string | null; setName: (name: string | null) => void;
}) {
  const t = useT();
  const can = useCan();
  const qc = useQueryClient();
  const categories = useExpenseCategories().data?.data;
  const create = useMutation({
    mutationFn: (wanted: string) => api.post<{ id: string }>('/expense-categories', { name: wanted }),
    onSuccess: async ({ id }) => { await qc.invalidateQueries({ queryKey: ['expense-categories'] }); onChange(id); setName(null); },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : t('common.saveFailed')),
  });
  const add = () => {
    const wanted = (name ?? '').trim();
    if (!wanted || create.isPending) return;
    const known = categories?.find((c) => c.name.trim().toLowerCase() === wanted.toLowerCase());
    if (known) { onChange(known.id); setName(null); } else create.mutate(wanted);
  };
  // Enter and Escape belong to this field while it is open, not to the dialog around it.
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Enter') { e.preventDefault(); add(); }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); if (!create.isPending) setName(null); }
  };
  if (name === null) {
    const vanishes = !can('finance.read_costs') && categories?.find((c) => c.id === value)?.payroll;
    return (
      <div className="space-y-1">
        <Picker
          label={t('finance.category')} value={value} onChange={onChange}
          options={options(t('expenses.noCategory'), withCurrent(categories, current?.categoryId, current?.categoryName ?? ''))}
          footer={can('finance.settings') ? <MenuItem icon={<Plus size={14} />} onSelect={() => setName('')}>{t('expenses.newCategory')}</MenuItem> : undefined}
        />
        {vanishes && <p role="status" className="text-xs text-muted-foreground">{t('expenses.payrollCategory')}</p>}
      </div>
    );
  }
  return (
    <Field label={t('expenses.newCategory')}>
      <div className="flex items-center gap-1.5">
        <Input autoFocus readOnly={create.isPending} value={name} onChange={(e) => setName(e.target.value)} onKeyDown={onKeyDown} placeholder={t('expenses.categoryName')} aria-label={t('expenses.categoryName')} className="min-w-0 flex-1" />
        <Button type="button" size="sm" variant="outline" onClick={add} disabled={!name.trim() || create.isPending}>{create.isPending ? <Spinner /> : t('common.add')}</Button>
        <Button type="button" size="sm" variant="ghost" onClick={() => setName(null)} disabled={create.isPending}>{t('common.cancel')}</Button>
      </div>
    </Field>
  );
}

export function ExpenseDialog({ expense, onClose }: { expense?: Expense; onClose: () => void }) {
  const t = useT();
  const can = useCan();
  const qc = useQueryClient();
  const uid = useId();
  const defaultCurrency = useDefaultCurrency();
  const projects = useExpenseProjects().data;
  const companies = useQuery({
    queryKey: ['companies', 'finance', 'all'],
    queryFn: () => getAllPages<{ id: string; name: string }>('/companies'),
    enabled: can('crm.read'),
    staleTime: 5 * 60_000,
  }).data;

  const [initial] = useState(() => ({
    description: expense?.description ?? '',
    amount: expense ? String(Number(expense.amount)) : '',
    currency: expense?.currency ?? defaultCurrency,
    date: expense?.date ?? toDayValue(new Date()),
    categoryId: expense?.categoryId ?? '',
    projectId: expense?.projectId ?? '',
    companyId: expense?.companyId ?? '',
  }));
  const [form, setForm] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const set = (patch: Partial<typeof form>) => { setError(null); setForm((f) => ({ ...f, ...patch })); };

  const [clientFilled, setClientFilled] = useState<boolean | null>(null);
  const pickProject = (projectId: string) => {
    const project = (id: string) => projects?.find((p) => p.id === id);
    const next = clientForProject({ companyId: form.companyId, filledByProject: clientFilled, from: project(form.projectId), to: project(projectId) });
    set({ projectId, companyId: next.companyId });
    setClientFilled(next.filledByProject);
  };

  // Saved before the new category exists, the expense would keep the old one or none.
  const [newCategory, setNewCategory] = useState<string | null>(null);
  const categoryOpen = !!newCategory?.trim();

  const save = useMutation({
    mutationFn: () => {
      const values = {
        description: form.description.trim(), amount: Number(form.amount), currency: form.currency, date: form.date,
        categoryId: form.categoryId || null, projectId: form.projectId || null, companyId: form.companyId || null,
      };
      if (!expense) return api.post('/expenses', values);
      const changed = Object.fromEntries(Object.entries(values).filter(([k]) => form[k as keyof typeof form] !== initial[k as keyof typeof form]));
      return Object.keys(changed).length ? api.patch(`/expenses/${expense.id}`, changed) : Promise.resolve();
    },
    onSuccess: () => {
      for (const key of ['expenses', 'finance', 'ledger-transactions', 'profitability']) void qc.invalidateQueries({ queryKey: [key] });
      toast(t('common.saved'));
      onClose();
    },
    onError: (e) => setError(e instanceof ApiError ? e.message : t('common.saveFailed')),
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!(Number(form.amount) > 0)) return setError(t('expenses.amountRequired'));
    if (!form.date || save.isPending || categoryOpen) return;
    save.mutate();
  };

  // Without access to clients there is nothing to choose from; one already named stays in sight.
  const showClient = can('crm.read') || !!expense?.companyId;
  return (
    <Dialog open onClose={onClose} title={t(expense ? 'expenses.edit' : 'expenses.new')} width={480}>
      <DialogBody onSubmit={submit}>
        <Field label={t('public.description')} htmlFor={`${uid}-description`}>
          <Input id={`${uid}-description`} autoFocus value={form.description} onChange={(e) => set({ description: e.target.value })} placeholder={t('expenses.descriptionPlaceholder')} />
        </Field>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="grid grid-cols-[minmax(0,1fr)_90px] gap-3">
            <Field label={t('public.amount')} htmlFor={`${uid}-amount`}>
              <Input id={`${uid}-amount`} type="number" inputMode="decimal" min={0} step="0.01" value={form.amount} onChange={(e) => set({ amount: e.target.value })} placeholder="0.00" />
            </Field>
            <Field label={t('common.currency')} htmlFor={`${uid}-currency`}>
              <Select id={`${uid}-currency`} value={form.currency} onChange={(e) => set({ currency: e.target.value })} className="w-full">
                {currencyOptions(form.currency).map((c) => <option key={c} value={c}>{c}</option>)}
              </Select>
            </Field>
          </div>
          <Field label={t('common.date')} htmlFor={`${uid}-date`}>
            <DateField id={`${uid}-date`} name="date" value={form.date} onChange={(v) => set({ date: v ?? '' })} clearable={false} />
          </Field>
        </div>
        <CategoryPicker value={form.categoryId} current={expense} onChange={(categoryId) => set({ categoryId })} name={newCategory} setName={setNewCategory} />
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Picker
            label={t('time.groupProject')} value={form.projectId} onChange={pickProject}
            options={options(t('expenses.noProject'), withCurrent(projects, expense?.projectId, expense?.projectName ?? t('expenses.hiddenProject')))}
          />
          {showClient && (
            <Picker
              label={t('expenses.client')} value={form.companyId} onChange={(companyId) => { set({ companyId }); setClientFilled(false); }}
              options={options(t('expenses.noClient'), withCurrent(companies, expense?.companyId, expense?.companyName ?? ''))}
            />
          )}
        </div>
        {error && <p role="alert" className="text-[13px] text-destructive">{error}</p>}
        <DialogFooter>
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" size="sm" disabled={save.isPending || categoryOpen}>{save.isPending ? <Spinner /> : t(expense ? 'common.save' : 'common.add')}</Button>
        </DialogFooter>
      </DialogBody>
    </Dialog>
  );
}
