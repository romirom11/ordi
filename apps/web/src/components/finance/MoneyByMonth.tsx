/**
 * Money by month on the finance dashboard: what came in, what went out, the
 * difference and what clients owed when the month ended, one currency at a
 * time. The bars are for a glance and say nothing the table does not, so they
 * are hidden from screen readers; the table is what counts.
 */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../../lib/api';
import { appLocale, parseDay, toDayValue } from '../../lib/dates';
import { extendDict, useT } from '../../lib/i18n';
import { stringPref, usePersistedState } from '../../lib/prefs';
import { QueryFeedback } from '../QueryFeedback';
import { Button, Card, SegmentedControl, Skeleton, Tooltip, cn, fmtMoney } from '../ui';
import { setTransactionsFilter, useLedgerAccounts } from './ledger';
import { niceMax } from './monthChart';
import type { PeriodRange } from './period';
import { queryView } from './queryState';

extendDict({
  en: {
    'finance.months.title': 'Money by month',
    'finance.months.month': 'Month',
    'finance.months.in': 'In',
    'finance.months.out': 'Out',
    'finance.months.difference': 'Difference',
    'finance.months.owed': 'Owed',
    'finance.months.total': 'Whole period',
    'finance.months.empty': 'No money in or out in this period.',
    'finance.months.hint': 'In is what clients paid plus income added by hand. Owed is what clients had not paid when the month ended.',
    'finance.months.payrollHidden': 'Payroll is not included: you have no access to costs.',
    'finance.months.open': 'Show transactions for {month}',
    'finance.months.showAll': 'Show all {n} months',
    'finance.months.showLess': 'Show the last 12 months',
  },
  uk: {
    'finance.months.title': 'Гроші за місяцями',
    'finance.months.month': 'Місяць',
    'finance.months.in': 'Надійшло',
    'finance.months.out': 'Витрачено',
    'finance.months.difference': 'Різниця',
    'finance.months.owed': 'Винні',
    'finance.months.total': 'За весь період',
    'finance.months.empty': 'За цей період грошей не надходило й не витрачалося.',
    'finance.months.hint': 'Надійшло: оплати клієнтів і доходи, додані вручну. Винні: скільки клієнти ще не сплатили на кінець місяця.',
    'finance.months.payrollHidden': 'Без зарплат: у вас немає доступу до собівартості.',
    'finance.months.open': 'Показати транзакції за {month}',
    'finance.months.showAll': 'Показати всі місяці ({n})',
    'finance.months.showLess': 'Показати останні 12 місяців',
  },
});

interface MonthRow { month: string; currency: string; moneyIn: number; moneyOut: number; difference: number; owed: number }
interface MoneyByMonthData {
  period: PeriodRange;
  currencies: { currency: string; documents: number }[];
  months: MonthRow[];
  payrollHidden: boolean;
}

const SHOWN = 12;
const firstDay = (month: string) => parseDay(`${month}-01`)!;
const total = (rows: MonthRow[], key: 'moneyIn' | 'moneyOut' | 'difference') => rows.reduce((sum, r) => sum + Math.round(r[key] * 100), 0) / 100;

export function MoneyByMonth({ period: { from, to }, onOpenTransactions }: { period: PeriodRange; onOpenTransactions: () => void }) {
  const t = useT();
  const q = useQuery({
    queryKey: ['finance', 'months', from, to],
    queryFn: () => api.get<MoneyByMonthData>('/finance/months' + qs({ from, to })),
    placeholderData: (prev) => prev,
  });
  const bank = useLedgerAccounts().data?.find((a) => a.code === '1000');
  const [picked, setPicked] = usePersistedState('ordi:view:finance.months.currency', '', stringPref());
  const [all, setAll] = useState(false);
  const { view, stale } = queryView(q, (d) => (d as MoneyByMonthData).months.length === 0);

  const currencies = q.data?.currencies ?? [];
  const currency = (currencies.find((c) => c.currency === picked) ?? currencies[0])?.currency ?? 'USD';
  const rows = (q.data?.months ?? []).filter((r) => r.currency === currency);
  const shown = all ? rows : rows.slice(-SHOWN);

  const open = (month: string) => {
    const [first, last] = [`${month}-01`, toDayValue(new Date(firstDay(month).getFullYear(), firstDay(month).getMonth() + 1, 0))];
    // The bank account's entries are the money that moved: payments, income, expenses.
    setTransactionsFilter({ account: bank?.id ?? '', from: first > from ? first : from, to: last < to ? last : to });
    onOpenTransactions();
  };

  return (
    <Card className="overflow-hidden">
      <div className="flex min-h-10 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-border px-4 py-2">
        <h2 className="text-[13px] font-medium">{t('finance.months.title')}</h2>
        {currencies.length > 1 ? (
          <div role="group" aria-label={t('common.currency')} className="min-w-0">
            <SegmentedControl fit options={currencies.map((c) => ({ key: c.currency, label: c.currency }))} value={currency} onChange={setPicked} />
          </div>
        ) : currencies.length === 1 && <span className="text-xs text-muted-foreground">{currency}</span>}
      </div>
      {q.isError && <div className="px-4 pt-4"><QueryFeedback stale={stale} pending={q.isFetching} onRetry={() => void q.refetch()} /></div>}
      {view === 'loading' && <div className="space-y-3 p-4"><Skeleton className="h-32 w-full" />{[0, 1, 2].map((i) => <Skeleton key={i} className="h-5 w-full" />)}</div>}
      {view === 'empty' && <p className="px-4 py-6 text-[13px] text-muted-foreground">{t('finance.months.empty')}</p>}
      {view === 'ready' && (
        <>
          <Bars rows={shown} currency={currency} onOpen={open} />
          <MonthsTable rows={shown} all={rows} currency={currency} onOpen={open} />
          {rows.length > SHOWN && (
            <div className="border-t border-border px-2 py-1.5">
              <Button size="sm" variant="ghost" onClick={() => setAll(!all)}>{all ? t('finance.months.showLess') : t('finance.months.showAll').replace('{n}', String(rows.length))}</Button>
            </div>
          )}
          <p className="border-t border-border px-4 py-2.5 text-xs text-muted-foreground">
            {t('finance.months.hint')}
            {q.data!.payrollHidden && <> {t('finance.months.payrollHidden')}</>}
          </p>
        </>
      )}
      {view === 'empty' && q.data!.payrollHidden && <p className="px-4 pb-4 text-xs text-muted-foreground">{t('finance.months.payrollHidden')}</p>}
    </Card>
  );
}

const IN_FILL = 'bg-success';
const OUT_FILL = 'bg-muted-foreground/50';

function Bars({ rows, currency, onOpen }: { rows: MonthRow[]; currency: string; onOpen: (month: string) => void }) {
  const t = useT();
  const max = niceMax(Math.max(...rows.map((r) => Math.max(r.moneyIn, r.moneyOut))));
  if (!max) return null;
  const compact = new Intl.NumberFormat(appLocale(), { notation: 'compact' });
  const height = (n: number) => ({ height: `${(Math.max(n, 0) / max) * 100}%` });
  return (
    <div aria-hidden className="px-4 pt-3">
      <div className="mb-3 flex gap-4 text-xs text-muted-foreground">
        <span className="flex items-center gap-1.5"><i className={cn('h-2 w-2 rounded-sm', IN_FILL)} />{t('finance.months.in')}</span>
        <span className="flex items-center gap-1.5"><i className={cn('h-2 w-2 rounded-sm', OUT_FILL)} />{t('finance.months.out')}</span>
      </div>
      <div className="flex gap-2">
        <div className="flex h-28 shrink-0 flex-col justify-between text-right text-[10px] leading-none tabular-nums text-faint">
          {[max, max / 2, 0].map((n) => <span key={n} className="first:-translate-y-1/2 last:translate-y-1/2">{compact.format(n)}</span>)}
        </div>
        {/* Years of months scroll sideways rather than thin out to nothing. */}
        <div className="min-w-0 flex-1 overflow-x-auto" ref={(el) => { if (el) el.scrollLeft = el.scrollWidth; }}>
          <div className="relative flex [&>span]:min-w-5 [&>span]:flex-1">
            <div className="pointer-events-none absolute inset-x-0 top-0 flex h-28 flex-col justify-between">
              {[0, 1, 2].map((i) => <div key={i} className="border-t border-border" />)}
            </div>
            {rows.map((r) => (
              <Tooltip
                key={r.month}
                label={
                  <span className="grid grid-cols-[auto_auto] gap-x-3 gap-y-0.5 tabular-nums">
                    <span className="col-span-2 font-medium">{monthName(r.month, 'long')}</span>
                    {(['in', 'out', 'difference', 'owed'] as const).map((k) => (
                      <span key={k} className="contents">
                        <span className="text-muted-foreground">{t(`finance.months.${k}`)}</span>
                        <span className="text-right">{fmtMoney({ in: r.moneyIn, out: r.moneyOut, difference: r.difference, owed: r.owed }[k], currency)}</span>
                      </span>
                    ))}
                  </span>
                }
              >
                <div onClick={() => onOpen(r.month)} className="relative w-full cursor-pointer rounded-md transition-colors hover:bg-muted/60">
                  <div className="flex h-28 items-end justify-center gap-0.5 px-0.5">
                    <div className={cn('w-full max-w-4 rounded-t', IN_FILL)} style={height(r.moneyIn)} />
                    <div className={cn('w-full max-w-4 rounded-t', OUT_FILL)} style={height(r.moneyOut)} />
                  </div>
                  <div className="truncate py-1.5 text-center text-[10px] text-faint">{firstDay(r.month).toLocaleDateString(appLocale(), { month: 'narrow' })}</div>
                </div>
              </Tooltip>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

function monthName(month: string, style: 'short' | 'long'): string {
  return firstDay(month).toLocaleDateString(appLocale(), { month: style, year: 'numeric' });
}

/**
 * Newest month first. On a phone five columns of money do not fit, so a row
 * becomes the month over two lines of labelled amounts; the roles are spelled
 * out because a table laid out as a grid loses them.
 */
function MonthsTable({ rows, all, currency, onOpen }: { rows: MonthRow[]; all: MonthRow[]; currency: string; onOpen: (month: string) => void }) {
  const t = useT();
  const columns = [
    { key: 'in', label: t('finance.months.in') },
    { key: 'out', label: t('finance.months.out') },
    { key: 'difference', label: t('finance.months.difference') },
    { key: 'owed', label: t('finance.months.owed') },
  ] as const;
  // The card's header names the currency; a narrow row has no room to repeat it four times.
  const plain = new Intl.NumberFormat(appLocale(), { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const rowClass = 'grid grid-cols-2 gap-x-5 gap-y-1 border-t border-border px-4 py-2.5 sm:table-row';
  const cell = (label: string, amount: number, negative = false) => (
    <td key={label} role="cell" className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-2 tabular-nums sm:table-cell sm:px-4 sm:py-2 sm:text-right">
      <span aria-hidden className="text-xs text-muted-foreground sm:hidden">{label}</span>
      <span className={cn('ml-auto whitespace-nowrap', negative ? 'text-destructive' : !amount && 'text-faint')}>
        <span className="sm:hidden">{plain.format(amount)}</span>
        <span className="hidden sm:inline">{fmtMoney(amount, currency)}</span>
      </span>
    </td>
  );
  const difference = total(all, 'difference');
  return (
    <table role="table" aria-label={`${t('finance.months.title')}, ${currency}`} className="mt-2 block w-full text-[13px] sm:table">
      <thead role="rowgroup" className="sr-only sm:not-sr-only sm:table-header-group">
        <tr role="row" className="text-xs text-muted-foreground">
          <th role="columnheader" scope="col" className="px-4 py-2 text-left font-medium">{t('finance.months.month')}</th>
          {columns.map((c) => <th key={c.key} role="columnheader" scope="col" className="px-4 py-2 text-right font-medium">{c.label}</th>)}
        </tr>
      </thead>
      <tbody role="rowgroup" className="block sm:table-row-group">
        {[...rows].reverse().map((r) => (
          <tr key={r.month} role="row" onClick={() => onOpen(r.month)} className={cn(rowClass, 'cursor-pointer transition-colors hover:bg-muted/60')}>
            <th role="rowheader" scope="row" className="col-span-2 text-left font-medium sm:px-4 sm:py-2">
              <button
                type="button"
                aria-label={t('finance.months.open').replace('{month}', monthName(r.month, 'long'))}
                onClick={(e) => { e.stopPropagation(); onOpen(r.month); }}
                className="whitespace-nowrap rounded hover:underline"
              >
                {monthName(r.month, 'short')}
              </button>
            </th>
            {cell(columns[0].label, r.moneyIn)}
            {cell(columns[1].label, r.moneyOut)}
            {cell(columns[2].label, r.difference, r.difference < 0)}
            {cell(columns[3].label, r.owed)}
          </tr>
        ))}
      </tbody>
      {all.length > 1 && (
        <tfoot role="rowgroup" className="block bg-muted/30 font-medium sm:table-footer-group">
          <tr role="row" className={rowClass}>
            <th role="rowheader" scope="row" className="col-span-2 text-left font-medium sm:px-4 sm:py-2">{t('finance.months.total')}</th>
            {cell(columns[0].label, total(all, 'moneyIn'))}
            {cell(columns[1].label, total(all, 'moneyOut'))}
            {cell(columns[2].label, difference, difference < 0)}
            {/* A debt is a state, not a flow: months of it do not add up. */}
            <td role="cell" className="hidden sm:table-cell sm:px-4 sm:py-2 sm:text-right">–</td>
          </tr>
        </tfoot>
      )}
    </table>
  );
}
