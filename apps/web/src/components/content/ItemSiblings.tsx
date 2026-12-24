/**
 * The same publication on other accounts (plan 2026-12-24-004, R12), on its
 * card: each with where it stands, a way to add one more, and a way to copy
 * this text to those still being written. Every version is its own
 * publication, so nothing here changes one a person has already sent on.
 */
import { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Copy, Plus } from 'lucide-react';
import { contentTextLength } from '@ordi/shared';
import { api, ApiError } from '../../lib/api';
import { useT } from '../../lib/i18n';
import { Link } from '../../lib/router';
import type { ContentItem, ContentSibling } from '../../lib/queries';
import { Button, Checkbox } from '../ui';
import { Dialog, DialogBody, DialogFooter, toast } from '../overlays';
import { AccountLabel, StatusBadge } from './itemBits';
import { typeOfParts } from './versions';
import { fill } from './i18n';
import './planI18n';
import './versionsI18n';

/** Still being written, by somebody this reader may write with: its text can be replaced. */
const takesText = (s: ContentSibling): boolean => s.access.edit && !s.sameText && (s.status === 'idea' || s.status === 'draft');

export function ItemSiblings({ item, dirty, canAdd, onAdd }: {
  item: ContentItem;
  /** Unsaved changes: leaving the card would lose them, and it is the saved text that is copied. */
  dirty: boolean;
  canAdd: boolean;
  onAdd: () => void;
}) {
  const t = useT();
  const [copying, setCopying] = useState(false);
  const siblings = item.siblings ?? [];
  const targets = siblings.filter(takesText);
  const hasText = item.parts.some((p) => p.body.trim());
  if (!siblings.length && !canAdd) return null;
  return (
    <section aria-label={t('content.siblings.title')} className="flex flex-wrap items-center gap-1.5 text-xs" data-testid="item-siblings">
      {siblings.length > 0 && <span className="text-muted-foreground">{t('content.siblings.title')}</span>}
      {siblings.map((s) => {
        const inside = <><AccountLabel account={s.account} className="max-w-[10rem]" /><StatusBadge status={s.status} returned={s.returned} /></>;
        const box = 'inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-2 py-1';
        return dirty
          ? <span key={s.id} className={`${box} opacity-60`} title={t('content.item.saveFirst')}>{inside}</span>
          : <Link key={s.id} to={`/content?item=${s.id}`} className={`${box} transition-colors duration-150 hover:border-primary/60`}>{inside}</Link>;
      })}
      {canAdd && <Button type="button" size="xs" variant="ghost" disabled={dirty} onClick={onAdd}><Plus size={12} /> {t('content.siblings.add')}</Button>}
      {hasText && targets.length > 0 && <Button type="button" size="xs" variant="ghost" disabled={dirty} onClick={() => setCopying(true)}><Copy size={12} /> {t('content.siblings.copy')}</Button>}
      <CopyDialog open={copying} item={item} targets={targets} onClose={() => setCopying(false)} />
    </section>
  );
}

function CopyDialog({ open, item, targets, onClose }: { open: boolean; item: ContentItem; targets: ContentSibling[]; onClose: () => void }) {
  const t = useT();
  const qc = useQueryClient();
  // The version each was ticked at: one changed since is refused, not overwritten.
  const [picked, setPicked] = useState<ReadonlyMap<string, number>>(new Map());
  // The text the person saw when they asked: one saved since is not copied unseen.
  const [source, setSource] = useState({ version: item.version, parts: item.parts });
  useEffect(() => {
    if (!open) return;
    setPicked(new Map(targets.map((s) => [s.id, s.version])));
    setSource({ version: item.version, parts: item.parts });
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const moved = open && source.version !== item.version;

  const copy = useMutation({
    mutationFn: async () => {
      let done = 0;
      const failed: { handle: string; why: string }[] = [];
      for (const s of targets) {
        const version = picked.get(s.id);
        if (version === undefined) continue;
        try {
          await api.patch(`/content/items/${s.id}`, { version, parts: source.parts, type: typeOfParts(s.type, source.parts.length) });
          done++;
        } catch (e) {
          failed.push({ handle: s.account.handle, why: e instanceof ApiError ? (e.status === 409 ? t('content.siblings.changed') : e.message) : t('content.action.failed') });
        }
      }
      return { done, failed };
    },
    onSuccess: ({ done, failed }) => {
      if (done) toast(fill(t('content.siblings.copied'), { n: done }));
      for (const f of failed) toast.error(fill(t('content.siblings.copyFailed'), f));
      qc.invalidateQueries({ queryKey: ['content-item'] });
      qc.invalidateQueries({ queryKey: ['content-items'] });
      qc.invalidateQueries({ queryKey: ['content-item-versions'] });
      onClose();
    },
  });

  return (
    <Dialog open={open} onClose={onClose} title={t('content.siblings.copyTitle')} width={460}>
      <DialogBody onSubmit={(e) => { e.preventDefault(); if (picked.size && !moved && !copy.isPending) copy.mutate(); }}>
        <p className="text-xs text-muted-foreground">{t('content.siblings.copyHint')}</p>
        <ul className="divide-y divide-border rounded-lg border border-border">
          {targets.map((s) => {
            const limit = s.account.network.charLimit;
            const over = limit === null ? 0 : Math.max(0, ...source.parts.map((p) => contentTextLength(p.body) - limit));
            return (
              <li key={s.id} className="flex items-center gap-2 px-3 py-2 text-[13px]">
                <Checkbox
                  checked={picked.has(s.id)}
                  onChange={(on) => setPicked((m) => { const next = new Map(m); if (on) next.set(s.id, s.version); else next.delete(s.id); return next; })}
                  ariaLabel={`${s.account.handle}, ${s.account.network.name}`}
                />
                <span className="min-w-0 flex-1"><AccountLabel account={s.account} /></span>
                {over > 0 && <span className="text-xs text-warning">{fill(t('content.siblings.over'), { n: over, network: s.account.network.name })}</span>}
              </li>
            );
          })}
        </ul>
        {moved && <p role="status" className="text-xs text-warning">{t('content.siblings.sourceChanged')}</p>}
        <DialogFooter>
          <Button type="button" size="sm" variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" size="sm" variant="primary" disabled={!picked.size || moved || copy.isPending}>{t('content.siblings.copyConfirm')}</Button>
        </DialogFooter>
      </DialogBody>
    </Dialog>
  );
}
