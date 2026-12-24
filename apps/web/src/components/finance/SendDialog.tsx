/**
 * Emailing an invoice or a quote: the button, and the dialog that shows from
 * whom, to whom and in which words before anything goes out.
 */
import { useState } from 'react';
import { useMutation, useQuery, type UseQueryResult } from '@tanstack/react-query';
import { AlertTriangle, Mail, Paperclip, Send } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import { useT, extendDict } from '../../lib/i18n';
import { Button, Input, Select, Spinner, Textarea, Tooltip, cn } from '../ui';
import { Dialog, DialogBody, DialogFooter, toast } from '../overlays';

extendDict({
  en: {
    'finance.sentTo': 'Sent to {to}',
    'finance.sendFrom': 'From',
    'finance.sendTo': 'To',
    'finance.sendSubject': 'Subject',
    'finance.sendMessage': 'Message',
    'finance.sendConfirm': 'Send to {to}',
    'finance.sendNoRecipient': 'This company has no billing email. Enter an address here or set it on the company page.',
    'finance.sendInvalidEmail': 'Enter a valid email address.',
    'finance.sending': 'Sending…',
  },
  uk: {
    'finance.sentTo': 'Надіслано на {to}',
    'finance.sendFrom': 'Від',
    'finance.sendTo': 'Кому',
    'finance.sendSubject': 'Тема',
    'finance.sendMessage': 'Текст листа',
    'finance.sendConfirm': 'Надіслати на {to}',
    'finance.sendNoRecipient': 'У компанії немає email для рахунків. Введіть адресу тут або задайте її на сторінці компанії.',
    'finance.sendInvalidEmail': 'Введіть коректну email-адресу.',
    'finance.sending': 'Надсилаємо…',
  },
});

/** GET /invoices/:id/send-preview, and the same for a quote: what the dialog confirms. */
export interface SendPreview {
  mailConfigured: boolean;
  from: string | null;
  /** The default sender for documents, preselected; `senders` is every address it can go from. */
  senderId: string | null;
  senders: { id: string; name: string; from: string }[];
  to: string | null;
  subject: string;
  body: string;
  link: string;
  attachment: string;
  canSend: boolean;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const sendPreviewKey = (path: string) => ['send-preview', path];

/** Loaded with the page, so the button already knows whether mail can go out at all. `path` is the document's API path. */
export function useSendPreview(path: string, enabled: boolean) {
  return useQuery({ queryKey: sendPreviewKey(path), queryFn: () => api.get<SendPreview>(`${path}/send-preview`), enabled });
}

export function SendButton({ preview, again, onClick }: { preview: UseQueryResult<SendPreview>; again: boolean; onClick: () => void }) {
  const t = useT();
  if (preview.data && !preview.data.mailConfigured) {
    return (
      <Tooltip label={t('finance.mailNotConfiguredShort')}>
        <span className="inline-flex">
          <Button size="sm" variant="outline" disabled><Send size={14} /> {t('common.send')}</Button>
        </span>
      </Tooltip>
    );
  }
  // An edit changes the amount the letter names: wait for the new text.
  return (
    <Button size="sm" variant="outline" onClick={onClick} disabled={preview.isFetching}>
      <Send size={14} /> {again ? t('finance.resend') : t('common.send')}
    </Button>
  );
}

interface SendProps {
  onClose: () => void;
  /** The document's API path, e.g. /quotes/<id>. */
  path: string;
  preview?: SendPreview;
  /** After a send and after a failed one: the mail may have gone out either way. */
  onSettled: () => void;
  /** What the client gets with the letter, in the document's own words. */
  attachedNote: string;
  /** Shown when the failure has no message of its own. */
  failed: string;
}

export function SendDialog({ open, title, ...props }: SendProps & { open: boolean; title: string }) {
  return (
    <Dialog open={open} onClose={props.onClose} title={title} width={520}>
      {open && <SendForm {...props} />}
    </Dialog>
  );
}

function SendForm({ onClose, path, preview, onSettled, attachedNote, failed }: SendProps) {
  const t = useT();
  const [shown] = useState(preview);
  const [mail, setMail] = useState({ to: preview?.to ?? '', subject: preview?.subject ?? '', body: preview?.body ?? '', senderId: preview?.senderId ?? '' });
  const send = useMutation({
    mutationFn: () => api.post<{ delivery?: { to: string } }>(`${path}/send`, {
      to: mail.to.trim(),
      // Only words somebody changed travel; the standard letter is written by
      // the server, so it names the amount the PDF has.
      subject: mail.subject === shown?.subject ? undefined : mail.subject.trim() || undefined,
      body: mail.body === shown?.body ? undefined : mail.body.trim() || undefined,
      senderId: mail.senderId || undefined,
    }),
    onSuccess: (r) => {
      onClose();
      toast(t('finance.sentTo').replace('{to}', r?.delivery?.to ?? mail.to.trim()));
      onSettled();
    },
    // The API's message names the real cause (no SMTP, a rejected address,
    // a connection refused) – show it rather than a generic failure.
    onError: (e) => { onSettled(); toast.error(e instanceof ApiError ? e.message : failed); },
  });
  return (
    <DialogBody
      onSubmit={(e) => { e.preventDefault(); if (EMAIL_RE.test(mail.to.trim())) send.mutate(); }}
    >
      <div className="grid grid-cols-[64px,1fr] items-center gap-x-3 gap-y-2 text-[13px]">
        <label className="text-xs font-medium text-muted-foreground" htmlFor="send-from">{t('finance.sendFrom')}</label>
        {(preview?.senders.length ?? 0) > 1 ? (
          <Select id="send-from" value={mail.senderId} onChange={(e) => setMail((m) => ({ ...m, senderId: e.target.value }))}>
            {preview!.senders.map((s) => <option key={s.id} value={s.id}>{s.name} – {s.from}</option>)}
          </Select>
        ) : (
          <span id="send-from" className="truncate text-muted-foreground">{preview?.from ?? '–'}</span>
        )}
        <label className="text-xs font-medium text-muted-foreground" htmlFor="send-to">{t('finance.sendTo')}</label>
        <Input
          id="send-to"
          autoFocus
          type="email"
          value={mail.to}
          onChange={(e) => setMail((m) => ({ ...m, to: e.target.value }))}
          placeholder="client@example.com"
          className={cn(mail.to.trim() && !EMAIL_RE.test(mail.to.trim()) && 'border-destructive')}
        />
        <label className="text-xs font-medium text-muted-foreground" htmlFor="send-subject">{t('finance.sendSubject')}</label>
        <Input id="send-subject" value={mail.subject} onChange={(e) => setMail((m) => ({ ...m, subject: e.target.value }))} />
      </div>
      {!preview?.to && !mail.to.trim() && (
        <p className="text-xs text-warning">{t('finance.sendNoRecipient')}</p>
      )}
      {mail.to.trim() && !EMAIL_RE.test(mail.to.trim()) && (
        <p className="text-xs text-destructive">{t('finance.sendInvalidEmail')}</p>
      )}
      <div className="space-y-1">
        <label className="text-xs font-medium text-muted-foreground" htmlFor="send-body">{t('finance.sendMessage')}</label>
        <Textarea id="send-body" rows={4} value={mail.body} onChange={(e) => setMail((m) => ({ ...m, body: e.target.value }))} className="w-full" />
      </div>
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Paperclip size={12} className="shrink-0" /> {attachedNote}
      </p>
      {/* The failure stays on screen until the next attempt: a toast is
          gone by the time a 10-second SMTP timeout has been read. */}
      {send.isError && (
        <div className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          <AlertTriangle size={14} className="mt-0.5 shrink-0" />
          <span>{send.error instanceof ApiError ? send.error.message : failed}</span>
        </div>
      )}
      <DialogFooter>
        <Button type="button" variant="ghost" size="sm" onClick={onClose} disabled={send.isPending}>{t('common.cancel')}</Button>
        <Button type="submit" size="sm" disabled={send.isPending || !EMAIL_RE.test(mail.to.trim())}>
          {send.isPending ? <><Spinner /> {t('finance.sending')}</> : <><Mail size={14} /> {EMAIL_RE.test(mail.to.trim()) ? t('finance.sendConfirm').replace('{to}', mail.to.trim()) : t('common.send')}</>}
        </Button>
      </DialogFooter>
    </DialogBody>
  );
}
