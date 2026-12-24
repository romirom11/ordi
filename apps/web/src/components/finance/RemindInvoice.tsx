/**
 * "Remind" on an overdue invoice: the letter ordi would write, to change and
 * send. Everything shown comes from the server, which sends the same
 * (finance/payment-reminder.ts); what changed meanwhile is refused.
 */
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, BellRing, Mail } from 'lucide-react';
import { ApiError, api } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { extendDict, useT } from '../../lib/i18n';
import { Link } from '../../lib/router';
import { Dialog, DialogBody, DialogFooter, toast } from '../overlays';
import { Button, Input, Skeleton, Spinner, Textarea, fmtDate } from '../ui';
import { QueryFeedback } from '../QueryFeedback';

extendDict({
  en: {
    'remind.action': 'Remind',
    'remind.title': 'Remind about {number}',
    'remind.to': 'To',
    'remind.subject': 'Subject',
    'remind.body': 'Message',
    'remind.above': 'The letter opens with',
    'remind.under': 'Then a button that opens the invoice.',
    'remind.last': 'The last reminder went out on {date}.',
    'remind.send': 'Send the reminder',
    'remind.sending': 'Sending…',
    'remind.sent': 'Reminder is on its way to {to}',
    'remind.failed': 'Could not send the reminder',
    'remind.changed': 'The invoice changed while you were looking. Check the reminder again.',
    'remind.blocked.not_overdue': 'This invoice is not overdue any more.',
    'remind.blocked.no_email': 'The client has no billing email.',
    'remind.blocked.no_email.fix': 'Add it on the client page',
    'remind.blocked.mail_not_configured': 'Outgoing email is not set up. Add a sender in Settings → Email.',
    'remind.blocked.reminded_recently': 'Another one can go out three days after it.',
  },
  uk: {
    'remind.action': 'Нагадати',
    'remind.title': 'Нагадати про {number}',
    'remind.to': 'Кому',
    'remind.subject': 'Тема',
    'remind.body': 'Текст листа',
    'remind.above': 'Лист починається так',
    'remind.under': 'Далі кнопка, що відкриває рахунок.',
    'remind.last': 'Останнє нагадування пішло {date}.',
    'remind.send': 'Надіслати нагадування',
    'remind.sending': 'Надсилаємо…',
    'remind.sent': 'Нагадування надсилається на {to}',
    'remind.failed': 'Не вдалося надіслати нагадування',
    'remind.changed': 'Поки ви дивилися, рахунок змінився. Перевірте нагадування ще раз.',
    'remind.blocked.not_overdue': 'Цей рахунок уже не прострочений.',
    'remind.blocked.no_email': 'У клієнта немає email для рахунків.',
    'remind.blocked.no_email.fix': 'Додайте його на сторінці клієнта',
    'remind.blocked.mail_not_configured': 'Вихідна пошта не налаштована. Додайте відправника в Налаштування → Пошта.',
    'remind.blocked.reminded_recently': 'Наступне можна надіслати через три дні після нього.',
  },
});

interface ReminderPreview {
  /** Stands for this very letter; null while none can go out. */
  rev: string | null;
  to: string | null;
  subject: string;
  body: string;
  owedLine: string;
  note: string;
  owed: number;
  lastReminder: { at: string; byHand: boolean } | null;
  blocked: 'not_overdue' | 'no_email' | 'mail_not_configured' | 'reminded_recently' | null;
}

/** The button with its dialog; nothing for an invoice that is not overdue or a person who may not send. */
export function RemindInvoiceButton({ id, number, companyId, overdue }: { id: string; number: string; companyId?: string | null; overdue: boolean }) {
  const t = useT();
  const can = useCan();
  const [open, setOpen] = useState(false);
  if (!overdue || !can('finance.read') || !can('finance.send')) return null;
  return (
    <>
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}><BellRing size={14} /> {t('remind.action')}</Button>
      <Dialog open={open} onClose={() => setOpen(false)} title={t('remind.title').replace('{number}', number)} width={520}>
        {open && <Remind id={id} companyId={companyId} onClose={() => setOpen(false)} />}
      </Dialog>
    </>
  );
}

function Remind({ id, companyId, onClose }: { id: string; companyId?: string | null; onClose: () => void }) {
  const t = useT();
  const qc = useQueryClient();
  // Null: ordi's own words, which follow the invoice until somebody changes them.
  const [subject, setSubject] = useState<string | null>(null);
  const [body, setBody] = useState<string | null>(null);
  const q = useQuery({ queryKey: ['invoice-reminder', id], queryFn: () => api.get<ReminderPreview>(`/invoices/${id}/reminder-preview`), gcTime: 0 });
  const p = q.data;
  const send = useMutation({
    mutationFn: (seen: ReminderPreview) => api.post<{ to: string }>(`/invoices/${id}/remind`, {
      rev: seen.rev, subject: subject ?? seen.subject, body: body ?? seen.body,
    }),
    onSuccess: ({ to }) => {
      toast(t('remind.sent').replace('{to}', to));
      void qc.invalidateQueries({ queryKey: ['invoice', id] });
      void qc.invalidateQueries({ queryKey: ['suggestions'] });
      onClose();
    },
    onError: () => { void q.refetch(); void qc.invalidateQueries({ queryKey: ['invoice', id] }); },
  });
  const failure = send.error instanceof ApiError
    ? ((send.error.details as { code?: string } | undefined)?.code === 'preview_changed' ? t('remind.changed') : send.error.message)
    : t('remind.failed');

  if (!p) return <DialogBody>{q.isError ? <QueryFeedback pending={q.isFetching} onRetry={() => void q.refetch()} /> : <Skeleton className="h-48" />}</DialogBody>;
  const last = p.lastReminder && t('remind.last').replace('{date}', fmtDate(p.lastReminder.at));
  const [subjectText, bodyText] = [subject ?? p.subject, body ?? p.body];
  return (
    <DialogBody onSubmit={(e) => { e.preventDefault(); if (!p.blocked && !send.isPending && subjectText.trim() && bodyText.trim()) send.mutate(p); }}>
      {p.blocked ? (
        <div role="alert" className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-[13px]">
          <AlertTriangle size={14} className="mt-0.5 shrink-0 text-warning" aria-hidden />
          <p>
            {p.blocked === 'reminded_recently' && `${last} `}{t(`remind.blocked.${p.blocked}`)}
            {p.blocked === 'no_email' && companyId && <> <Link to={`/companies/${companyId}`} className="text-primary hover:underline">{t('remind.blocked.no_email.fix')}</Link></>}
          </p>
        </div>
      ) : (
        <>
          <p className="break-words text-[13px]"><span className="text-muted-foreground">{t('remind.to')}:</span> {p.to}</p>
          <label className="block space-y-1">
            <span className="text-xs font-medium text-muted-foreground">{t('remind.subject')}</span>
            <Input value={subjectText} maxLength={500} onChange={(e) => setSubject(e.target.value)} />
          </label>
          <div className="space-y-1 text-[13px]">
            <p className="text-xs font-medium text-muted-foreground">{t('remind.above')}</p>
            <p>{p.owedLine}</p>
          </div>
          <label className="block space-y-1">
            <span className="text-xs font-medium text-muted-foreground">{t('remind.body')}</span>
            <Textarea rows={4} className="w-full" value={bodyText} onChange={(e) => setBody(e.target.value)} />
          </label>
          <p className="text-xs text-muted-foreground">{t('remind.under')}{last && ` ${last}`}</p>
        </>
      )}
      {send.isError && <p role="alert" className="break-words text-xs text-destructive">{failure}</p>}
      <DialogFooter>
        <Button type="button" variant="ghost" size="sm" onClick={onClose} disabled={send.isPending}>{t('common.cancel')}</Button>
        <Button type="submit" size="sm" disabled={!!p.blocked || send.isPending || q.isFetching || !subjectText.trim() || !bodyText.trim()}>
          {send.isPending ? <><Spinner /> {t('remind.sending')}</> : <><Mail size={14} /> {t('remind.send')}</>}
        </Button>
      </DialogFooter>
    </DialogBody>
  );
}
