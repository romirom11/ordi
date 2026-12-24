/**
 * The parts an invoice's page and a quote's page share: the issuer's branding,
 * the parties, the lines, the timeline and the wording. What only one of them
 * has (payments, the client's answer) stays on its own page.
 */
import type { ReactNode } from 'react';
import { AlertTriangle, ExternalLink } from 'lucide-react';
import { appOrigin } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { openExternal } from '../../lib/desktop';
import { useT, extendDict } from '../../lib/i18n';
import { Link } from '../../lib/router';
import { InlineEdit } from '../crm/detail';
import { Card, fmtDate, fmtMoney, cn } from '../ui';
import { useWorkspaceSettings } from './workspace';

extendDict({
  en: {
    'finance.timeline': 'Timeline',
    'finance.timelineSent': 'Sent to client',
    'finance.timelineViewed': 'Viewed by client',
    'finance.mailNotConfiguredShort': 'Email is not configured (Settings → Email)',
    'finance.mailSettings': 'Open email settings',
    'finance.resend': 'Send again',
    'finance.markSent': 'Mark as sent',
    'finance.notes': 'Notes',
    'finance.terms': 'Terms',
    'finance.from': 'From',
    'finance.billTo': 'Bill to',
    'finance.taxId': 'Tax ID',
    'finance.noRequisites': 'No requisites yet – add them on the company page.',
    'finance.noIssuerRequisites': 'Add your requisites in Settings → Invoices.',
    'finance.addNotes': 'Add notes…',
    'finance.addTerms': 'Add terms…',
    'finance.pdfFailed': 'Could not download the PDF',
  },
  uk: {
    'finance.timeline': 'Хронологія',
    'finance.timelineSent': 'Надіслано клієнту',
    'finance.timelineViewed': 'Переглянуто клієнтом',
    'finance.mailNotConfiguredShort': 'Пошта не налаштована (Налаштування → Пошта)',
    'finance.mailSettings': 'Відкрити налаштування пошти',
    'finance.resend': 'Надіслати ще раз',
    'finance.markSent': 'Позначити надісланим',
    'finance.notes': 'Примітки',
    'finance.terms': 'Умови',
    'finance.from': 'Постачальник',
    'finance.billTo': 'Платник',
    'finance.taxId': 'Код',
    'finance.noRequisites': 'Реквізитів ще немає – додайте їх на сторінці компанії.',
    'finance.noIssuerRequisites': 'Додайте свої реквізити в Налаштування → Рахунки.',
    'finance.addNotes': 'Додати примітки…',
    'finance.addTerms': 'Додати умови…',
    'finance.pdfFailed': 'Не вдалося завантажити PDF',
  },
});

export interface DocumentClient { name?: string | null; billingEmail?: string | null; legalName?: string | null; taxId?: string | null; address?: string | null }
export interface DocumentItem { id?: string; description?: string | null; quantity?: number | string; unitPrice?: number | string; amount?: number | string; taxRateId?: string | null }
/** One email the document went out in. */
export interface DocumentSend { at: string; to: string | null; actorId?: string | null }

/** The issuer's logo, name and accent line, as on the PDF. */
export function DocumentBrand() {
  const brand = useWorkspaceSettings().data;
  const settings = brand?.invoiceSettings ?? {};
  const showLogo = settings.showLogo !== false && !!brand?.logo;
  return (
    <>
      <div className="mb-3 flex items-center gap-3">
        {showLogo && <img src={brand!.logo!} alt="" className="h-9 w-auto max-w-[160px] object-contain" />}
        {brand?.name && <span className="text-[15px] font-semibold">{brand.name}</span>}
      </div>
      <div className="mb-4 h-1 w-full rounded-full" style={{ backgroundColor: settings.accentColor || 'hsl(var(--border))' }} />
    </>
  );
}

/** Something the document cannot do until somebody acts. */
export function Notice({ children }: { children: ReactNode }) {
  return (
    <div className="mb-6 flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-[13px]">
      <AlertTriangle size={15} className="mt-0.5 shrink-0 text-warning" />
      <div>{children}</div>
    </div>
  );
}

export function MailNotConfigured({ children }: { children: ReactNode }) {
  const t = useT();
  const can = useCan();
  return (
    <Notice>
      {children}
      {can('settings.manage') && <> <Link to="/settings/email" className="text-primary hover:underline">{t('finance.mailSettings')}</Link></>}
    </Notice>
  );
}

/** The page the client opens. The link is absolute: inside the desktop shell a relative one points at tauri://localhost. */
export function PublicLink({ path }: { path: string }) {
  const t = useT();
  const url = `${appOrigin()}${path}`;
  return (
    <Card className="mb-6 flex items-center justify-between gap-3 px-4 py-2.5 text-[13px]">
      <span className="text-muted-foreground">{t('finance.publicLink')}</span>
      <a
        href={url}
        target="_blank"
        rel="noreferrer"
        onClick={(e) => { e.preventDefault(); openExternal(url); }}
        className="inline-flex min-w-0 items-center gap-1 text-primary hover:underline"
      >
        <span className="truncate">{url}</span> <ExternalLink size={13} className="shrink-0" />
      </a>
    </Card>
  );
}

/** The issuer's requisites (Settings → Invoices) and the client's (company page). */
export function Parties({ client, companyId, companyName }: { client?: DocumentClient | null; companyId?: string | null; companyName?: string | null }) {
  const t = useT();
  const brand = useWorkspaceSettings().data;
  const from = brand?.legalDetails ?? {};
  const filled = (lines: (string | null | undefined)[]) => lines.filter((v): v is string => !!v && !!v.trim());
  const fromLines = filled([from.taxId ? `${t('finance.taxId')}: ${from.taxId}` : null, from.address, from.email, from.phone]);
  const clientLines = filled([client?.taxId ? `${t('finance.taxId')}: ${client.taxId}` : null, client?.address, client?.billingEmail]);
  return (
    <div className="mb-6 grid gap-4 text-[13px] sm:grid-cols-2">
      <Card className="p-4">
        <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-faint">{t('finance.from')}</div>
        <div className="font-medium">{from.legalName || brand?.name || 'ordi'}</div>
        {fromLines.length
          ? <div className="mt-0.5 whitespace-pre-line text-xs leading-relaxed text-muted-foreground">{fromLines.join('\n')}</div>
          : <Link to="/settings/invoices" className="mt-0.5 block text-xs text-muted-foreground hover:text-foreground hover:underline">{t('finance.noIssuerRequisites')}</Link>}
      </Card>
      <Card className="p-4">
        <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-faint">{t('finance.billTo')}</div>
        <div className="font-medium">{client?.legalName || client?.name || companyName || t('public.client')}</div>
        {client?.legalName && client.legalName !== client.name && <div className="text-xs text-muted-foreground">{client.name}</div>}
        {clientLines.length
          ? <div className="mt-0.5 whitespace-pre-line text-xs leading-relaxed text-muted-foreground">{clientLines.join('\n')}</div>
          : companyId
            ? <Link to={`/companies/${companyId}`} className="mt-0.5 block text-xs text-muted-foreground hover:text-foreground hover:underline">{t('finance.noRequisites')}</Link>
            : null}
      </Card>
    </div>
  );
}

/** On a phone the quantity and price move under the description: four columns pushed the amount off the screen. */
export function LineItems({ items, currency }: { items: DocumentItem[]; currency: string }) {
  const t = useT();
  return (
    <Card className="mb-6 overflow-hidden">
      <table className="w-full text-[13px]">
        <thead>
          <tr className="border-b border-border text-left text-xs text-muted-foreground">
            <th className="px-4 py-2 font-medium">{t('public.description')}</th>
            <th className="hidden px-4 py-2 text-right font-medium sm:table-cell">{t('public.qty')}</th>
            <th className="hidden px-4 py-2 text-right font-medium sm:table-cell">{t('finance.unitPrice')}</th>
            <th className="px-4 py-2 text-right font-medium">{t('public.amount')}</th>
          </tr>
        </thead>
        <tbody>
          {items.length === 0 && <tr><td colSpan={4} className="px-4 py-6 text-center text-muted-foreground">{t('finance.noLineItems')}</td></tr>}
          {items.map((it, i) => (
            <tr key={it.id ?? String(i)} className="border-b border-border/70 align-top last:border-0">
              <td className="px-4 py-2.5">
                <span className="whitespace-pre-line break-words">{it.description ?? '–'}</span>
                <div className="mt-0.5 text-xs tabular-nums text-muted-foreground sm:hidden">{Number(it.quantity ?? 0)} × {fmtMoney(it.unitPrice ?? 0, currency)}</div>
              </td>
              <td className="hidden px-4 py-2.5 text-right tabular-nums text-muted-foreground sm:table-cell">{Number(it.quantity ?? 0)}</td>
              <td className="hidden px-4 py-2.5 text-right tabular-nums text-muted-foreground sm:table-cell">{fmtMoney(it.unitPrice ?? 0, currency)}</td>
              <td className="whitespace-nowrap px-4 py-2.5 text-right font-medium tabular-nums">{fmtMoney(it.amount ?? Number(it.quantity ?? 0) * Number(it.unitPrice ?? 0), currency)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}

export interface TimelineEvent { label: string; date?: string | null; icon: ReactNode; tone?: 'success' | 'destructive' | 'muted' }

/** What happened to the document, oldest first; an event without a date comes before the dated ones. */
export function Timeline({ events }: { events: TimelineEvent[] }) {
  const t = useT();
  const timeline = [...events].sort((a, b) => {
    if (!a.date && !b.date) return 0;
    if (!a.date) return -1;
    if (!b.date) return 1;
    return new Date(a.date).getTime() - new Date(b.date).getTime();
  });
  return (
    <Card className="overflow-hidden">
      <div className="border-b border-border px-4 py-2.5 text-[13px] font-medium">{t('finance.timeline')}</div>
      <div className="p-4">
        {timeline.length === 0 ? (
          <p className="text-[13px] text-muted-foreground">{t('finance.noPayments')}</p>
        ) : (
          <ul className="space-y-0">
            {timeline.map((ev, i) => (
              <li key={i} className="relative flex gap-3 pb-4 last:pb-0">
                {i < timeline.length - 1 && <span className="absolute left-[11px] top-6 h-[calc(100%-8px)] w-px bg-border" aria-hidden />}
                <span className={cn('grid h-6 w-6 shrink-0 place-items-center rounded-full', ev.tone === 'success' ? 'bg-success/15 text-success' : ev.tone === 'destructive' ? 'bg-destructive/15 text-destructive' : 'bg-muted text-muted-foreground')}>
                  {ev.icon}
                </span>
                <div className="min-w-0 flex-1 pt-0.5">
                  <div className="text-[13px] font-medium">{ev.label}</div>
                  {ev.date && <div className="text-xs text-muted-foreground tabular-nums">{fmtDate(ev.date)}</div>}
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Card>
  );
}

/** Notes and terms: printed on the PDF and the public page, editable in place. */
export function DocumentText({ notes, terms, editable, onSave }: {
  notes?: string | null; terms?: string | null; editable: boolean; onSave: (patch: { notes?: string; terms?: string }) => void;
}) {
  const t = useT();
  return (
    <div className="mt-6 grid gap-4 text-[13px] sm:grid-cols-2">
      <Card className="p-4">
        <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-faint">{t('finance.notes')}</div>
        <InlineEdit
          value={notes}
          editable={editable}
          multiline
          rows={3}
          placeholder={editable ? t('finance.addNotes') : '–'}
          onSave={(v) => onSave({ notes: v ?? '' })}
        />
      </Card>
      <Card className="p-4">
        <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-faint">{t('finance.terms')}</div>
        <InlineEdit
          value={terms}
          editable={editable}
          multiline
          rows={3}
          placeholder={editable ? t('finance.addTerms') : '–'}
          onSave={(v) => onSave({ terms: v ?? '' })}
        />
      </Card>
    </div>
  );
}

export function TotalRow({ label, value, bold, accent }: { label: string; value: string; bold?: boolean; accent?: boolean }) {
  return (
    <div className="flex items-center justify-between">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className={cn('tabular-nums', bold ? 'text-base font-semibold' : 'font-medium', accent && 'text-destructive')}>{value}</dd>
    </div>
  );
}
