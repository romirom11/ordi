import { useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { useOpen } from '../lib/router';
import { useCan } from '../lib/auth';
import { useAssistantList } from '../components/assistant/AssistantContext';
import { oneFilter } from '../components/assistant/listFilters';
import { Button, Select, Card, PageHeader, EmptyState, Reveal, Skeleton, SegmentedControl, fmtMoney, fmtDate, cn } from '../components/ui';
import { Dialog, ContextMenu, toast, type ContextMenuEntry } from '../components/overlays';
import { Plus, Wallet, AlertTriangle, CheckCircle2, Receipt, FileStack, Copy, ExternalLink, Link2, RotateCw } from 'lucide-react';
import { useT, extendDict } from '../lib/i18n';
import { usePersistedState, oneOfPref, stringPref } from '../lib/prefs';
import { currencyOptions } from '../lib/currency';
import { useCompanies, type FinanceCompany } from '../components/finance/companies';
import { InvoicesView } from '../components/finance/InvoicesView';
import { useDefaultCurrency } from '../components/finance/workspace';
import { ExpensesView } from '../components/finance/ExpensesView';
import { InvoicesOrRecurring } from '../components/finance/RecurringInvoices';
import { SortHeader, sortRows, useStatusRank, useTableSort } from '../components/tableSort';
import { TransactionsTab, AddIncomeDialog } from '../components/finance/ledger';
import { MoneyByMonth } from '../components/finance/MoneyByMonth';
import { DocumentForm, type DocumentFormValues } from '../components/finance/DocumentForm';
import { BillHoursButton, BillHoursFromLink } from '../components/finance/BillHours';
import { queryView } from '../components/finance/queryState';
import { LoadFailed, StaleNotice } from '../components/finance/notices';
import { QuotesView } from '../components/finance/QuotesView';
import { Money, sumByCurrency, type CurrencyAmount } from '../components/finance/money';
import { PeriodPicker, useFinancePeriod, type PeriodRange } from '../components/finance/period';

extendDict({
  en: {
    'finance.nothingOwed': 'Nobody owes anything.',
  },
  uk: {
    'finance.nothingOwed': 'Ніхто нічого не винен.',
  },
});

interface CurrencyProfit { currency: string; revenue: number; cost: number; margin: number; marginPercent: number }
interface ProfitRow { projectId: string; name: string; amounts: CurrencyProfit[] }
type Tab = 'dashboard' | 'invoices' | 'quotes' | 'expenses' | 'transactions';

export function FinancePage() {
  const t = useT();
  const can = useCan();
  const [tab, setTab] = usePersistedState<Tab>(
    'ordi:view:finance.tab', 'dashboard',
    oneOfPref(['dashboard', 'invoices', 'quotes', 'expenses', 'transactions'], 'dashboard'),
  );
  const [incomeOpen, setIncomeOpen] = useState(false);
  // The other tabs name themselves, with their filters.
  useAssistantList(tab === 'dashboard' ? { view: 'finance_overview' } : null);
  const tabs: { key: Tab; label: string }[] = [
    { key: 'dashboard', label: t('nav.dashboard') },
    { key: 'invoices', label: t('finance.invoices') },
    { key: 'quotes', label: t('finance.quotes') },
    { key: 'expenses', label: t('finance.expenses') },
    { key: 'transactions', label: t('ledger.transactions') },
  ];
  return (
    <div>
      <PageHeader
        title={t('nav.finance')}
        actions={
          <div className="flex items-center gap-2">
            {can('finance.write') && (
              <Button size="sm" variant="outline" className="text-success" onClick={() => setIncomeOpen(true)}>
                <Plus size={14} /> {t('ledger.addIncome')}
              </Button>
            )}
            {/* Five segments do not fit a phone-width header; there the same
              * choice is a select, so nothing is pushed off-screen. */}
            <div className="hidden md:block">
              <SegmentedControl options={tabs} value={tab} onChange={setTab} />
            </div>
            <Select
              aria-label={t('finance.section', 'Finance section')}
              value={tab}
              onChange={(e) => setTab(e.target.value as Tab)}
              className="md:hidden"
            >
              {tabs.map((o) => <option key={o.key} value={o.key}>{o.label}</option>)}
            </Select>
          </div>
        }
      />
      <BillHoursFromLink />
      <Reveal key={tab}>
        {tab === 'dashboard' && <DashboardView onOpenTransactions={() => setTab('transactions')} />}
        {tab === 'invoices' && <InvoicesOrRecurring><InvoicesView /></InvoicesOrRecurring>}
        {tab === 'quotes' && <QuotesView />}
        {tab === 'expenses' && <ExpensesView />}
        {tab === 'transactions' && <TransactionsTab />}
      </Reveal>
      {incomeOpen && <AddIncomeDialog onClose={() => setIncomeOpen(false)} />}
    </div>
  );
}

interface AgingRow { currency: string; bucket_0_30: number; bucket_31_60: number; bucket_61_90: number; bucket_90_plus: number; total: number }
interface OverdueRow { id: string; number?: string | null; companyId?: string; companyName?: string | null; currency: string; dueDate: string; outstanding: number }
interface InvoicedPaidRow { currency: string; invoiced: number; paid: number }
interface FinanceDashboard {
  asOf?: string;
  receivables?: { total?: Record<string, number>; aging?: AgingRow[] };
  invoicedPaid?: InvoicedPaidRow[];
  overdue?: OverdueRow[];
  unbilledBillableHours?: number;
}

function DashboardView({ onOpenTransactions }: { onOpenTransactions: () => void }) {
  const t = useT();
  const can = useCan();
  const open = useOpen();
  const [period, setPeriod] = useFinancePeriod('ordi:view:finance.period', 'last12');
  const { from, to } = period;
  const dash = useQuery({ queryKey: ['finance', 'dashboard', from, to], queryFn: () => api.get<FinanceDashboard>('/finance/dashboard' + qs({ from, to })), placeholderData: (prev) => prev });
  const d = dash.data;
  const agingRows = d?.receivables?.aging ?? [];
  const agingBuckets: { label: string; key: keyof AgingRow }[] = [
    { label: '0–30', key: 'bucket_0_30' },
    { label: '31–60', key: 'bucket_31_60' },
    { label: '61–90', key: 'bucket_61_90' },
    { label: '90+', key: 'bucket_90_plus' },
  ];
  const { view, stale } = queryView(dash);
  const retry = () => { void dash.refetch(); };

  const outstanding = sumByCurrency(Object.entries(d?.receivables?.total ?? {}).map(([currency, amount]) => ({ currency, amount })));
  const overdueTotal = sumByCurrency((d?.overdue ?? []).map((r) => ({ currency: r.currency, amount: r.outstanding })));
  const paidPeriod = sumByCurrency((d?.invoicedPaid ?? []).map((r) => ({ currency: r.currency, amount: r.paid })));
  const invoicedPeriod = sumByCurrency((d?.invoicedPaid ?? []).map((r) => ({ currency: r.currency, amount: r.invoiced })));

  if (view === 'loading') {
    return (
      <div className="launcher-gap space-y-6 p-6">
        <div className="grid grid-cols-[repeat(auto-fit,minmax(13rem,1fr))] gap-4">
          {[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-20 w-full rounded-xl" />)}
        </div>
        <Skeleton className="h-40 w-full rounded-xl" />
      </div>
    );
  }

  return (
    <div className="launcher-gap space-y-6 p-6">
      <PeriodPicker value={period} onChange={setPeriod} />
      {view === 'error' ? <LoadFailed onRetry={retry} retrying={dash.isFetching} /> : <>
      {stale && <StaleNotice onRetry={retry} retrying={dash.isFetching} />}
      <div className="grid grid-cols-[repeat(auto-fit,minmax(13rem,1fr))] gap-4">
        <Tile icon={<Wallet size={16} />} label={t('finance.outstanding')} amounts={outstanding} />
        <Tile icon={<AlertTriangle size={16} />} label={t('common.overdue')} amounts={overdueTotal} tone="destructive" />
        <Tile icon={<CheckCircle2 size={16} />} label={t('finance.paidPeriod')} amounts={paidPeriod} tone="success" />
        <Tile icon={<Receipt size={16} />} label={t('finance.invoicedPeriod')} amounts={invoicedPeriod} />
      </div>

      <MoneyByMonth period={period} onOpenTransactions={onOpenTransactions} />

      <Card className="overflow-hidden">
        <div className="border-b border-border px-4 py-2.5 text-[13px] font-medium">{t('finance.receivablesAging')}</div>
        <div className="overflow-x-auto">
        <table className="w-full min-w-[22rem] text-[13px]">
          <thead>
            <tr className="text-left text-xs text-muted-foreground">
              {agingRows.length > 1 && <th className="px-4 py-2 font-medium">{t('common.currency')}</th>}
              {agingBuckets.map((b) => <th key={b.label} className="px-4 py-2 font-medium">{b.label}</th>)}
            </tr>
          </thead>
          <tbody>
            {agingRows.length === 0 && <tr><td colSpan={agingBuckets.length} className="px-4 py-2 text-muted-foreground">{t('finance.nothingOwed')}</td></tr>}
            {agingRows.map((row) => (
              <tr key={row.currency}>
                {agingRows.length > 1 && <td className="px-4 py-2 text-muted-foreground">{row.currency}</td>}
                {agingBuckets.map((b) => <td key={b.label} className="px-4 py-2 tabular-nums">{fmtMoney(Number(row[b.key]), row.currency)}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
        </div>
      </Card>

      <div className="grid gap-6 md:grid-cols-2">
        <Card className="overflow-hidden">
          <div className="border-b border-border px-4 py-2.5 text-[13px] font-medium">{t('finance.overdueInvoices')}</div>
          <div className="divide-y divide-border">
            {(d?.overdue ?? []).length === 0 && <p className="px-4 py-6 text-[13px] text-muted-foreground">{t('finance.nothingOverdue')}</p>}
            {(d?.overdue ?? []).map((iv) => (
              <button
                key={iv.id}
                type="button"
                onClick={(e) => open(`/finance/invoices/${iv.id}`, e)}
                onAuxClick={(e) => open(`/finance/invoices/${iv.id}`, e)}
                className="flex w-full items-center justify-between gap-3 px-4 py-2.5 text-left text-[13px] transition-colors hover:bg-muted/60"
              >
                <span className="font-medium">{iv.number ?? iv.id}</span>
                <span className="min-w-0 flex-1 truncate text-center text-muted-foreground">{iv.companyName ?? ''}</span>
                <span className="tabular-nums font-medium text-destructive">{fmtMoney(iv.outstanding, iv.currency)}</span>
              </button>
            ))}
          </div>
        </Card>
        <Card className="p-4">
          <div className="text-[13px] font-medium text-muted-foreground">{t('finance.unbilledHours')}</div>
          <div className="mt-1 text-2xl font-semibold tabular-nums">{Number(d?.unbilledBillableHours ?? 0).toFixed(1)}h</div>
          <p className="mt-1 text-xs text-muted-foreground">{t('finance.unbilledHint')}</p>
          {Number(d?.unbilledBillableHours ?? 0) > 0 && <BillHoursButton className="mt-3" />}
        </Card>
      </div>
      </>}

      {can('finance.read_costs') && <ProfitabilityView period={period} />}
    </div>
  );
}

function Tile({ label, amounts, icon, tone }: { label: string; amounts: CurrencyAmount[]; icon: ReactNode; tone?: 'success' | 'destructive' }) {
  return (
    <Card className="flex items-center gap-3 p-4">
      <div className={cn(
        'grid h-9 w-9 shrink-0 place-items-center rounded-lg',
        tone === 'destructive' ? 'bg-destructive/15 text-destructive' : tone === 'success' ? 'bg-success/15 text-success' : 'bg-muted text-muted-foreground',
      )}>
        {icon}
      </div>
      <div className="min-w-0">
        <div className="truncate text-xs text-muted-foreground">{label}</div>
        <Money amounts={amounts} empty="0" className={cn('font-semibold', amounts.length > 1 ? 'text-base' : 'text-xl', tone === 'destructive' && amounts.length > 0 && 'text-destructive')} />
      </div>
    </Card>
  );
}

type ProfitSortKey = 'name' | 'revenue' | 'cost' | 'margin' | 'pct';

function ProfitabilityView({ period: { from, to } }: { period: PeriodRange }) {
  const t = useT();
  const prof = useQuery({ queryKey: ['profitability', 'project', from, to], queryFn: () => api.get<{ rows: ProfitRow[] }>('/finance/profitability' + qs({ scope: 'project', from, to })), placeholderData: (prev) => prev });
  const rows = prof.data?.rows ?? [];
  const { view, stale } = queryView(prof, (d) => ((d as { rows?: ProfitRow[] }).rows ?? []).length === 0);
  const retry = () => { void prof.refetch(); };
  const { sort, toggle: toggleSort } = useTableSort<ProfitSortKey>();
  // A project with money in several currencies sorts by its main one, which the API puts first.
  const sorted = sortRows(rows, sort, (r, key) => {
    const main = r.amounts[0];
    switch (key) {
      case 'name': return r.name.toLowerCase() || null;
      case 'revenue': return main?.revenue ?? 0;
      case 'cost': return main?.cost ?? 0;
      case 'margin': return main?.margin ?? 0;
      case 'pct': return r.amounts.length === 1 && main!.revenue > 0 ? main!.marginPercent : null;
    }
  });
  return (
    <Card className="overflow-hidden">
      <div className="border-b border-border px-4 py-2.5 text-[13px] font-medium">{t('finance.profitabilityByProject')}</div>
      {stale && <StaleNotice onRetry={retry} retrying={prof.isFetching} className="m-3" />}
      {view === 'error' ? <LoadFailed compact onRetry={retry} retrying={prof.isFetching} /> : (
      <div className="overflow-x-auto">
      <table className="w-full min-w-[32rem] text-[13px]">
        <thead>
          <tr className="text-left text-[11px]">
            <th className="px-4 py-2"><SortHeader label={t('time.groupProject')} sortKey="name" sort={sort} onToggle={toggleSort} /></th>
            <th className="px-4 py-2"><SortHeader label={t('finance.revenue')} sortKey="revenue" sort={sort} onToggle={toggleSort} className="w-full justify-end" /></th>
            <th className="px-4 py-2"><SortHeader label={t('finance.cost')} sortKey="cost" sort={sort} onToggle={toggleSort} className="w-full justify-end" /></th>
            <th className="px-4 py-2"><SortHeader label={t('finance.margin')} sortKey="margin" sort={sort} onToggle={toggleSort} className="w-full justify-end" /></th>
            <th className="px-4 py-2"><SortHeader label="%" sortKey="pct" sort={sort} onToggle={toggleSort} className="w-full justify-end" /></th>
          </tr>
        </thead>
        <tbody>
          {view === 'loading' && <tr><td colSpan={5} className="px-4 py-3"><Skeleton className="h-5 w-full" /></td></tr>}
          {view === 'empty' && <tr><td colSpan={5} className="px-4 py-6 text-center text-muted-foreground">{t('finance.noProfitability')}</td></tr>}
          {sorted.map((r) => {
            const of = (key: 'revenue' | 'cost' | 'margin') => r.amounts.map((a) => ({ currency: a.currency, amount: a[key] }));
            // A percentage needs revenue and cost in one currency.
            const pct = r.amounts.length === 1 && r.amounts[0]!.revenue > 0 ? r.amounts[0]!.marginPercent : null;
            return (
              <tr key={r.projectId} className="border-t border-border align-top">
                <td className="px-4 py-2">{r.name}</td>
                <td className="px-4 py-2"><Money amounts={of('revenue')} className="items-end text-right" /></td>
                <td className="px-4 py-2"><Money amounts={of('cost')} className="items-end text-right" /></td>
                <td className="px-4 py-2"><Money amounts={of('margin')} className="items-end text-right" lineClassName={(v) => (v < 0 ? 'text-destructive' : undefined)} /></td>
                <td className="px-4 py-2 text-right tabular-nums">{pct != null ? `${pct.toFixed(0)}%` : '–'}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      </div>
      )}
    </Card>
  );
}
