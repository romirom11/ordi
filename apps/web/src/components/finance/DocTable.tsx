/** The list of invoices or of quotes: sortable, two lines a row on a phone, a context menu on each. */
import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Copy, ExternalLink, FileStack, Link2, Receipt } from 'lucide-react';
import { invoicePath, quotePath } from '@ordi/shared';
import { api, appOrigin } from '../../lib/api';
import { useOpen } from '../../lib/router';
import { useTabs } from '../../lib/tabs';
import { useT, extendDict } from '../../lib/i18n';
import { EmptyState, Skeleton, fmtMoney, fmtDate, cn } from '../ui';
import { ContextMenu, toast, type ContextMenuEntry } from '../overlays';
import { SortHeader, sortRows, useStatusRank, useTableSort } from '../tableSort';
import type { FinanceCompany } from './companies';
import type { QueryView } from './queryState';
import { LoadFailed } from './notices';
import { StatusPill } from './status';

extendDict({
  en: {
    'finance.openInNewTab': 'Open in new tab',
    'finance.copyLink': 'Copy link',
    'finance.copyPublicLink': 'Copy public link',
    'finance.linkCopied': 'Link copied',
    'finance.colNumber': 'Number',
  },
  uk: {
    'finance.openInNewTab': 'Відкрити в новій вкладці',
    'finance.copyLink': 'Скопіювати посилання',
    'finance.copyPublicLink': 'Скопіювати публічне посилання',
    'finance.linkCopied': 'Посилання скопійовано',
    'finance.colNumber': 'Номер',
  },
});

function copyToClipboard(text: string, msg: string) {
  navigator.clipboard?.writeText(text).then(() => toast(msg)).catch(() => toast.error(msg));
}

export interface Company { id: string; name: string; defaultCurrency?: string }
export interface DocRow {
  id: string;
  number?: string | null;
  kind?: string | null;
  companyId?: string | null;
  companyName?: string | null;
  status?: string | null;
  total?: number | string | null;
  currency?: string | null;
  dueDate?: string | null;
  validUntil?: string | null;
  is_overdue?: boolean;
  publicToken?: string | null;
  sentAt?: string | null;
}

/** Lifecycle order per document kind, so the status column sorts by progress. */
const INVOICE_STATUS_ORDER = ['draft', 'sent', 'viewed', 'partially_paid', 'overdue', 'paid', 'canceled'];
const QUOTE_STATUS_ORDER = ['draft', 'sent', 'viewed', 'accepted', 'declined', 'expired'];

type DocSortKey = 'number' | 'company' | 'status' | 'date' | 'total';

export const docsEmpty = (d: unknown): boolean => (d as DocRow[]).length === 0;

/** `mixed`: quotes and change orders in one list, so the latter say what they are. `noneTitle` and no hint when a filter left none. */
export function DocTable({ rows, view, onRetry, retrying, kind, companies, mixed, noneTitle }: {
  rows: DocRow[]; view: QueryView; onRetry: () => void; retrying: boolean;
  kind: 'invoice' | 'quote'; companies?: FinanceCompany[]; mixed?: boolean; noneTitle?: string;
}) {
  const t = useT();
  const tabs = useTabs();
  const open = useOpen();
  // The list endpoints return companyId only – resolve names client-side.
  const companyName = (r: DocRow): string | null =>
    r.companyName ?? (r.companyId ? companies?.find((c) => c.id === r.companyId)?.name ?? null : null);

  const { sort, toggle: toggleSort } = useTableSort<DocSortKey>({
    key: `ordi:view:finance.${kind}s.sort`,
    keys: ['number', 'company', 'status', 'date', 'total'],
  });
  const statusRank = useStatusRank(kind === 'invoice' ? INVOICE_STATUS_ORDER : QUOTE_STATUS_ORDER);
  const sorted = useMemo(() => sortRows(rows, sort, (r, key) => {
    switch (key) {
      case 'number': return r.number?.toLowerCase() || null;
      case 'company': return companyName(r)?.toLowerCase() || null;
      case 'status': {
        const s = (kind === 'invoice' && r.is_overdue) ? 'overdue' : r.status;
        return s ? statusRank.get(s) ?? null : null;
      }
      case 'date': return (kind === 'invoice' ? r.dueDate : r.validUntil) ?? null;
      case 'total': return r.total != null ? Number(r.total) : null;
    }
  }), [rows, sort, statusRank, kind, companies]);

  if (view === 'loading') {
    return (
      <div className="overflow-hidden rounded-xl border border-border">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className={cn('flex items-center gap-3 px-4 py-3', i > 0 && 'border-t border-border')}>
            <Skeleton className="h-4 w-20" />
            <Skeleton className="h-4 w-32" />
            <Skeleton className="h-5 w-16 rounded-full" />
            <Skeleton className="ml-auto h-4 w-20" />
          </div>
        ))}
      </div>
    );
  }
  if (view === 'error') return <LoadFailed onRetry={onRetry} retrying={retrying} />;
  if (rows.length === 0) {
    return kind === 'invoice'
      ? <EmptyState icon={<Receipt size={20} />} title={t('public.noInvoices')} hint={t('finance.noInvoicesHint')} />
      : <EmptyState icon={<FileStack size={20} />} title={noneTitle ?? t('public.noQuotes')} hint={noneTitle ? undefined : t('finance.noQuotesHint')} />;
  }
  return (
    <div className="overflow-hidden rounded-xl border border-border bg-card">
      {/* The lists never had a header – these double as the sort controls.
        * Below sm a row is two lines – company and amount first, then number,
        * status and date – so the company never collapses to nothing; the
        * header keeps the two sorts that still have a column. */}
      <div className="flex items-center gap-3 border-b border-border bg-muted/30 px-4 py-2 text-[11px]">
        <SortHeader label={t('finance.colNumber')} sortKey="number" sort={sort} onToggle={toggleSort} className="hidden w-28 shrink-0 sm:flex" />
        <SortHeader label={t('common.company')} sortKey="company" sort={sort} onToggle={toggleSort} className="min-w-0 flex-1" />
        <SortHeader label={t('common.status')} sortKey="status" sort={sort} onToggle={toggleSort} className="hidden w-24 shrink-0 sm:flex" />
        <SortHeader
          label={kind === 'invoice' ? t('finance.dueDate') : t('public.validUntil')}
          sortKey="date" sort={sort} onToggle={toggleSort} className="hidden w-20 shrink-0 justify-end sm:flex"
        />
        <SortHeader label={t('public.amount')} sortKey="total" sort={sort} onToggle={toggleSort} className="w-24 shrink-0 justify-end" />
      </div>
      {sorted.map((r, i) => {
        const overdue = kind === 'invoice' && (r.is_overdue || r.status === 'overdue');
        const detailUrl = kind === 'invoice' ? invoicePath(r.id) : quotePath(r.id);
        const row = (
          <div
            role="button"
            tabIndex={0}
            onClick={(e) => open(detailUrl, e)}
            onAuxClick={(e) => open(detailUrl, e)}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(detailUrl, e); } }}
            className={cn(
              'row-enter grid w-full cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 px-4 py-2.5 text-left transition-colors duration-150 hover:bg-muted/60 sm:flex sm:gap-3',
              i > 0 && 'border-t border-border',
            )}
            style={{ ['--i' as string]: Math.min(i, 10) }}
          >
            <span className="order-1 min-w-0 truncate text-[13px] font-medium sm:order-2 sm:flex-1">{companyName(r) ?? '–'}{mixed && r.kind === 'change_order' && <span className="font-normal text-muted-foreground"> · {t('change.one')}</span>}</span>
            <span className="order-2 text-right text-[13px] font-semibold tabular-nums sm:order-5 sm:w-24 sm:shrink-0">{fmtMoney(r.total ?? 0, r.currency ?? 'USD')}</span>
            <span className="order-3 col-span-2 flex min-w-0 items-center gap-2 sm:contents">
              <span className="min-w-0 truncate font-mono text-xs text-muted-foreground sm:order-1 sm:w-28 sm:shrink-0">{r.number ?? r.id.slice(0, 8)}</span>
              <span className="flex shrink-0 sm:order-3 sm:w-24"><StatusPill status={r.status} overdue={overdue} /></span>
              <span className="ml-auto shrink-0 text-right text-xs text-muted-foreground tabular-nums sm:order-4 sm:ml-0 sm:w-20">
                {fmtDate(kind === 'invoice' ? r.dueDate : r.validUntil)}
              </span>
            </span>
          </div>
        );
        const menu: ContextMenuEntry[] = [
          { key: 'open', label: t('finance.openInNewTab'), icon: <ExternalLink size={14} />, onSelect: () => tabs?.openInNewTab(detailUrl) },
          { key: 'copy', label: t('finance.copyLink'), icon: <Copy size={14} />, onSelect: () => copyToClipboard(`${appOrigin()}${detailUrl}`, t('finance.linkCopied')) },
          ...(r.publicToken && r.status !== 'draft' && !(r.status === 'canceled' && !r.sentAt)
            ? [{ key: 'copyPublic', label: t('finance.copyPublicLink'), icon: <Link2 size={14} />, onSelect: () => copyToClipboard(`${appOrigin()}/${kind === 'invoice' ? 'i' : 'q'}/${r.publicToken}`, t('finance.linkCopied')) } as ContextMenuEntry]
            : []),
        ];
        return <ContextMenu key={r.id} items={menu}>{row}</ContextMenu>;
      })}
    </div>
  );
}
