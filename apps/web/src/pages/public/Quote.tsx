import { useState, type ReactNode } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../../lib/api';
import { Button, Badge, Card, Textarea, Skeleton } from '../../components/ui';
import { Check, X, Download } from 'lucide-react';
import { ScopeLines, type ScopeText } from '../../components/scope/ScopeLines';
import { useT, extendDict, I18nProvider, guessLocale } from '../../lib/i18n';
import { changeEndText, documentDate, documentMoney, documentNumber, quotedProject } from '@ordi/shared';
import { AcceptByCode, refusalOf, type MaskedAddress } from './AcceptByCode';

extendDict({
  en: { 'public.taxId': 'Tax ID', 'public.discount': 'Discount', 'public.decisionFailed': 'Your answer was not saved. Please try again.', 'public.quoteChanged': 'The quote was changed after you opened it. Please read it again, then answer.',
    'public.noAddress': 'Accepting takes a code sent by email, and {issuer} has no email address for you yet. Ask them to add it.',
    'public.fromName': 'From {name}',
    'public.ask': 'Ask a question',
    'public.change': 'Change order', 'public.changeTo': 'Change to the project{project}', 'public.changeEnd': 'End of the project', 'public.changeHours': 'Hours',
    'public.changeAccepted': 'You have accepted this change. Thank you!', 'public.changeDeclined': 'You have declined this change.', 'public.changeDecline': 'Decline this change?', 'public.changeClosed': 'This change is no longer open for an answer.',
    'public.changeChanged': 'The text was changed after you opened it. Please read it again, then answer.' },
  uk: { 'public.taxId': 'Код', 'public.discount': 'Знижка', 'public.decisionFailed': 'Відповідь не збережено. Спробуйте ще раз.', 'public.quoteChanged': 'Пропозицію змінили після того, як ви її відкрили. Перегляньте її ще раз і дайте відповідь.',
    'public.noAddress': 'Щоб прийняти пропозицію, потрібен код із листа, а {issuer} ще не має вашої електронної адреси. Попросіть додати її.',
    'public.fromName': 'Від: {name}',
    'public.ask': 'Поставити запитання',
    'public.change': 'Зміна до проєкту', 'public.changeTo': 'Зміна до проєкту{project}', 'public.changeEnd': 'Завершення проєкту', 'public.changeHours': 'Годин',
    'public.changeAccepted': 'Ви прийняли цю зміну. Дякуємо!', 'public.changeDeclined': 'Ви відхилили цю зміну.', 'public.changeDecline': 'Відхилити цю зміну?', 'public.changeClosed': 'На цю зміну вже не можна відповісти.',
    'public.changeChanged': 'Текст змінили після того, як ви його відкрили. Перегляньте його ще раз і дайте відповідь.' },
});

const STATUS_COLORS: Record<string, string> = {
  draft: '#6b7280', sent: '#3b82f6', viewed: '#8b5cf6', accepted: '#22c55e', declined: '#ef4444', expired: '#6b7280',
};

interface PubItem { description?: string | null; quantity?: number | string; unitPrice?: number | string; amount?: number | string }
interface Requisites { legalName?: string | null; taxId?: string | null; address?: string | null; email?: string | null; phone?: string | null }
/** GET /q/:token – the same nested shape as the public invoice payload. */
interface PubQuotePayload {
  quote: {
    number?: string | null;
    status?: string | null;
    version: number;
    currency?: string | null;
    issueDate?: string | null;
    validUntil?: string | null;
    language?: string | null;
    subtotal?: number | string | null;
    taxTotal?: number | string | null;
    total?: number | string | null;
    discountType?: string | null;
    discountValue?: number | string | null;
    taxRateLabel?: string | null;
    notes?: string | null;
    terms?: string | null;
    scope?: ScopeText | null;
  };
  /** Of a change order: the project it changes and what its author leaves in for the client. */
  change?: { project: string | null; hours: number | null; days: number | null; endDate: string | null } | null;
  /** What accepting takes; null once the quote is decided. */
  acceptance?: { code: boolean; addresses: MaskedAddress[] } | null;
  /** Where the client can ask about the quote. */
  questionsTo?: string | null;
  items?: PubItem[];
  company?: { name?: string | null; legalName?: string | null; taxId?: string | null; address?: string | null } | null;
  workspace?: { name?: string | null; logo?: string | null; legalDetails?: Requisites | null } | null;
  invoiceSettings?: { accentColor?: string | null; showLogo?: boolean } | null;
}

export function PublicQuotePage({ token }: { token: string }) {
  const t = useT();
  const quote = useQuery({ queryKey: ['publicQuote', token], queryFn: () => api.get<PubQuotePayload>(`/q/${token}`), retry: false });

  if (quote.isLoading) return <Frame><Skeleton className="h-96 w-full" /></Frame>;
  // Coming back from the mail app reads the quote again; losing the network then must not take the page away.
  if (!quote.data || (quote.error instanceof ApiError && quote.error.status === 404)) return <Frame><Card className="p-10 text-center text-sm text-muted-foreground">{t('public.quoteInvalid')}</Card></Frame>;

  // Labelled in the language the quote was issued in, like its PDF.
  return (
    <I18nProvider locale={quote.data.quote.language ?? guessLocale()}>
      <QuoteDocument token={token} data={quote.data} />
    </I18nProvider>
  );
}

function QuoteDocument({ token, data }: { token: string; data: PubQuotePayload }) {
  const t = useT();
  const qc = useQueryClient();
  const [open, setOpen] = useState<'accept' | 'decline' | null>(null);
  const [comment, setComment] = useState('');
  const reload = () => qc.invalidateQueries({ queryKey: ['publicQuote', token] });
  const decide = useMutation({
    mutationFn: ({ decision, code }: { decision: 'accept' | 'decline'; code?: string }) => api.post(`/q/${token}/decision`, { decision, code, comment: decision === 'decline' ? comment : undefined, version: data.quote.version, endDate: data.change?.endDate }),
    // The page was opened before the mail server was set: the way on is the code, not the same button again.
    onError: (e) => { if (refusalOf(e)?.code === 'code_required') setOpen('accept'); },
    // Also when it failed: the quote may have been answered or have expired meanwhile.
    onSettled: () => reload(),
  });

  const { quote: q, items = [], company, workspace, invoiceSettings, acceptance, questionsTo, change } = data;
  /** The same line said of a change order. */
  const said = (key: 'quote' | 'quoteAccepted' | 'quoteDeclined' | 'quoteClosed' | 'quoteChanged') => t(`public.${change ? key.replace('quote', 'change') : key}`);
  const cur = q.currency ?? 'USD';
  // As its PDF and the emails write them, whatever language this browser speaks.
  const money = (amount: number | string) => documentMoney(amount, cur, q.language);
  const day = (date?: string | null) => documentDate(date, q.language);
  const number = (n?: number | string | null) => documentNumber(n, q.language);
  const changes = change ? ([[t('public.changeEnd'), changeEndText(change, q.language ?? 'en')], [t('public.changeHours'), change.hours === null ? null : number(change.hours)]] as const).filter(([, value]) => value) : [];
  const client = company?.name ?? t('public.client');
  const issuer = workspace?.name ?? '';
  const from = workspace?.legalDetails ?? {};
  const accent = invoiceSettings?.accentColor || undefined;
  const showLogo = invoiceSettings?.showLogo !== false && !!workspace?.logo;
  const hasDiscount = !!q.discountType && q.discountType !== 'none' && Number(q.discountValue ?? 0) > 0;
  const hasTax = Number(q.taxTotal ?? 0) > 0;
  const decided = q.status === 'accepted' || q.status === 'declined';
  const canDecide = q.status === 'sent' || q.status === 'viewed';
  const ask = questionsTo ? `mailto:${encodeURIComponent(questionsTo).replace('%40', '@')}?subject=${encodeURIComponent(`${said('quote')} ${q.number ?? ''}`)}` : null;
  const askLink = ask && <a href={ask} className="inline-flex min-h-8 items-center text-[13px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline">{t('public.ask')}</a>;
  const refused = refusalOf(decide.error)?.code === 'code_required' ? null : decide.error;
  const requisites = (r: { taxId?: string | null; address?: string | null; email?: string | null; phone?: string | null } | null | undefined) =>
    [r?.taxId ? `${t('public.taxId')}: ${r.taxId}` : null, r?.address, r?.email, r?.phone].filter((v): v is string => !!v && !!v.trim());

  return (
    <Frame>
      <Card className="overflow-hidden p-5 sm:p-8">
        {accent && <div className="-mx-5 -mt-5 mb-6 h-1.5 sm:-mx-8 sm:-mt-8 sm:mb-8" style={{ backgroundColor: accent }} />}
        <div className="mb-8 flex items-start justify-between gap-4">
          <div className="min-w-0">
            {showLogo && <img src={workspace!.logo!} alt={issuer} className="mb-2 h-10 w-auto max-w-[180px] object-contain" />}
            <h1 className="text-2xl font-semibold" style={accent ? { color: accent } : undefined}>{said('quote')} <span className="whitespace-nowrap">{q.number ?? ''}</span></h1>
            {issuer && <p className="mt-1 text-sm text-muted-foreground">{t('public.fromName').replace('{name}', () => issuer)}</p>}
          </div>
          <Badge color={(q.status && STATUS_COLORS[q.status]) || '#6b7280'}>{t(`public.status.${q.status ?? 'draft'}`, t('common.unknown', 'Unknown'))}</Badge>
        </div>

        <div className="mb-8 grid grid-cols-2 gap-4 text-sm sm:grid-cols-3">
          <div>
            <div className="text-xs uppercase tracking-wide text-muted-foreground">{t('public.from')}</div>
            <div className="mt-1 font-medium">{from.legalName || issuer}</div>
            {requisites(from).map((l, i) => <div key={i} className="text-xs text-muted-foreground">{l}</div>)}
          </div>
          <div>
            <div className="text-xs uppercase tracking-wide text-muted-foreground">{t('public.preparedFor')}</div>
            <div className="mt-1 font-medium">{company?.legalName || client}</div>
            {company?.legalName && company.legalName !== client && <div className="text-xs text-muted-foreground">{client}</div>}
            {requisites(company).map((l, i) => <div key={i} className="whitespace-pre-line text-xs text-muted-foreground">{l}</div>)}
          </div>
          <div className="col-span-2 sm:col-span-1 sm:text-right">
            <div className="text-muted-foreground">{t('public.issued')} {day(q.issueDate)}</div>
            {q.validUntil && <div className="text-muted-foreground">{t('public.validUntil')} {day(q.validUntil)}</div>}
          </div>
        </div>

        {change && (
          <div className="mb-6 text-sm">
            <h2 className="text-base font-semibold">{t('public.changeTo').replace('{project}', () => quotedProject(change.project, q.language ?? 'en'))}</h2>
            {changes.map(([label, value]) => <p key={label} className="mt-1"><span className="text-muted-foreground">{label}:</span> {value}</p>)}
          </div>
        )}

        {/* As on the team's page: on a phone four columns push the amount off the card. */}
        <table className="mb-6 w-full text-sm">
          <thead>
            <tr className="border-b border-border text-left text-xs text-muted-foreground">
              <th className="py-2 pr-4 font-medium">{t('public.description')}</th>
              <th className="hidden whitespace-nowrap py-2 pl-6 text-right font-medium sm:table-cell">{t('public.qty')}</th>
              <th className="hidden whitespace-nowrap py-2 pl-6 text-right font-medium sm:table-cell">{t('public.price')}</th>
              <th className="whitespace-nowrap py-2 pl-4 text-right font-medium sm:pl-6">{t('public.amount')}</th>
            </tr>
          </thead>
          <tbody>
            {items.map((it, i) => (
              <tr key={String(i)} className="border-b border-border align-top last:border-0">
                <td className="py-2 pr-4">
                  <span className="whitespace-pre-line [overflow-wrap:anywhere]">{it.description ?? '–'}</span>
                  <div className="mt-0.5 text-xs tabular-nums text-muted-foreground sm:hidden">{number(it.quantity)} × {money(it.unitPrice ?? 0)}</div>
                </td>
                <td className="hidden whitespace-nowrap py-2 pl-6 text-right tabular-nums sm:table-cell">{number(it.quantity)}</td>
                <td className="hidden whitespace-nowrap py-2 pl-6 text-right tabular-nums sm:table-cell">{money(it.unitPrice ?? 0)}</td>
                <td className="whitespace-nowrap py-2 pl-4 text-right tabular-nums sm:pl-6">{money(it.amount ?? Number(it.quantity ?? 0) * Number(it.unitPrice ?? 0))}</td>
              </tr>
            ))}
          </tbody>
        </table>

        <div className="ml-auto max-w-xs space-y-1.5 text-sm">
          {(hasDiscount || hasTax) && <SumRow label={t('public.subtotal')} value={money(q.subtotal ?? 0)} />}
          {hasDiscount && (
            <SumRow label={t('public.discount')} value={q.discountType === 'percent' ? `${number(q.discountValue)}%` : money(q.discountValue ?? 0)} />
          )}
          {hasTax && (
            <SumRow label={q.taxRateLabel ? `${t('public.tax')} (${q.taxRateLabel})` : t('public.tax')} value={money(q.taxTotal ?? 0)} />
          )}
          <SumRow label={t('common.total')} value={money(q.total ?? 0)} bold />
        </div>

        {q.scope && <div className="mt-8 border-t border-border pt-6"><ScopeLines scope={q.scope} className="text-sm" /></div>}

        {(q.notes || q.terms) && (
          <div className="mt-8 space-y-2 border-t border-border pt-4 text-xs text-muted-foreground">
            {q.notes && <p className="whitespace-pre-line">{q.notes}</p>}
            {q.terms && <p className="whitespace-pre-line">{q.terms}</p>}
          </div>
        )}

        <div className="mt-8 border-t border-border pt-6">
          {decided || decide.isSuccess ? (
            <div className="rounded-md bg-muted/60 p-4 text-center text-sm">
              {q.status === 'declined' || (q.status !== 'accepted' && decide.variables?.decision === 'decline')
                ? said('quoteDeclined')
                : said('quoteAccepted')}
            </div>
          ) : canDecide ? (
            open === 'accept' && acceptance?.code && acceptance.addresses.length ? (
              <AcceptByCode
                path={`/q/${token}`}
                version={q.version}
                change={!!change}
                addresses={acceptance.addresses}
                accept={(code) => decide.mutate({ decision: 'accept', code })}
                pending={decide.isPending}
                error={refused}
                ask={ask}
                clearError={decide.reset}
                onStale={reload}
                onCancel={() => { decide.reset(); setOpen(null); }}
              />
            ) : (
              <div>
                {acceptance?.code && !acceptance.addresses.length && <p className="mb-4 text-sm">{t('public.noAddress').replace('{issuer}', issuer)}</p>}
                <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                  <Button
                    onClick={() => { decide.reset(); if (acceptance?.code) setOpen('accept'); else decide.mutate({ decision: 'accept' }); }}
                    disabled={decide.isPending || (acceptance?.code && !acceptance.addresses.length)}
                  ><Check size={15} /> {t('public.accept')}</Button>
                  <Button variant="outline" onClick={() => setOpen((v) => (v === 'decline' ? null : 'decline'))} disabled={decide.isPending}><X size={15} /> {t('public.decline')}</Button>
                  {askLink}
                </div>
                {open === 'decline' && (
                  <div className="mt-3 space-y-2">
                    <Textarea value={comment} onChange={(e) => setComment(e.target.value)} rows={3} placeholder={t('public.declineCommentPlaceholder')} />
                    <Button variant="destructive" size="sm" onClick={() => decide.mutate({ decision: 'decline' })} disabled={decide.isPending}>{t(change ? 'public.changeDecline' : 'public.confirmDecline')}</Button>
                  </div>
                )}
                {refused && <p role="alert" className="mt-3 text-sm text-destructive">{refusalOf(refused)?.code === 'quote_changed' ? said('quoteChanged') : t('public.decisionFailed')}</p>}
              </div>
            )
          ) : (
            <div className="text-center text-sm text-muted-foreground">
              <p>{said('quoteClosed')}</p>
              {askLink}
            </div>
          )}
        </div>
      </Card>
      <div className="mt-5 flex justify-center print:hidden">
        <a
          href={`/api/v1/q/${token}/pdf`} target="_blank" rel="noreferrer"
          className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-card px-4 py-2 text-sm font-medium shadow-sm transition-colors hover:bg-muted"
        >
          <Download size={15} /> {t('finance.downloadPdf')}
        </a>
      </div>
    </Frame>
  );
}

function Frame({ children }: { children: ReactNode }) {
  return <div className="min-h-screen bg-background px-4 py-10"><div className="mx-auto max-w-2xl">{children}</div></div>;
}
function SumRow({ label, value, bold }: { label: string; value: string; bold?: boolean }) {
  return (
    <div className="flex items-center justify-between">
      <span className="text-muted-foreground">{label}</span>
      <span className={bold ? 'font-semibold tabular-nums' : 'tabular-nums'}>{value}</span>
    </div>
  );
}
