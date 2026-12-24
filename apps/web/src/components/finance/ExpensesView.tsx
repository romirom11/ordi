/**
 * Finance → Expenses: the subscriptions, then the log of expenses with its
 * filters and a total per currency of what is shown. A row opens the expense
 * for correction.
 */
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { MoreHorizontal, Pencil, Plus, Receipt, Trash2 } from 'lucide-react';
import { api, ApiError, qs } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { useT, extendDict } from '../../lib/i18n';
import { usePersistedState, stringPref } from '../../lib/prefs';
import { byName } from '../../lib/queries';
import { useAssistantList } from '../assistant/AssistantContext';
import { namedFilters } from '../assistant/listFilters';
import { ConfirmDialog, DropdownMenu, MenuItem, MenuSeparator, toast } from '../overlays';
import { QueryFeedback } from '../QueryFeedback';
import { SearchSelect } from '../SearchSelect';
import { Button, EmptyState, IconButton, Skeleton, cn, fmtDate, fmtMoney } from '../ui';
import { ExpenseDialog, useExpenseProjects, type Expense } from './ExpenseDialog';
import { useExpenseCategories } from './expenseCategories';
import { sumByCurrency } from './money';
import { PayrollHidden } from './notices';
import { PeriodPicker, presetRange, useFinancePeriod } from './period';
import { queryView } from './queryState';
import { RecurringExpensesSection } from './subscriptions';

extendDict({
  en: {
    'expenses.title': 'One-off expenses',
    'expenses.allCategories': 'All categories',
    'expenses.allProjects': 'All projects',
    'expenses.noMatches': 'No expenses here',
    'expenses.noMatchesHint': 'Nothing was spent in this period or with these filters.',
    'expenses.showAll': 'Show all expenses',
    'expenses.deleted': 'Expense deleted',
    'expenses.deleteTitle': 'Delete expense',
    'expenses.deleteBody': '“{name}” for {amount} leaves the list and all totals. This cannot be undone.',
    'expenses.untitled': 'No description',
  },
  uk: {
    'expenses.title': 'Разові витрати',
    'expenses.allCategories': 'Усі категорії',
    'expenses.allProjects': 'Усі проєкти',
    'expenses.noMatches': 'Тут витрат немає',
    'expenses.noMatchesHint': 'За цей період або з цими фільтрами нічого не витрачали.',
    'expenses.showAll': 'Показати всі витрати',
    'expenses.deleted': 'Витрату видалено',
    'expenses.deleteTitle': 'Видалити витрату',
    'expenses.deleteBody': '«{name}» на {amount} зникне зі списку та з усіх підсумків. Дію не можна скасувати.',
    'expenses.untitled': 'Без опису',
  },
});

/** The API's filter value for expenses without a category. */
const NO_CATEGORY = 'none';

/** A remembered filter whose record is gone narrows to nothing with no word why: it is dropped. */
const known = (id: string, rows: { id: string }[] | undefined) => (!rows || rows.some((r) => r.id === id) ? id : '');

export function ExpensesView() {
  const t = useT();
  const qc = useQueryClient();
  const canWrite = useCan()('finance.write');
  const [period, setPeriod] = useFinancePeriod('ordi:view:finance.expenses.period', 'all');
  const [storedCategory, setCategory] = usePersistedState('ordi:view:finance.expenses.category', '', stringPref());
  const [storedProject, setProject] = usePersistedState('ordi:view:finance.expenses.project', '', stringPref());
  const categories = useExpenseCategories().data?.data;
  const projects = useExpenseProjects().data;
  const categoryId = storedCategory === NO_CATEGORY ? NO_CATEGORY : known(storedCategory, categories);
  const projectId = known(storedProject, projects);
  const { from, to } = period;
  const allTime = period.preset === 'all';
  const categoryName = (id: string) => (id === NO_CATEGORY ? t('expenses.noCategory') : categories?.find((c) => c.id === id)?.name ?? t('expenses.allCategories'));

  const expenses = useQuery({
    queryKey: ['expenses', from, to, categoryId, projectId],
    queryFn: () => api.get<{ data: Expense[]; payrollHidden?: boolean }>('/expenses' + qs({ from, to, categoryId, projectId })),
    placeholderData: (prev) => prev,
  });
  const rows = expenses.data?.data ?? [];
  const { view, stale } = queryView(expenses, (d) => (d as { data: Expense[] }).data.length === 0);
  const totals = sumByCurrency(rows);

  useAssistantList({
    view: 'expenses',
    ...(allTime ? {} : { period: { from, to } }),
    filters: [
      ...namedFilters('category', categoryId ? [categoryId] : [], (id) => (id === NO_CATEGORY ? t('expenses.noCategory') : categories?.find((c) => c.id === id)?.name)),
      ...namedFilters('project', projectId ? [projectId] : [], (id) => projects?.find((p) => p.id === id)?.name),
    ],
  });

  const [dialog, setDialog] = useState<{ expense?: Expense } | null>(null);
  const [toDelete, setToDelete] = useState<Expense | null>(null);
  const del = useMutation({
    mutationFn: (id: string) => api.del(`/expenses/${id}`),
    onSuccess: () => {
      for (const key of ['expenses', 'finance', 'ledger-transactions', 'profitability']) void qc.invalidateQueries({ queryKey: [key] });
      setToDelete(null);
      toast(t('expenses.deleted'));
    },
    onError: (e) => { setToDelete(null); toast.error(e instanceof ApiError ? e.message : t('common.saveFailed')); },
  });

  const filtered = !allTime || !!categoryId || !!projectId;
  const showAll = () => { setPeriod({ preset: 'all', ...presetRange('all') }); setCategory(''); setProject(''); };
  const feedback = <QueryFeedback stale={stale} pending={expenses.isFetching} onRetry={() => void expenses.refetch()} />;

  return (
    <div className="launcher-gap space-y-8 p-6">
      {/* Recurring expenses (subscriptions merged in: підписки самі по собі і є витратами) */}
      <RecurringExpensesSection />

      <section className="space-y-3">
        <div className="flex items-center justify-between gap-3">
          <h2 className="flex items-center gap-2 text-[13px] font-semibold">
            <Receipt size={15} className="text-muted-foreground" />
            {t('expenses.title')}
            {rows.length > 0 && <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-muted-foreground">{rows.length}</span>}
          </h2>
          {canWrite && <Button size="sm" variant="outline" onClick={() => setDialog({})}><Plus size={14} /> {t('expenses.new')}</Button>}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <PeriodPicker value={period} onChange={setPeriod} />
          <SearchSelect
            className="min-w-0 flex-1 basis-36 sm:w-44 sm:flex-none" width={220} value={categoryId} onChange={setCategory} ariaLabel={`${t('finance.category')}: ${categoryName(categoryId)}`}
            options={[
              { value: '', label: t('expenses.allCategories') },
              ...byName(categories).map((c) => ({ value: c.id, label: c.name })),
              { value: NO_CATEGORY, label: t('expenses.noCategory') },
            ]}
          />
          <SearchSelect
            className="min-w-0 flex-1 basis-36 sm:w-44 sm:flex-none" width={220} value={projectId} onChange={setProject} ariaLabel={`${t('time.groupProject')}: ${projects?.find((p) => p.id === projectId)?.name ?? t('expenses.allProjects')}`}
            options={[{ value: '', label: t('expenses.allProjects') }, ...byName(projects).map((p) => ({ value: p.id, label: p.name, hint: p.key ?? undefined }))]}
          />
        </div>

        {stale && feedback}
        {view === 'loading' ? (
          <div className="overflow-hidden rounded-xl border border-border">
            {[0, 1, 2].map((i) => (
              <div key={i} className={cn('flex items-center gap-3 px-4 py-3', i > 0 && 'border-t border-border')}>
                <Skeleton className="h-4 w-16" /><Skeleton className="h-4 w-40" /><Skeleton className="ml-auto h-4 w-16" />
              </div>
            ))}
          </div>
        ) : view === 'error' ? feedback : view === 'empty' ? (
          filtered ? (
            <EmptyState icon={<Receipt size={20} />} title={t('expenses.noMatches')} hint={t('expenses.noMatchesHint')} action={<Button size="sm" variant="outline" onClick={showAll}>{t('expenses.showAll')}</Button>} />
          ) : (
            <EmptyState icon={<Receipt size={20} />} title={t('finance.noExpenses')} hint={t('finance.noExpensesHint')} action={canWrite ? <Button size="sm" variant="outline" onClick={() => setDialog({})}><Plus size={13} /> {t('expenses.new')}</Button> : undefined} />
          )
        ) : (
          <div className="overflow-hidden rounded-xl border border-border bg-card">
            <div className="flex items-start justify-between gap-3 border-b border-border bg-muted/30 px-4 py-2 text-[13px]">
              <span className="text-muted-foreground">{t('common.total')}</span>
              <span className="flex flex-wrap justify-end gap-x-4 font-semibold tabular-nums">
                {totals.map((a) => <span key={a.currency} className="whitespace-nowrap">{fmtMoney(a.amount, a.currency)}</span>)}
              </span>
            </div>
            {rows.map((e, i) => (
              <ExpenseRow key={e.id} expense={e} index={i} onOpen={canWrite ? () => setDialog({ expense: e }) : undefined} onDelete={() => setToDelete(e)} />
            ))}
          </div>
        )}
        {expenses.data?.payrollHidden && <PayrollHidden />}
      </section>

      {dialog && <ExpenseDialog expense={dialog.expense} onClose={() => setDialog(null)} />}
      <ConfirmDialog
        open={!!toDelete}
        onClose={() => setToDelete(null)}
        onConfirm={() => toDelete && del.mutate(toDelete.id)}
        title={t('expenses.deleteTitle')}
        body={toDelete ? t('expenses.deleteBody').replace('{name}', () => toDelete.description || t('expenses.untitled')).replace('{amount}', () => fmtMoney(toDelete.amount, toDelete.currency)) : ''}
        confirmLabel={t('common.delete')}
        danger
        pending={del.isPending}
      />
    </div>
  );
}

/** One expense. The row itself is the button that opens it, for whoever may change it. */
function ExpenseRow({ expense: e, index, onOpen, onDelete }: { expense: Expense; index: number; onOpen?: () => void; onDelete: () => void }) {
  const t = useT();
  const about = [e.categoryName, e.projectId && (e.projectName ?? t('expenses.hiddenProject')), e.companyName].filter(Boolean).join(' · ');
  const body = (
    <>
      {/* A phone has no room for a date column: there it opens the second line. */}
      <span className="hidden w-24 shrink-0 text-xs text-muted-foreground tabular-nums sm:block">{fmtDate(e.date)}</span>
      <span className="min-w-0 flex-1">
        <span className={cn('block text-[13px] font-medium break-words sm:truncate', !e.description && 'text-muted-foreground')}>{e.description || t('expenses.untitled')}</span>
        <span className={cn('block text-xs text-muted-foreground break-words sm:truncate', !about && 'sm:hidden')}>
          <span className="sm:hidden">{fmtDate(e.date)}{about && ' · '}</span>{about}
        </span>
      </span>
      <span className="shrink-0 text-[13px] font-semibold tabular-nums">{fmtMoney(e.amount, e.currency)}</span>
    </>
  );
  const inner = 'flex min-w-0 flex-1 items-center gap-3 px-4 py-2.5 text-left';
  return (
    <div className={cn('row-enter flex items-center transition-colors duration-150 hover:bg-muted/40', index > 0 && 'border-t border-border')} style={{ ['--i' as string]: Math.min(index, 10) }}>
      {onOpen ? <button type="button" onClick={onOpen} className={cn(inner, 'focus-visible:[outline-offset:-2px]')}>{body}</button> : <div className={inner}>{body}</div>}
      {onOpen && (
        <DropdownMenu align="end" className="mr-2 shrink-0" trigger={<IconButton type="button" aria-label={t('common.actions')}><MoreHorizontal size={15} /></IconButton>}>
          <MenuItem icon={<Pencil size={14} />} onSelect={onOpen}>{t('common.edit')}</MenuItem>
          <MenuSeparator />
          <MenuItem icon={<Trash2 size={14} />} danger onSelect={onDelete}>{t('common.delete')}</MenuItem>
        </DropdownMenu>
      )}
    </div>
  );
}
