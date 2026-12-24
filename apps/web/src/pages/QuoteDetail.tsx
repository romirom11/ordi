/** One quote (Finance → Quotes): what the client was offered, how they answered, and the steps from a draft to an invoice. */
import { useEffect, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Ban, CheckCheck, Clock, Download, Eye, FilePlus2, Pencil, Receipt, Send, Trash2 } from 'lucide-react';
import { changeEndText, clientRequestPath, dealPath, invoicePath, projectPath, quotePath, type ChangeNotApplied, type ScopeInput } from '@ordi/shared';
import { api, ApiError } from '../lib/api';
import { useCan } from '../lib/auth';
import { useLocale, useT, extendDict } from '../lib/i18n';
import { Link, useNavigate, useSearchParams } from '../lib/router';
import { refreshFinance } from '../lib/financeCache';
import { usePageTitle } from '../lib/tabs';
import { formatDateTime } from '../lib/dates';
import { Button, Card, Input, Breadcrumbs, Skeleton, Spinner, fmtMoney, fmtDate, cn } from '../components/ui';
import { ConfirmDialog, Dialog, DialogBody, DialogFooter, toast } from '../components/overlays';
import { AssistantHere } from '../components/assistant/AssistantContext';
import '../components/crm/i18n';
import { CustomFieldsSection } from '../components/crm/CustomFieldsSection';
import { QueryFeedback } from '../components/QueryFeedback';
import { taskDraft } from '../components/finance/change/ChangeFields';
import { fill, wordsOf } from '../components/finance/change/words';
import { DocumentForm } from '../components/finance/DocumentForm';
import { fmtBillableHours } from '../components/finance/hours';
import {
  DocumentBrand, DocumentText, LineItems, MailNotConfigured, Notice, Parties, PublicLink, Timeline, TotalRow,
  type DocumentClient, type DocumentItem, type DocumentSend, type TimelineEvent,
} from '../components/finance/document';
import { SendButton, SendDialog, sendPreviewKey, useSendPreview } from '../components/finance/SendDialog';
import { DocumentStatus } from '../components/finance/status';
import { ScopeLines } from '../components/scope/ScopeLines';
import { useWorkspaceSettings } from '../components/finance/workspace';

extendDict({
  en: {
    'quote.notFound': 'Quote not found',
    'quote.edit': 'Edit quote',
    'quote.updated': 'Quote updated',
    'quote.sendTitle': 'Send quote {number}',
    'quote.sendAttached': '{file} attached, plus a link where the client can accept or decline.',
    'quote.sendFailed': 'Could not send the quote',
    'quote.mailNotConfigured': 'Outgoing email is not configured. Add a sender in Settings → Email to send quotes.',
    'quote.markSentTitle': 'Mark {number} as sent?',
    'quote.markSentBody': 'No email goes out. Use it when the client already has the quote another way. Its public link starts working, and its lines, currency and discount are fixed.',
    'quote.markedSent': 'Quote marked as sent',
    'quote.markSentFailed': 'Could not mark the quote as sent',
    'quote.convert': 'Create invoice',
    'quote.convertTitle': 'Create an invoice from {number}?',
    'quote.convertBody': 'The client has not answered online yet. The quote is marked as accepted, and a draft invoice is created with the same lines and amounts.',
    'quote.converted': 'Draft invoice created',
    'quote.convertFailed': 'Could not create the invoice',
    'quote.invoice': 'Invoice from this quote',
    'quote.deleteTitle': 'Delete quote {number}?',
    'quote.deleteDraft': 'This cannot be undone.',
    'quote.deleteSent': 'The client’s link stops working. This cannot be undone.',
    'quote.deleteInvoiced': 'The client’s link stops working, and the invoice made from the quote stays. This cannot be undone.',
    'quote.deleted': 'Quote deleted',
    'quote.deleteFailed': 'Could not delete the quote',
    'quote.declineComment': 'Why the client declined',
    'quote.created': 'Quote created',
    'quote.markedSentEvent': 'Marked as sent',
    'quote.acceptedByClient': 'Accepted by client',
    'quote.acceptedByUs': 'Marked as accepted',
    'quote.declinedByClient': 'Declined by client',
    'quote.expired': 'Expired',
    'quote.acceptedCode': 'Accepted {when}, confirmed by a code sent to {email}',
    'quote.acceptedLink': 'Accepted {when} from the link, the address was not confirmed',
    'quote.acceptedTeam': 'Accepted {when}, recorded by {name}',
    'quote.acceptedTeamUnnamed': 'Accepted {when}, recorded by a teammate',
    'quote.markAccepted': 'Mark as accepted',
    'quote.markAcceptedTitle': 'Mark {number} as accepted?',
    'quote.markAcceptedBody': 'For a client who agreed some other way than online. It is recorded under your name and cannot be undone.',
    'quote.markAcceptedNote': 'How they agreed (optional)',
    'quote.markAcceptedHint': 'By phone',
    'quote.markedAccepted': 'Quote marked as accepted',
    'quote.markAcceptedFailed': 'Could not mark the quote as accepted',
    'quote.codeSent': '{when}: the code to {email} was sent, not entered yet',
    'quote.codeWrong': '{when}: the code to {email} was sent, but entered wrong. Tries: {n}',
    'quote.codeFailed': '{when}: the code to {email} could not be sent:',
    'quote.codeCheck': 'check the email settings',
    'quote.noAddress': 'The client cannot accept online: there is no email address to send the confirmation code to.',
    'quote.addAddress': 'Add an email',
  },
  uk: {
    'quote.notFound': 'Пропозицію не знайдено',
    'quote.edit': 'Редагувати пропозицію',
    'quote.updated': 'Пропозицію оновлено',
    'quote.sendTitle': 'Надіслати пропозицію {number}',
    'quote.sendAttached': 'Додається {file} і посилання, за яким клієнт може прийняти або відхилити пропозицію.',
    'quote.sendFailed': 'Не вдалося надіслати пропозицію',
    'quote.mailNotConfigured': 'Вихідна пошта не налаштована. Додайте відправника в Налаштування → Пошта, щоб надсилати пропозиції.',
    'quote.markSentTitle': 'Позначити {number} надісланою?',
    'quote.markSentBody': 'Лист не надсилається. Це для випадку, коли клієнт уже отримав пропозицію інакше. Публічне посилання почне працювати, а позиції, валюту і знижку змінити вже не можна.',
    'quote.markedSent': 'Пропозицію позначено надісланою',
    'quote.markSentFailed': 'Не вдалося позначити пропозицію надісланою',
    'quote.convert': 'Створити рахунок',
    'quote.convertTitle': 'Створити рахунок за {number}?',
    'quote.convertBody': 'Клієнт ще не відповів онлайн. Пропозицію буде позначено прийнятою, і створиться чернетка рахунку з тими самими позиціями й сумами.',
    'quote.converted': 'Чернетку рахунку створено',
    'quote.convertFailed': 'Не вдалося створити рахунок',
    'quote.invoice': 'Рахунок за цією пропозицією',
    'quote.deleteTitle': 'Видалити пропозицію {number}?',
    'quote.deleteDraft': 'Скасувати це не можна.',
    'quote.deleteSent': 'Посилання клієнта перестане працювати. Скасувати це не можна.',
    'quote.deleteInvoiced': 'Посилання клієнта перестане працювати, а створений за пропозицією рахунок залишиться. Скасувати це не можна.',
    'quote.deleted': 'Пропозицію видалено',
    'quote.deleteFailed': 'Не вдалося видалити пропозицію',
    'quote.declineComment': 'Чому клієнт відхилив',
    'quote.created': 'Пропозицію створено',
    'quote.markedSentEvent': 'Позначено надісланою',
    'quote.acceptedByClient': 'Прийнято клієнтом',
    'quote.acceptedByUs': 'Позначено прийнятою',
    'quote.declinedByClient': 'Відхилено клієнтом',
    'quote.expired': 'Термін минув',
    'quote.acceptedCode': 'Прийнято {when}, підтверджено кодом, надісланим на {email}',
    'quote.acceptedLink': 'Прийнято {when} за посиланням, адресу не підтверджено',
    'quote.acceptedTeam': 'Прийнято {when}, позначив(ла) {name}',
    'quote.acceptedTeamUnnamed': 'Прийнято {when}, позначив хтось із команди',
    'quote.markAccepted': 'Позначити прийнятою',
    'quote.markAcceptedTitle': 'Позначити {number} прийнятою?',
    'quote.markAcceptedBody': 'Для клієнта, який погодився не онлайн. Це буде записано від вашого імені, скасувати не можна.',
    'quote.markAcceptedNote': 'Як погодився клієнт (необов’язково)',
    'quote.markAcceptedHint': 'Телефоном',
    'quote.markedAccepted': 'Пропозицію позначено прийнятою',
    'quote.markAcceptedFailed': 'Не вдалося позначити пропозицію прийнятою',
    'quote.codeSent': '{when}: код на {email} надіслано, ще не введено',
    'quote.codeWrong': '{when}: код на {email} надіслано, але введено неправильно. Спроб: {n}',
    'quote.codeFailed': '{when}: код на {email} не вдалося надіслати:',
    'quote.codeCheck': 'перевірте налаштування пошти',
    'quote.noAddress': 'Клієнт не може прийняти пропозицію онлайн: немає адреси, на яку надіслати код підтвердження.',
    'quote.addAddress': 'Додати адресу',
  },
});

interface Quote {
  id: string;
  kind?: 'quote' | 'change_order';
  number: string;
  status: string;
  version: number;
  companyId: string;
  companyName?: string | null;
  company?: DocumentClient | null;
  currency: string;
  language?: string | null;
  issueDate?: string | null;
  validUntil?: string | null;
  discountType?: string | null;
  discountValue?: number | string | null;
  taxRateLabel?: string | null;
  subtotal: number | string;
  taxTotal: number | string;
  total: number | string;
  publicToken: string;
  items: DocumentItem[];
  notes?: string | null;
  terms?: string | null;
  scope?: ScopeInput | null;
  customFields?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  sends: DocumentSend[];
  markedSentAt?: string | null;
  viewedAt?: string | null;
  acceptedAt?: string | null;
  /** The person who recorded the acceptance; null when the client accepted online. */
  acceptedBy?: string | null;
  acceptedByName?: string | null;
  acceptedEmail?: string | null;
  acceptedNote?: string | null;
  /** A code sent to acceptedEmail, the public link alone, or a teammate. */
  acceptedHow?: 'code' | 'link' | 'team' | null;
  /** What accepting online takes now; null when the quote is not open for it. */
  acceptsBy?: 'code' | 'link' | 'no_address' | null;
  /** The last code the client asked for, while nobody has accepted. */
  lastCode?: { at: string; email: string; sent: boolean; wrongTries: number } | null;
  declinedAt?: string | null;
  declineComment?: string | null;
  invoice?: { id: string; number: string } | null;
  /** Each only for someone who may open it. */
  deal?: { id: string; title: string } | null;
  project?: { id: string; name: string; key: string } | null;
  // A change order's own. What it brings to the project is null for who may not open that.
  hours?: string | null;
  showHours?: boolean;
  deadlineDays?: number | null;
  tasks?: { title: string; hours: number | null }[] | null;
  change?: { project: string | null; hours: number | null; days: number | null; endDate: string | null } | null;
  changeTasks?: { id: string; ref: string; title: string }[];
  request?: { id: string; title: string; text: string } | null;
  notApplied?: ChangeNotApplied | null;
}

export function QuoteDetailPage({ id }: { id: string }) {
  const say = useT();
  const locale = useLocale();
  const qc = useQueryClient();
  const can = useCan();
  const navigate = useNavigate();
  const [dialog, setDialog] = useState<'edit' | 'send' | 'markSent' | 'markAccepted' | 'convert' | 'delete' | null>(null);
  const [note, setNote] = useState('');
  const close = () => setDialog(null);
  const path = `/quotes/${id}`;
  const quote = useQuery({ queryKey: ['quote', id], queryFn: () => api.get<Quote>(path) });
  const isChange = quote.data?.kind === 'change_order';
  const t = wordsOf(quote.data?.kind, say);
  const preview = useSendPreview(path, can('finance.send'));
  const settings = useWorkspaceSettings().data?.invoiceSettings ?? {};
  usePageTitle(quote.data?.number);

  // From "Create and send": the letter opens as soon as it is written, once.
  const sending = useSearchParams().get('send') === '1';
  const ready = preview.data;
  useEffect(() => {
    if (!sending || !ready) return;
    navigate(quotePath(id), { replace: true });
    if (ready.mailConfigured) setDialog('send');
  }, [sending, ready, navigate, id]);

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ['quote', id] });
    qc.invalidateQueries({ queryKey: ['quotes'] });
    qc.invalidateQueries({ queryKey: sendPreviewKey(path) });
    // An accepted change order brings tasks, a new end and more budget to its project.
    if (quote.data?.kind === 'change_order') { refreshFinance(qc); for (const key of ['project', 'tasks']) qc.invalidateQueries({ queryKey: [key] }); }
  };
  const failed = (key: string) => (e: unknown) => { invalidate(); toast.error(e instanceof ApiError ? e.message : t(key)); };

  const save = useMutation({
    mutationFn: (patch: Record<string, unknown>) => api.patch(path, { ...patch, version: quote.data?.version }),
    onSuccess: () => { close(); toast(t('quote.updated')); invalidate(); },
    onError: failed('common.saveFailed'),
  });
  const pdf = useMutation({
    mutationFn: () => api.download(`${path}/pdf`, `${quote.data?.number ?? 'quote'}.pdf`),
    onError: (e) => toast.error(e instanceof ApiError ? e.message : t('finance.pdfFailed')),
  });
  const markSent = useMutation({
    mutationFn: () => api.post(`${path}/mark-sent`),
    onSuccess: () => { close(); toast(t('quote.markedSent')); invalidate(); },
    onError: failed('quote.markSentFailed'),
  });
  const markAccepted = useMutation({
    mutationFn: () => api.post(`${path}/mark-accepted`, { note: note.trim() || undefined }),
    onSuccess: () => { close(); toast(t('quote.markedAccepted')); invalidate(); },
    onError: failed('quote.markAcceptedFailed'),
  });
  const convert = useMutation({
    mutationFn: () => api.post<{ id: string }>(`${path}/convert`),
    onSuccess: (invoice) => {
      close();
      toast(t('quote.converted'));
      invalidate();
      qc.invalidateQueries({ queryKey: ['invoices'] });
      navigate(invoicePath(invoice.id));
    },
    onError: failed('quote.convertFailed'),
  });
  const remove = useMutation({
    mutationFn: () => api.del(path),
    onSuccess: () => {
      toast(t('quote.deleted'));
      invalidate();
      navigate(isChange && quote.data?.project ? `${projectPath(quote.data.project.id)}?section=scope` : '/finance');
    },
    onError: failed('quote.deleteFailed'),
  });

  if (quote.isLoading) {
    return (
      <div className="mx-auto max-w-4xl space-y-4 p-4 sm:p-8">
        <Skeleton className="h-4 w-20" />
        <Skeleton className="h-10 w-1/3" />
        <Skeleton className="h-48 w-full" />
      </div>
    );
  }
  const status = quote.error instanceof ApiError ? quote.error.status : 0;
  if (!quote.data || [401, 403, 404, 410].includes(status)) return <div className="p-4 sm:p-8">{
    status === 404
      ? <p role="alert" className="text-sm text-muted-foreground">{t('quote.notFound')}</p>
      : <QueryFeedback pending={quote.isFetching} onRetry={() => void quote.refetch()} />
  }</div>;

  const q = quote.data;
  const cur = q.currency;
  const accent = settings.accentColor || undefined;
  // Once the client answered or the term ran out, the quote is a record.
  const open = ['draft', 'sent', 'viewed'].includes(q.status);
  const draft = q.status === 'draft';
  const editable = can('finance.write') && open;
  const convertible = can('finance.write') && !q.invoice && ['sent', 'viewed', 'accepted'].includes(q.status);
  const hasDiscount = !!q.discountType && q.discountType !== 'none' && Number(q.discountValue ?? 0) > 0;
  const hasTax = Number(q.taxTotal) > 0;

  return (
    <div className="launcher-gap mx-auto w-full max-w-4xl p-4 sm:p-8">
      {quote.isError && <QueryFeedback stale pending={quote.isFetching} onRetry={() => void quote.refetch()} />}
      <Breadcrumbs className="mb-4" items={[{ label: t('nav.finance'), to: '/finance' }]} />
      <DocumentBrand />

      <div className="mb-6 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="font-mono text-2xl font-semibold tracking-tight" style={accent ? { color: accent } : undefined}>{q.number}</h1>
            <DocumentStatus status={q.status} accent={accent} />
            <AssistantHere page={{ entityType: 'quote', entityId: q.id, label: q.number }} />
          </div>
          <p className="mt-1.5 text-[13px] text-muted-foreground">
            {isChange && <>{t('change.one')} · </>}
            <Link to={`/companies/${q.companyId}`} className="hover:text-foreground hover:underline">{q.companyName ?? t('public.client')}</Link>
            {q.issueDate && <> · {t('public.issued')} {fmtDate(q.issueDate)}</>}
            {q.validUntil && <> · {t('public.validUntil')} {fmtDate(q.validUntil)}</>}
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          {editable && <Button size="sm" variant="outline" onClick={() => setDialog('edit')}><Pencil size={14} /> {t('common.edit')}</Button>}
          {can('finance.send') && open && <SendButton preview={preview} again={!draft} onClick={() => setDialog('send')} />}
          <Button size="sm" variant="outline" onClick={() => pdf.mutate()} disabled={pdf.isPending}>{pdf.isPending ? <Spinner className="h-3.5 w-3.5" /> : <Download size={14} />} PDF</Button>
          {can('finance.send') && draft && <Button size="sm" variant="outline" onClick={() => setDialog('markSent')}><CheckCheck size={14} /> {t('finance.markSent')}</Button>}
          {editable && !draft && <Button size="sm" variant="outline" onClick={() => { setNote(''); setDialog('markAccepted'); }}><CheckCheck size={14} /> {t('quote.markAccepted')}</Button>}
          {convertible && (
            // An accepted quote needs no question: the client has said yes, and the invoice is only a draft.
            // While the client is still to answer it says yes for them, so it stays quiet.
            <Button size="sm" variant={q.status === 'accepted' ? 'primary' : 'outline'} onClick={() => (q.status === 'accepted' ? convert.mutate() : setDialog('convert'))} disabled={convert.isPending}><Receipt size={14} /> {t('quote.convert')}</Button>
          )}
          {can('finance.delete') && <Button size="sm" variant="destructive" onClick={() => setDialog('delete')}><Trash2 size={14} /> {t('common.delete')}</Button>}
        </div>
      </div>

      {can('finance.send') && open && preview.data && !preview.data.mailConfigured && <MailNotConfigured>{t('quote.mailNotConfigured')}</MailNotConfigured>}

      {q.notApplied && <Notice>{t(`change.notApplied.${q.notApplied}`)}</Notice>}
      {(q.deal || q.project || q.invoice || isChange) && (
        <Card className="mb-6 space-y-1.5 px-4 py-2.5 text-[13px]">
          {q.deal && <LinkedRow label={t('crm.deal')}><Link to={dealPath(q.deal.id)} className="text-primary hover:underline">{q.deal.title}</Link></LinkedRow>}
          {q.project && <LinkedRow label={t('crm.project')}><Link to={projectPath(q.project.id)} className="text-primary hover:underline">{q.project.name}</Link></LinkedRow>}
          {isChange && <ChangeFacts quote={q} locale={locale} t={t} />}
          {q.invoice && <LinkedRow label={t('quote.invoice')}><Link to={invoicePath(q.invoice.id)} className="font-mono text-primary hover:underline">{q.invoice.number}</Link></LinkedRow>}
        </Card>
      )}
      {q.acceptedHow && q.acceptedAt && (
        <Card className="mb-6 flex items-start gap-2 px-4 py-2.5 text-[13px]">
          <CheckCheck size={15} className="mt-0.5 shrink-0 text-success" />
          <span className="min-w-0 break-words">{acceptedLine(q, t)}</span>
        </Card>
      )}
      {q.acceptsBy === 'no_address' && (
        <Notice>
          {t('quote.noAddress')} <Link to={`/companies/${q.companyId}`} className="text-primary hover:underline">{t('quote.addAddress')}</Link>
        </Notice>
      )}
      {q.lastCode && (q.lastCode.sent
        ? <Card className="mb-6 break-words px-4 py-2.5 text-[13px] text-muted-foreground">{codeLine(q.lastCode, t)}</Card>
        : <Notice>{codeLine(q.lastCode, t)} {can('settings.manage') ? <Link to="/settings/email" className="text-primary hover:underline">{t('quote.codeCheck')}</Link> : t('quote.codeCheck')}</Notice>
      )}
      {q.status === 'declined' && q.declineComment && (
        <Card className="mb-6 px-4 py-2.5 text-[13px]">
          <div className="text-muted-foreground">{t('quote.declineComment')}</div>
          <p className="mt-1 whitespace-pre-line break-words">{q.declineComment}</p>
        </Card>
      )}
      {!draft && <PublicLink path={`/q/${q.publicToken}`} />}

      <Parties client={q.company} companyId={q.companyId} companyName={q.companyName} />
      <LineItems items={q.items} currency={cur} />
      {q.scope && <Card className="mb-6 p-4"><ScopeLines scope={q.scope} className="text-[13px]" /></Card>}

      <div className="grid gap-6 md:grid-cols-2">
        <Timeline events={quoteTimeline(q, t)} />
        <Card className="p-4">
          <dl className="space-y-2 text-[13px]">
            {(hasDiscount || hasTax) && <TotalRow label={t('public.subtotal')} value={fmtMoney(q.subtotal, cur)} />}
            {hasDiscount && <TotalRow label={t('finance.discount')} value={q.discountType === 'percent' ? `${Number(q.discountValue)}%` : fmtMoney(q.discountValue ?? 0, cur)} />}
            {hasTax && <TotalRow label={q.taxRateLabel ? `${t('public.tax')} (${q.taxRateLabel})` : t('public.tax')} value={fmtMoney(q.taxTotal, cur)} />}
            <div className={cn((hasDiscount || hasTax) && 'border-t border-border pt-2')}>
              <TotalRow label={t('common.total')} value={fmtMoney(q.total, cur)} bold />
            </div>
          </dl>
        </Card>
      </div>

      <DocumentText notes={q.notes} terms={q.terms} editable={editable} onSave={(patch) => save.mutate(patch)} />
      {settings.footerNote && <p className="mt-4 whitespace-pre-line text-center text-[13px] italic text-muted-foreground">{settings.footerNote}</p>}

      {/* Internal, not part of the printable document */}
      <div className="mt-6">
        <CustomFieldsSection entityType="quotes" values={q.customFields} editable={editable} onSave={(customFields) => save.mutate({ customFields })} />
      </div>

      {/* Focus on the first field would open its calendar over the form. */}
      <Dialog open={dialog === 'edit'} onClose={close} title={`${t('quote.edit')} ${q.number}`} width={620} initialFocus="close">
        {dialog === 'edit' && (
          <DocumentForm
            kind="quote"
            mode="edit"
            itemsEditable={draft}
            initial={{
              companyId: q.companyId, issueDate: q.issueDate, endDate: q.validUntil, currency: cur, language: q.language,
              discountType: q.discountType, discountValue: q.discountValue, items: q.items, scope: q.scope,
              // Its tasks are for who may open the project; the rest of the form is not.
              ...(isChange && q.tasks ? { change: changeDraftOf(q) } : {}),
            }}
            pending={save.isPending}
            submitLabel={t('finance.saveChanges')}
            onCancel={close}
            onSubmit={(v, { itemsChanged }) => save.mutate({
              issueDate: v.issueDate, validUntil: v.endDate, language: v.language,
              // The offer travels only while it may change; the API refuses it afterwards.
              ...(draft ? { currency: v.currency, discountType: v.discountType, discountValue: v.discountValue, ...(isChange ? v.change : { scope: v.scope }), ...(itemsChanged ? { items: v.items } : {}) } : {}),
            })}
          />
        )}
      </Dialog>

      <SendDialog
        open={dialog === 'send'}
        onClose={close}
        path={path}
        preview={preview.data}
        onSettled={invalidate}
        title={t('quote.sendTitle').replace('{number}', q.number)}
        attachedNote={t('quote.sendAttached').replace('{file}', preview.data?.attachment ?? `${q.number}.pdf`)}
        failed={t('quote.sendFailed')}
      />

      <ConfirmDialog
        open={dialog === 'markSent'} onClose={close} onConfirm={() => markSent.mutate()} pending={markSent.isPending}
        title={t('quote.markSentTitle').replace('{number}', q.number)} body={t('quote.markSentBody')} confirmLabel={t('finance.markSent')}
      />
      <Dialog open={dialog === 'markAccepted'} onClose={close} title={t('quote.markAcceptedTitle').replace('{number}', q.number)} width={400}>
        <DialogBody onSubmit={(e) => { e.preventDefault(); if (!markAccepted.isPending) markAccepted.mutate(); }}>
          <p className="text-[13px] text-muted-foreground">{t('quote.markAcceptedBody')}</p>
          <label className="mt-3 block text-[13px]">
            <span className="mb-1 block text-muted-foreground">{t('quote.markAcceptedNote')}</span>
            <Input value={note} maxLength={500} placeholder={t('quote.markAcceptedHint')} onChange={(e) => setNote(e.target.value)} />
          </label>
          <DialogFooter>
            <Button type="button" variant="ghost" size="sm" onClick={close}>{t('common.cancel')}</Button>
            <Button type="submit" size="sm" disabled={markAccepted.isPending}>{t('quote.markAccepted')}</Button>
          </DialogFooter>
        </DialogBody>
      </Dialog>
      <ConfirmDialog
        open={dialog === 'convert'} onClose={close} onConfirm={() => convert.mutate()} pending={convert.isPending}
        title={t('quote.convertTitle').replace('{number}', q.number)} body={t('quote.convertBody')} confirmLabel={t('quote.convert')}
      />
      <ConfirmDialog
        open={dialog === 'delete'} onClose={close} onConfirm={() => remove.mutate()} pending={remove.isPending} danger
        title={t('quote.deleteTitle').replace('{number}', q.number)}
        body={t(q.invoice ? 'quote.deleteInvoiced' : draft ? 'quote.deleteDraft' : isChange && q.status === 'accepted' ? 'change.deleteAccepted' : 'quote.deleteSent')} confirmLabel={t('common.delete')}
      />
    </div>
  );
}

const changeDraftOf = (q: Quote) => ({
  hours: q.hours == null ? '' : String(Number(q.hours)), days: q.deadlineDays ? String(q.deadlineDays) : '', showHours: !!q.showHours,
  tasks: (q.tasks ?? []).map((x) => taskDraft(x.title, x.hours)),
});

/** What it does to the project, and what the client reads of that. */
function ChangeFacts({ quote: q, locale, t }: { quote: Quote; locale: string; t: (k: string) => string }) {
  const end = q.change && changeEndText(q.change, locale);
  const hours = q.hours ? fmtBillableHours(Number(q.hours)) : null;
  const planned = q.changeTasks?.length ? [] : q.tasks ?? [];
  return (
    <>
      {q.request && q.project && <LinkedRow label={t('change.request')}><Link to={clientRequestPath(q.project.id, q.request.id)} className="text-primary hover:underline">{q.request.title || q.request.text.slice(0, 80)}</Link></LinkedRow>}
      {end && <LinkedRow label={t('change.end')}>{end}</LinkedRow>}
      {hours && <LinkedRow label={t('change.hours')}>{fill(t(q.showHours ? 'change.hoursClient' : 'change.hoursTeam'), { hours })}</LinkedRow>}
      {!!q.changeTasks?.length && (
        <LinkedRow label={t('common.tasks')}>{q.changeTasks.map((x) => <span key={x.id} className="block"><Link to={`${projectPath(q.project!.id)}/tasks/${x.id}`} className="hover:underline"><span className="font-mono text-xs text-muted-foreground">{x.ref}</span> {x.title}</Link></span>)}</LinkedRow>
      )}
      {planned.length > 0 && (
        <LinkedRow label={t('change.tasks')}>{planned.map((x, i) => <span key={i} className="block">{x.title}{x.hours ? <span className="text-muted-foreground"> · {fmtBillableHours(x.hours)}</span> : null}</span>)}</LinkedRow>
      )}
    </>
  );
}

/** How sure the acceptance is: the team relies on it when they start the work. */
function acceptedLine(q: Quote, t: (k: string) => string): string {
  const key = q.acceptedHow === 'code' ? 'quote.acceptedCode' : q.acceptedHow === 'link' ? 'quote.acceptedLink' : q.acceptedByName ? 'quote.acceptedTeam' : 'quote.acceptedTeamUnnamed';
  return t(key).replace('{when}', formatDateTime(q.acceptedAt)).replace('{email}', q.acceptedEmail ?? '').replace('{name}', q.acceptedByName ?? '')
    + (q.acceptedNote ? `: ${q.acceptedNote}` : '');
}

/** Why the client may be stuck. */
function codeLine(code: NonNullable<Quote['lastCode']>, t: (k: string) => string): string {
  return t(!code.sent ? 'quote.codeFailed' : code.wrongTries ? 'quote.codeWrong' : 'quote.codeSent')
    .replace('{when}', formatDateTime(code.at)).replace('{email}', code.email).replace('{n}', String(code.wrongTries));
}

function LinkedRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <span className="min-w-0 break-words text-right">{children}</span>
    </div>
  );
}

function quoteTimeline(q: Quote, t: (k: string) => string): TimelineEvent[] {
  const events: TimelineEvent[] = [{ label: t('quote.created'), date: q.createdAt, icon: <FilePlus2 size={13} /> }];
  if (q.markedSentAt) events.push({ label: t('quote.markedSentEvent'), date: q.markedSentAt, icon: <CheckCheck size={13} /> });
  for (const s of q.sends) events.push({ label: s.to ? `${t('finance.timelineSent')} · ${s.to}` : t('finance.timelineSent'), date: s.at, icon: <Send size={13} /> });
  if (q.viewedAt) events.push({ label: t('finance.timelineViewed'), date: q.viewedAt, icon: <Eye size={13} /> });
  if (q.acceptedAt) events.push({ label: t(q.acceptedBy ? 'quote.acceptedByUs' : 'quote.acceptedByClient'), date: q.acceptedAt, icon: <CheckCheck size={13} />, tone: 'success' });
  // One declined before answers were logged: nothing changes a closed quote, so its last change is the answer.
  if (q.status === 'declined') events.push({ label: t('quote.declinedByClient'), date: q.declinedAt ?? q.updatedAt, icon: <Ban size={13} />, tone: 'destructive' });
  if (q.status === 'expired') events.push({ label: t('quote.expired'), date: q.validUntil ?? q.updatedAt, icon: <Clock size={13} /> });
  return events;
}
