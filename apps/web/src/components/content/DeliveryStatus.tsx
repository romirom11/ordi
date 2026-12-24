/**
 * Where ordi's own publishing of a publication stands, and what a person can
 * do about it (plan 2026-12-24-004, U5, R15, R16): on the card and in the
 * "To publish" queue. Nothing for an account ordi does not publish to.
 *
 * "Publish now" sends the hash of the snapshot on the screen, so a
 * publication approved again meanwhile is refused. A send of an unknown
 * outcome offers no retry: only what the reader found in the channel.
 */
import { useState, type ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, ExternalLink, Loader2, Send } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import { openExternal } from '../../lib/desktop';
import { useT } from '../../lib/i18n';
import type { ContentDelivery, ContentItem } from '../../lib/queries';
import { Button, Input, cn } from '../ui';
import { ConfirmDialog, toast } from '../overlays';
import { fill } from './i18n';
import { fmtWhen } from './itemBits';
import './deliveryI18n';

/** Why Telegram would refuse it, in the reader's language. */
function problemText(p: NonNullable<ContentDelivery['problem']>, t: (k: string, fallback?: string) => string): string {
  const { code, message, ...values } = p;
  return fill(t(`content.delivery.problem.${code}`, message), values as Record<string, string | number>);
}

export function DeliveryStatus({ item, disabled, className }: { item: ContentItem; disabled?: boolean; className?: string }) {
  const t = useT();
  const qc = useQueryClient();
  // Holds the snapshot and the attempt it was opened on: an answer is about what the person was shown.
  const [ask, setAsk] = useState<null | { what: 'now' | 'removed'; hash: string | null; attempt: string | null; approvedAt: string | null }>(null);
  const [link, setLink] = useState('');
  const d = item.delivery;
  // Approved again, or tried again, behind the open question: it is asked anew.
  if (ask && (ask.approvedAt !== (item.approvedAt ?? null) || ask.attempt !== (d?.attempt ?? null))) setAsk(null);

  const act = useMutation({
    mutationFn: (a: { path: string; body: Record<string, unknown>; done?: string }) => api.post<ContentItem>(`/content/items/${item.id}/${a.path}`, a.body),
    onSuccess: (next, a) => {
      setAsk(null);
      setLink('');
      if (a.done) toast(t(a.done));
      qc.setQueryData(['content-item', item.id], next);
    },
    onError: (e, a) => {
      setAsk(null);
      toast.error(e instanceof ApiError ? (e.status === 409 ? t(a.path === 'publish-now' ? 'content.publish.changed' : 'content.delivery.triedAgain') : e.message) : t('content.action.failed'));
    },
    onSettled: () => {
      qc.invalidateQueries({ queryKey: ['content-item', item.id] });
      qc.invalidateQueries({ queryKey: ['content-items'] });
      qc.invalidateQueries({ queryKey: ['content-item-activity', item.id] });
    },
  });

  if (!d || d.state === 'published' || item.status === 'published') return null;
  const title = d.channel.title;
  const say = (key: string, values: Record<string, string | number> = {}) => fill(t(`content.delivery.${key}`), { title, ...values });
  const open = (what: 'now' | 'removed') => setAsk({ what, hash: item.snapshotHash ?? null, attempt: d.attempt, approvedAt: item.approvedAt ?? null });
  const settle = (outcome: string, url?: string) => act.mutate({ path: 'delivery/settle', body: { outcome, attempt: d.attempt, ...(url ? { url } : {}) } });
  const part = d.sent > 0 && d.sent < d.steps;
  const edit = item.access.edit;
  const busy = act.isPending || disabled;

  const line: Record<ContentDelivery['state'], ReactNode> = {
    planned: say(d.reason === 'late' ? 'plannedLate' : d.reason === 'at_once' ? 'plannedNow' : d.reason ?? 'planned'),
    scheduled: say('scheduled', { when: item.publishAt ? fmtWhen(item.publishAt) : '' }),
    manual: say(d.reason ?? 'late'),
    sending: <>{say('sending')}{d.steps > 1 && <span className="text-muted-foreground"> {say('progress', { sent: d.sent, steps: d.steps })}</span>}</>,
    waiting: say('waiting', { when: d.nextAttemptAt ? fmtWhen(d.nextAttemptAt) : '' }),
    failed: say(d.sent ? 'stopped' : 'failed'),
    unknown: <>{say('unknown')}{d.steps > 1 && <> {say('unknownPart', { n: d.sent + 1, steps: d.steps })}</>}</>,
    published: null,
  };
  const trouble = d.state === 'failed' || d.state === 'unknown';
  const warn = trouble || d.state === 'waiting' || !!d.problem;
  const lastOne = d.sent + 1 >= d.steps && d.links.length === 0;
  const validLink = /^https?:\/\/\S+$/i.test(link.trim());

  return (
    <section
      aria-label={t('content.delivery.label')}
      data-testid="delivery"
      data-state={d.state}
      className={cn('rounded-lg border px-3 py-2.5 text-[13px]', trouble ? 'border-destructive/40 bg-destructive/5' : warn ? 'border-warning/40 bg-warning/5' : 'border-border bg-muted/40', className)}
    >
      <div className="flex gap-2" role={trouble ? 'alert' : 'status'}>
        {d.state === 'sending' ? <Loader2 size={14} aria-hidden className="mt-0.5 shrink-0 animate-spin text-muted-foreground" />
          : warn ? <AlertTriangle size={14} aria-hidden className={cn('mt-0.5 shrink-0', trouble ? 'text-destructive' : 'text-warning')} />
            : <Send size={14} aria-hidden className="mt-0.5 shrink-0 text-muted-foreground" />}
        <div className="min-w-0 flex-1 space-y-1">
          <p>{line[d.state]}</p>
          {d.problem && d.problem.code !== 'type' && <p className="text-warning">{problemText(d.problem, t)}</p>}
          {d.error && d.state !== 'sending' && <p className="break-words text-xs text-muted-foreground">{d.error}</p>}
          {part && d.state !== 'sending' && <p className="text-xs text-muted-foreground">{say('partial', { sent: d.sent, steps: d.steps })}</p>}
          {part && d.links.length > 0 && (
            <p className="flex flex-wrap gap-x-3 text-xs">
              {d.links.map((url, i) => <a key={url} href={url} target="_blank" rel="noreferrer" className="text-primary hover:underline">{say('post', { n: i + 1 })}</a>)}
            </p>
          )}
        </div>
      </div>

      {edit && d.state !== 'planned' && (
        <div className="mt-2 flex flex-wrap items-center gap-2 pl-[22px] empty:hidden">
          {d.canPublishNow && (
            <Button type="button" size="sm" variant={d.state === 'manual' ? 'primary' : 'outline'} disabled={busy} onClick={() => open('now')}>
              <Send size={13} /> {t(d.sent ? 'content.delivery.goOn' : d.state === 'failed' || d.state === 'waiting' ? 'content.delivery.again' : 'content.delivery.now')}
            </Button>
          )}
          {d.state === 'unknown' && (
            <>
              {d.channel.username && (
                <Button type="button" size="sm" variant="outline" onClick={() => openExternal(`https://t.me/${d.channel.username}`)}><ExternalLink size={13} /> {t('content.delivery.openChannel')}</Button>
              )}
              <form className="flex min-w-0 flex-1 basis-72 flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); if (!busy && (validLink || (!lastOne && !link.trim()))) settle('posted', link.trim()); }}>
                <Input type="url" className="min-w-40 flex-1" value={link} onChange={(e) => setLink(e.target.value)} aria-label={t('content.delivery.postLink')} placeholder={t('content.delivery.postLink')} />
                <Button type="submit" size="sm" variant="outline" disabled={busy || (link.trim() ? !validLink : lastOne)}>{t('content.delivery.posted')}</Button>
                <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => settle('missing')}>{t('content.delivery.missing')}</Button>
              </form>
            </>
          )}
          {trouble && d.sent > 0 && <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => open('removed')}>{t('content.delivery.removed')}</Button>}
        </div>
      )}
      <ConfirmDialog
        open={ask?.what === 'now'}
        onClose={() => setAsk(null)}
        onConfirm={() => act.mutate({ path: 'publish-now', body: { snapshotHash: ask?.hash }, done: 'content.delivery.started' })}
        title={t('content.delivery.confirmTitle')}
        body={say('confirmBody')}
        confirmLabel={t('content.delivery.now')}
        pending={act.isPending}
      />
      <ConfirmDialog
        open={ask?.what === 'removed'}
        onClose={() => setAsk(null)}
        onConfirm={() => settle('removed')}
        title={t('content.delivery.removedTitle')}
        body={t('content.delivery.removedBody')}
        confirmLabel={t('content.delivery.removed')}
        pending={act.isPending}
      />
    </section>
  );
}
