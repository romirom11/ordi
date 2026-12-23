/**
 * The channel ordi publishes an account to by itself (plan 2026-12-24-004,
 * U5, R14): under a Telegram account on the brand card. The token goes to
 * the API once and is never read back; the API checks the bot and the
 * channel before it saves either.
 */
import { useEffect, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Send } from 'lucide-react';
import { CONTENT_CHANNEL_KINDS } from '@ordi/shared';
import { api, ApiError } from '../../lib/api';
import { useT } from '../../lib/i18n';
import type { ContentAccount } from '../../lib/queries';
import { Button, Input } from '../ui';
import { ConfirmDialog, Dialog, DialogBody, DialogFooter, toast } from '../overlays';
import { fill } from './i18n';
import './deliveryI18n';

export const canConnect = (a: ContentAccount): boolean => (CONTENT_CHANNEL_KINDS as readonly string[]).includes(a.network.kind) && !a.archived;

export function ChannelConnect({ account: a, edit, onChanged }: { account: ContentAccount; edit: boolean; onChanged: () => void }) {
  const t = useT();
  const [open, setOpen] = useState<null | 'connect' | 'disconnect'>(null);
  const c = a.channel;
  const drop = useMutation({
    mutationFn: () => api.del(`/content/accounts/${a.id}/channel`),
    onSuccess: () => { setOpen(null); toast(t('content.channel.disconnected')); onChanged(); },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : t('content.saveFailed')),
  });
  if (!c && !edit) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 pb-2 text-xs sm:pl-[132px]" data-testid="channel">
      {c ? (
        <>
          <span className="inline-flex min-w-0 items-center gap-1.5 text-muted-foreground"><Send size={12} aria-hidden className="shrink-0 text-success" /> {fill(t('content.channel.connected'), { title: c.title })}</span>
          {edit && (
            <span className="flex gap-1">
              <Button type="button" size="xs" variant="ghost" onClick={() => setOpen('connect')}>{t('content.channel.change')}</Button>
              <Button type="button" size="xs" variant="ghost" onClick={() => setOpen('disconnect')}>{t('content.channel.disconnect')}</Button>
            </span>
          )}
        </>
      ) : (
        <Button type="button" size="xs" variant="ghost" className="-ml-2" onClick={() => setOpen('connect')}><Send size={12} /> {t('content.channel.connect')}</Button>
      )}
      <ConnectDialog open={open === 'connect'} account={a} onClose={() => setOpen(null)} onDone={() => { setOpen(null); onChanged(); }} />
      <ConfirmDialog
        open={open === 'disconnect'}
        onClose={() => setOpen(null)}
        onConfirm={() => drop.mutate()}
        title={t('content.channel.disconnectTitle')}
        body={fill(t('content.channel.disconnectBody'), { title: c?.title ?? '' })}
        confirmLabel={t('content.channel.disconnect')}
        danger
        pending={drop.isPending}
      />
    </div>
  );
}

/** What the channel field starts with: the connected channel, or the account's handle when it is a channel's name. */
const startsWith = (a: ContentAccount): string => (a.channel ? (a.channel.username ? `@${a.channel.username}` : '') : /^@\w{4,}$/.test(a.handle) ? a.handle : '');

function ConnectDialog({ open, account: a, onClose, onDone }: { open: boolean; account: ContentAccount; onClose: () => void; onDone: () => void }) {
  const t = useT();
  const [token, setToken] = useState('');
  const [channel, setChannel] = useState('');
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { if (open) { setToken(''); setChannel(startsWith(a)); setError(null); } }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const save = useMutation({
    mutationFn: () => api.put<ContentAccount>(`/content/accounts/${a.id}/channel`, { channel: channel.trim(), ...(token.trim() ? { token: token.trim() } : {}) }),
    onMutate: () => setError(null),
    onSuccess: (next) => { toast(fill(t('content.channel.done'), { title: next.channel?.title ?? '' })); onDone(); },
    // Said beside the fields: it names what to put right in Telegram.
    onError: (e) => setError(e instanceof ApiError ? e.message : t('content.saveFailed')),
  });
  const ready = channel.trim().length > 1 && (!!a.channel || !!token.trim());
  return (
    <Dialog open={open} onClose={onClose} title={t('content.channel.title')} width={500}>
      <DialogBody onSubmit={(e) => { e.preventDefault(); if (ready && !save.isPending) save.mutate(); }}>
        <p className="text-[13px] text-muted-foreground">{t('content.channel.intro')}</p>
        <ol className="list-decimal space-y-1 pl-5 text-[13px]">
          <li>{t('content.channel.step1')}</li>
          <li>{t('content.channel.step2')}</li>
        </ol>
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-muted-foreground">{t('content.channel.token')}</span>
          <Input
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder={a.channel ? t('content.channel.tokenKept') : '123456789:AAE…'}
            className="w-full font-mono"
          />
          <span className="mt-1 block text-[11px] text-muted-foreground">{t('content.channel.stored')}</span>
        </label>
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-muted-foreground">{t('content.channel.channel')}</span>
          <Input value={channel} onChange={(e) => setChannel(e.target.value)} placeholder="@channel" className="w-full" maxLength={200} />
          <span className="mt-1 block text-[11px] text-muted-foreground">{t('content.channel.channelHint')}{a.channel && <> {t('content.channel.other')}</>}</span>
        </label>
        {error && <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-[13px] text-destructive">{error}</p>}
        <DialogFooter>
          <Button type="button" size="sm" variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" size="sm" variant="primary" disabled={!ready || save.isPending}>{t(save.isPending ? 'content.channel.checking' : 'content.channel.save')}</Button>
        </DialogFooter>
      </DialogBody>
    </Dialog>
  );
}
