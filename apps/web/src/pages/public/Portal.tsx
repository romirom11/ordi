import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api';
import { Card, Badge, Skeleton, fmtMoney, fmtDate } from '../../components/ui';
import { useT } from '../../lib/i18n';

const STATUS_COLORS: Record<string, string> = {
  draft: '#6b7280', sent: '#3b82f6', viewed: '#8b5cf6', partially_paid: '#f59e0b', paid: '#22c55e',
  canceled: '#ef4444', accepted: '#22c55e', declined: '#ef4444', expired: '#6b7280',
};
function color(s?: string | null): string { return (s && STATUS_COLORS[s]) || '#6b7280'; }

interface PortalDoc {
  number: string;
  /** The document's public page, as a path. */
  link: string;
  status?: string | null;
  total?: number | string | null;
  currency?: string | null;
  dueDate?: string | null;
  validUntil?: string | null;
}
interface Portal {
  companyName?: string | null;
  company?: { name?: string | null } | null;
  workspaceName?: string | null;
  invoices?: PortalDoc[];
  quotes?: PortalDoc[];
}

export function PortalPage({ token }: { token: string }) {
  const t = useT();
  const portal = useQuery({ queryKey: ['portal', token], queryFn: () => api.get<Portal>(`/portal/${token}`), retry: false });

  if (portal.isLoading) return <Frame><Skeleton className="h-64 w-full" /></Frame>;
  if (portal.isError || !portal.data) return <Frame><Card className="p-10 text-center text-sm text-muted-foreground">{t('public.portalInvalid')}</Card></Frame>;

  const p = portal.data;
  const name = p.companyName ?? p.company?.name ?? t('public.clientPortal');
  const invoices = p.invoices ?? [];
  const quotes = p.quotes ?? [];

  return (
    <Frame>
      <div className="mb-6">
        <h1 className="text-2xl font-semibold">{name}</h1>
        {p.workspaceName && <p className="mt-1 text-sm text-muted-foreground">{p.workspaceName}</p>}
      </div>

      <DocList title={t('finance.invoices')} docs={invoices} dateKey="dueDate" empty={t('public.noInvoices')} />
      <div className="h-6" />
      <DocList title={t('finance.quotes')} docs={quotes} dateKey="validUntil" empty={t('public.noQuotes')} />
    </Frame>
  );
}

function DocList({ title, docs, dateKey, empty }: { title: string; docs: PortalDoc[]; dateKey: 'dueDate' | 'validUntil'; empty: string }) {
  const t = useT();
  return (
    <Card className="overflow-hidden">
      <div className="border-b border-border px-4 py-2 text-sm font-medium">{title}</div>
      {docs.length === 0 ? (
        <p className="px-4 py-6 text-center text-sm text-muted-foreground">{empty}</p>
      ) : (
        <div className="divide-y divide-border">
          {docs.map((d) => (
            // Below sm a row is two lines: number and amount, then status and date.
            <a key={d.link} href={d.link} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 px-4 py-2.5 text-sm hover:bg-muted/60 sm:flex">
              <span className="truncate font-medium">{d.number}</span>
              <span className="whitespace-nowrap text-right tabular-nums sm:order-4 sm:min-w-24">{fmtMoney(d.total ?? 0, d.currency ?? 'USD')}</span>
              <span className="flex sm:order-2"><Badge color={color(d.status)}>{t(`public.status.${d.status ?? 'sent'}`, t('common.unknown', 'Unknown'))}</Badge></span>
              <span className="whitespace-nowrap text-right text-muted-foreground sm:order-3 sm:ml-auto">{fmtDate(d[dateKey])}</span>
            </a>
          ))}
        </div>
      )}
    </Card>
  );
}

function Frame({ children }: { children: ReactNode }) {
  return <div className="min-h-screen bg-background px-4 py-10"><div className="mx-auto max-w-2xl">{children}</div></div>;
}
