/**
 * Social touches on a lead or a company (content plan 2026-11-30-001, U7):
 * the comments and replies from the content plan linked to them, and the
 * replies they sent back, DMs included – what, where, when, status, link.
 *
 * A touch of a brand the reader cannot open comes from the API without its
 * topic and links (`hidden`), and shows as channel, date and status only.
 * "Log a reply" records what a lead wrote back, with an optional follow-up.
 */
import { useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ExternalLink, EyeOff, MessageSquareReply, MessagesSquare, Plus } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import { Link } from '../../lib/router';
import { useT } from '../../lib/i18n';
import { Button, EmptySection, Input, Spinner, Textarea, cn, fmtDate } from '../ui';
import { DateTimeField } from '../DatePicker';
import { Dialog, toast } from '../overlays';
import { SearchSelect } from '../SearchSelect';
import { NetworkIcon } from '../content/shared';
import { fill } from '../content/i18n';
import { salesActivityStatusLabel, useContacts, useSocialTouches, type SocialTouch } from './shared';
import { SectionHeader } from './detail';
import './touchesI18n';

/** Where a reply comes from, as the network kinds the content plan uses; free text beyond these. */
const REPLY_CHANNELS = ['linkedin', 'x', 'email', 'telegram', 'instagram'] as const;

function toLocalInput(date: Date): string {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

function contactName(c: { firstName?: string | null; lastName?: string | null }): string {
  return [c.firstName, c.lastName].filter(Boolean).join(' ');
}

const STATUS_DOT: Record<SocialTouch['status'], string> = {
  planned: 'bg-primary',
  completed: 'bg-success',
  cancelled: 'bg-faint',
};

export function SocialTouchesSection({ leadId, companyId, canWrite }: {
  /** The lead's touches; or, with companyId alone, the company's and its contacts'. */
  leadId?: string;
  companyId?: string | null;
  canWrite: boolean;
}) {
  const t = useT();
  const touchesQ = useSocialTouches(leadId ? { leadId } : { companyId: companyId ?? undefined });
  const contactsQ = useContacts(leadId ? null : companyId);
  const [logging, setLogging] = useState(false);
  const touches = touchesQ.data ?? [];
  const contacts = useMemo(() => new Map((contactsQ.data ?? []).map((c) => [c.id, contactName(c)])), [contactsQ.data]);

  return (
    <section>
      <SectionHeader
        icon={<MessagesSquare size={15} />}
        title={t('crm.touches.title')}
        count={touches.length}
        action={leadId && canWrite ? (
          <Button size="xs" variant="ghost" onClick={() => setLogging(true)}>
            <MessageSquareReply size={13} /> {t('crm.touches.logReply')}
          </Button>
        ) : undefined}
      />
      {touchesQ.isLoading ? null : touches.length === 0 ? (
        <EmptySection icon={<MessagesSquare size={14} />} title={t('crm.touches.empty')} />
      ) : (
        <div className="divide-y divide-border rounded-lg border border-border">
          {touches.map((touch) => (
            <TouchRow key={touch.id} touch={touch} contact={!leadId && touch.contactId ? contacts.get(touch.contactId) : undefined} />
          ))}
        </div>
      )}
      {logging && leadId && <LogReplyDialog leadId={leadId} onClose={() => setLogging(false)} />}
    </section>
  );
}

function TouchRow({ touch, contact }: { touch: SocialTouch; contact?: string }) {
  const t = useT();
  const p = touch.publication;
  const when = touch.completedAt ?? touch.dueAt;
  let what: ReactNode;
  if (touch.type === 'reply') {
    what = <span className="font-medium">{t('crm.touches.reply')}</span>;
  } else if (p) {
    what = (
      <Link to={`/content?item=${p.id}`} className="font-medium hover:underline" title={t('crm.touches.openPublication')}>
        {p.topic || t(`content.type.${p.type}`, p.type)}
      </Link>
    );
  } else {
    what = <span className="inline-flex items-center gap-1 text-muted-foreground"><EyeOff size={12} /> {t('crm.touches.hidden')}</span>;
  }
  const link = touch.type === 'reply' ? touch.outcome : (p?.publishedUrl ?? p?.targetUrl ?? null);
  return (
    <div className="flex items-start gap-3 px-3 py-2.5">
      <span className={cn('mt-1.5 h-2 w-2 shrink-0 rounded-full', STATUS_DOT[touch.status])} />
      <span className="mt-0.5 shrink-0 text-muted-foreground"><NetworkIcon kind={touch.channel ?? ''} size={14} /></span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[13px]">
          {what}
          {p && <span className="text-muted-foreground">{fill(t('crm.touches.on'), { account: p.account.handle })}</span>}
          {contact && <span className="text-muted-foreground">{fill(t('crm.touches.from'), { name: contact })}</span>}
        </div>
        {touch.type === 'reply' && touch.context && (
          <p className="mt-0.5 line-clamp-2 whitespace-pre-line text-xs text-muted-foreground">{touch.context}</p>
        )}
        <p className="mt-1 flex flex-wrap items-center gap-x-1.5 text-[11px] text-faint">
          <span>{fmtDate(when)}</span>
          <span>·</span>
          <span>{salesActivityStatusLabel(t, touch.status)}</span>
          {link && (
            <>
              <span>·</span>
              <a href={link} target="_blank" rel="noreferrer" className="inline-flex min-w-0 items-center gap-0.5 text-primary hover:underline">
                <span className="truncate">{touch.type === 'reply' ? t('crm.reply.url').replace(/ \(.*\)$/, '') : p?.publishedUrl ? t('crm.touches.published') : t('crm.touches.target')}</span>
                <ExternalLink size={10} className="shrink-0" />
              </a>
            </>
          )}
        </p>
      </div>
    </div>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="space-y-1">
      <label className="text-xs font-medium text-muted-foreground">{label}</label>
      {children}
    </div>
  );
}

export function LogReplyDialog({ leadId, onClose }: { leadId: string; onClose: () => void }) {
  const t = useT();
  const qc = useQueryClient();
  const [channel, setChannel] = useState<string>('linkedin');
  const [text, setText] = useState('');
  const [url, setUrl] = useState('');
  const [receivedAt, setReceivedAt] = useState(() => toLocalInput(new Date()));
  const [followUp, setFollowUp] = useState(false);
  const [followUpAt, setFollowUpAt] = useState(() => toLocalInput(new Date(Date.now() + 24 * 3_600_000)));
  const [subject, setSubject] = useState('');
  const [error, setError] = useState<string | null>(null);

  const save = useMutation({
    mutationFn: () => api.post(`/leads/${leadId}/replies`, {
      channel,
      text: text.trim(),
      url: url.trim() || undefined,
      receivedAt: receivedAt ? new Date(receivedAt).toISOString() : undefined,
      followUp: followUp ? { dueAt: new Date(followUpAt).toISOString(), subject: subject.trim() || undefined } : undefined,
    }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['sales-touches'] });
      qc.invalidateQueries({ queryKey: ['sales-activities'] });
      qc.invalidateQueries({ queryKey: ['sales-work'] });
      qc.invalidateQueries({ queryKey: ['leads'] });
      qc.invalidateQueries({ queryKey: ['lead', leadId] });
      toast(t('crm.reply.logged'));
      onClose();
    },
    onError: (cause) => setError(cause instanceof ApiError ? cause.message : t('common.error')),
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (text.trim()) save.mutate();
  };

  return (
    <Dialog open onClose={onClose} title={t('crm.reply.title')} width={480}>
      <form onSubmit={submit} className="space-y-3 px-4 pb-4 pt-1">
        <p className="text-xs text-muted-foreground">{t('crm.reply.hint')}</p>
        <div className="grid grid-cols-2 gap-3">
          <Field label={t('crm.reply.channel')}>
            <SearchSelect
              className="w-full"
              value={channel}
              onChange={setChannel}
              options={REPLY_CHANNELS.map((value) => ({
                value,
                label: value === 'x' ? 'X' : value === 'linkedin' ? 'LinkedIn' : value === 'email' ? 'Email' : value[0]!.toUpperCase() + value.slice(1),
                icon: <NetworkIcon kind={value === 'email' ? '' : value} size={13} />,
              }))}
            />
          </Field>
          <Field label={t('crm.reply.receivedAt')}>
            <DateTimeField value={receivedAt} onChange={setReceivedAt} />
          </Field>
        </div>
        <Field label={t('crm.reply.text')}>
          <Textarea rows={4} value={text} onChange={(event) => setText(event.target.value)} autoFocus maxLength={20_000} />
        </Field>
        <Field label={t('crm.reply.url')}>
          <Input type="url" value={url} onChange={(event) => setUrl(event.target.value)} placeholder="https://" />
        </Field>
        <label className="flex items-center gap-2 text-[13px]">
          <input type="checkbox" checked={followUp} onChange={(event) => setFollowUp(event.target.checked)} />
          <Plus size={13} className="text-muted-foreground" /> {t('crm.reply.followUp')}
        </label>
        {followUp && (
          <div className="grid grid-cols-2 gap-3">
            <Field label={t('crm.reply.followUpAt')}>
              <DateTimeField value={followUpAt} onChange={setFollowUpAt} />
            </Field>
            <Field label={t('crm.reply.followUpSubject')}>
              <Input value={subject} onChange={(event) => setSubject(event.target.value)} placeholder={t('crm.reply.followUpSubjectPlaceholder')} />
            </Field>
          </div>
        )}
        {error && <p className="text-[13px] text-destructive">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" size="sm" variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" size="sm" disabled={save.isPending || !text.trim() || (followUp && !followUpAt)}>
            {save.isPending ? <Spinner /> : t('crm.reply.save')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
