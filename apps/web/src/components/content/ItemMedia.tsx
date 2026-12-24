/**
 * A publication's media on its card (plan 2026-11-30-001, U6, R19): the
 * pinned asset versions in order, moved, removed, swapped for a newer
 * version, attached from the brand's library, or uploaded right here, which
 * puts the file into that library. Every change sends the
 * publication's version, as a text edit does. On an approved publication a
 * change sends it back to draft (the media are part of what was approved),
 * and the section says so before anyone clicks.
 *
 * Every change names the asset version it pins, the one the person saw: a
 * version uploaded meanwhile is never the one attached.
 *
 * Every pinned file opens from its thumbnail in ordi's own viewer, which
 * steps through the publication's media in order; a guest of the project
 * opens them too, and sees nothing to change.
 */
import { useEffect, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, ArrowLeft, ArrowRight, Check, ImagePlus, Images, X } from 'lucide-react';
import type { ContentMediaWarning } from '@ordi/shared';
import { api, ApiError } from '../../lib/api';
import { useT } from '../../lib/i18n';
import { useContentAssets, type ContentItem, type ContentItemAsset } from '../../lib/queries';
import { Button, Checkbox, Skeleton, cn } from '../ui';
import { Dialog, DialogBody, toast } from '../overlays';
import { fill } from './i18n';
import { MediaPreviewDialog, MediaThumb, OpenableThumb } from './MediaThumb';
import { AssetStatusBadge } from './MediaLibrary';
import { moveEntry } from './mediaHelpers';
import { attachAll, uploadFailure, uploadToLibrary } from './uploadMedia';
import './mediaI18n';

export type MediaResult = ContentItem & { mediaWarnings: ContentMediaWarning[]; approvalWithdrawn: boolean };

type Change =
  | { kind: 'attach'; assetVersionId: string }
  | { kind: 'upload'; files: File[] }
  | { kind: 'swap'; assetVersionId: string; replaces: string }
  | { kind: 'detach'; assetVersionId: string }
  | { kind: 'order'; assetVersionIds: string[] };

const DONE: Record<Change['kind'], string> = {
  attach: 'content.itemMedia.attached', upload: 'content.itemMedia.attached', swap: 'content.itemMedia.swapped', detach: 'content.itemMedia.detached', order: 'content.itemMedia.reordered',
};

export function ItemMedia({ item, editable, blockedByDraft, version, onBusy, onChanged, onConflict }: {
  item: ContentItem;
  /** The reader may change the publication, and nothing else is in flight. */
  editable: boolean;
  /** Unsaved text edits: a media change would move the version under them. */
  blockedByDraft: boolean;
  /** The version the card was read at. */
  version: number;
  /** A change is on its way: what comes back replaces the card, so nothing else on it is edited meanwhile. */
  onBusy: (busy: boolean) => void;
  onChanged: (next: MediaResult) => void;
  onConflict: () => void;
}) {
  const t = useT();
  const [picking, setPicking] = useState(false);
  const [viewing, setViewing] = useState<string | null>(null);
  const qc = useQueryClient();
  const fileInput = useRef<HTMLInputElement>(null);
  const media = item.assets ?? [];
  const approved = item.status === 'approved' || (item.status === 'paused' && item.pausedFrom === 'approved');
  const can = editable && !blockedByDraft && item.status !== 'published';

  const ids = media.map((m) => m.assetVersionId);
  const change = useMutation({
    mutationFn: async (c: Change) => {
      const base = `/content/items/${item.id}/assets`;
      switch (c.kind) {
        case 'upload': {
          // Those that get in are pinned, the rest are named: picking them again is then all there is to do.
          const pins: string[] = [];
          const failed: string[] = [];
          for (const file of c.files) {
            try {
              pins.push(await uploadToLibrary(file, item.brand.id));
            } catch (e) {
              failed.push(uploadFailure(e, file, t));
            }
          }
          if (!pins.length) throw new Error(failed.join('\n'));
          const next = await attachAll({ id: item.id, version }, pins);
          for (const why of failed) toast.error(why);
          return next;
        }
        case 'attach': return api.post<MediaResult>(base, { version, assetVersionId: c.assetVersionId });
        case 'swap': return api.post<MediaResult>(base, { version, assetVersionId: c.assetVersionId, replaces: c.replaces });
        case 'detach': return api.del<MediaResult>(`${base}/${c.assetVersionId}?version=${version}`);
        case 'order': return api.put<MediaResult>(base, { version, assetVersionIds: c.assetVersionIds });
      }
    },
    onSuccess: (next, c) => {
      setPicking(false);
      if (c.kind === 'upload') qc.invalidateQueries({ queryKey: ['content-assets'] });
      onChanged(next);
      toast(t(DONE[c.kind]));
      if (next.approvalWithdrawn) toast.info(t('content.itemMedia.backToDraft'));
      for (const w of next.mediaWarnings ?? []) toast.info(w.message);
    },
    onError: (e, c) => {
      // Some of the files may be on it already.
      if (c.kind === 'upload') qc.invalidateQueries({ queryKey: ['content-item', item.id] });
      if (e instanceof ApiError && e.status === 409) { setPicking(false); toast.error(t('content.item.conflict')); onConflict(); }
      else toast.error(e instanceof Error ? e.message : t('content.action.failed'));
    },
  });
  const busy = change.isPending;
  useEffect(() => { onBusy(busy); return () => onBusy(false); }, [busy]); // eslint-disable-line react-hooks/exhaustive-deps
  const move = (from: number, to: number) => change.mutate({ kind: 'order', assetVersionIds: moveEntry(ids, from, to) });

  if (!media.length && !item.access.edit) return null;
  return (
    <section aria-label={t('content.itemMedia.title')}>
      <div className="mb-2 flex items-center gap-2">
        <h3 className="text-[13px] font-semibold">{t('content.itemMedia.title')}</h3>
        {item.access.edit && item.status !== 'published' && (
          <div className="ml-auto flex flex-wrap justify-end gap-1.5">
            <Button size="xs" variant="outline" onClick={() => fileInput.current?.click()} disabled={!can || change.isPending}>
              <ImagePlus size={12} /> {t('content.itemMedia.upload')}
            </Button>
            <Button size="xs" variant="ghost" onClick={() => setPicking(true)} disabled={!can || change.isPending}>
              <Images size={12} /> {t('content.itemMedia.attach')}
            </Button>
            <input
              ref={fileInput} type="file" multiple hidden aria-label={t('content.itemMedia.upload')}
              onChange={(e) => { const files = [...(e.target.files ?? [])]; e.target.value = ''; if (files.length) change.mutate({ kind: 'upload', files }); }}
            />
          </div>
        )}
      </div>
      {approved && item.access.edit && (
        <p className="mb-2 flex items-start gap-1.5 rounded-md border border-warning/40 bg-warning/5 px-3 py-2 text-xs" data-testid="media-approved-warning">
          <AlertTriangle size={13} className="mt-0.5 shrink-0 text-warning" aria-hidden />
          {t('content.itemMedia.approvedWarning')}
        </p>
      )}
      {blockedByDraft && item.access.edit && <p className="mb-2 text-[11px] text-faint">{t('content.itemMedia.saveFirst')}</p>}
      {media.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t('content.itemMedia.empty')}</p>
      ) : (
        <ol className="flex flex-wrap gap-3" data-testid="item-media">
          {media.map((m, i) => (
            <MediaCard
              key={m.assetVersionId}
              m={m}
              index={i}
              count={media.length}
              can={can && !change.isPending}
              onMove={move}
              onOpen={() => setViewing(m.assetVersionId)}
              onDetach={() => change.mutate({ kind: 'detach', assetVersionId: m.assetVersionId })}
              onUseNewer={(assetVersionId) => change.mutate({ kind: 'swap', assetVersionId, replaces: m.assetVersionId })}
            />
          ))}
        </ol>
      )}
      {viewing !== null && (
        <MediaPreviewDialog items={media.map((m) => ({ id: m.assetVersionId, file: m.file, title: m.title }))} openId={viewing} onClose={() => setViewing(null)} />
      )}
      {picking && (
        <PickDialog
          item={item}
          attached={new Set(media.map((m) => m.assetId))}
          pending={change.isPending}
          onClose={() => setPicking(false)}
          onPick={(assetVersionId) => change.mutate({ kind: 'attach', assetVersionId })}
        />
      )}
    </section>
  );
}

function MediaCard({ m, index, count, can, onMove, onOpen, onDetach, onUseNewer }: {
  m: ContentItemAsset; index: number; count: number; can: boolean;
  onMove: (from: number, to: number) => void; onOpen: () => void; onDetach: () => void; onUseNewer: (assetVersionId: string) => void;
}) {
  const t = useT();
  const newer = m.latestVersionNo && m.latestVersionNo > m.versionNo ? m.latestVersionNo : null;
  const newerId = newer ? m.latestVersionId : undefined;
  return (
    <li className="w-36 overflow-hidden rounded-md border border-border bg-card">
      <div className="relative">
        <OpenableThumb file={m.file} alt={m.title} label={fill(t('content.itemMedia.open'), { title: m.title })} className="aspect-[4/3] w-full" onOpen={onOpen} />
        <span className="absolute left-1 top-1 rounded bg-background/85 px-1 font-mono text-[11px]">{index + 1}</span>
      </div>
      <div className="space-y-1 px-2 py-1.5 text-[11px]">
        <div className="truncate text-xs font-medium" title={m.title}>{m.title}</div>
        <div className="flex items-center gap-1 text-muted-foreground">
          <span className="font-mono">v{m.versionNo}</span>
          {m.assetStatus === 'draft' && <AssetStatusBadge status="draft" />}
        </div>
        {m.rejectedReason && <p className="text-destructive">{fill(t('content.itemMedia.rejected'), { reason: m.rejectedReason })}</p>}
        {m.assetDeleted && <p className="text-faint">{t('content.itemMedia.deleted')}</p>}
        {newer && (
          <div className="flex items-center gap-1 text-primary">
            <span>{fill(t('content.itemMedia.newer'), { n: newer })}</span>
            {can && !m.assetDeleted && newerId && (
              <button type="button" className="font-medium underline-offset-2 hover:underline" onClick={() => onUseNewer(newerId)}>{fill(t('content.itemMedia.useNewer'), { n: newer })}</button>
            )}
          </div>
        )}
        {can && (
          <div className="flex items-center gap-0.5 pt-0.5">
            <Button size="xs" variant="ghost" disabled={index === 0} onClick={() => onMove(index, index - 1)} aria-label={fill(t('content.itemMedia.moveLeft'), { title: m.title })}><ArrowLeft size={12} /></Button>
            <Button size="xs" variant="ghost" disabled={index === count - 1} onClick={() => onMove(index, index + 1)} aria-label={fill(t('content.itemMedia.moveRight'), { title: m.title })}><ArrowRight size={12} /></Button>
            <Button size="xs" variant="ghost" className="ml-auto" onClick={onDetach} aria-label={fill(t('content.itemMedia.detach'), { title: m.title })}><X size={12} /></Button>
          </div>
        )}
      </div>
    </li>
  );
}

/** The brand's library, narrowed to the publication's network when the person asks. */
function PickDialog({ item, attached, pending, onClose, onPick }: {
  item: ContentItem; attached: Set<string>; pending: boolean; onClose: () => void;
  /** The version shown, by its id: the one attached, whatever is uploaded meanwhile. */
  onPick: (assetVersionId: string) => void;
}) {
  const t = useT();
  // Off at first: a file uploaded without naming a network is on none, and would look missing.
  const [onlyNetwork, setOnlyNetwork] = useState(false);
  const assets = useContentAssets({ brandId: item.brand.id, networkId: onlyNetwork ? item.account.network.id : undefined, status: 'draft,approved,in_use' });
  const list = assets.data ?? [];
  return (
    <Dialog open onClose={onClose} title={t('content.itemMedia.pickTitle')} width={640}>
      <DialogBody>
        <p className="text-xs text-muted-foreground">{fill(t('content.itemMedia.pickHint'), { brand: item.brand.name })}</p>
        <label className="flex items-center gap-2 text-xs">
          <Checkbox checked={onlyNetwork} onChange={setOnlyNetwork} ariaLabel={fill(t('content.itemMedia.onlyNetwork'), { network: item.account.network.name })} />
          {fill(t('content.itemMedia.onlyNetwork'), { network: item.account.network.name })}
        </label>
        {assets.isLoading ? (
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="aspect-[4/3] w-full" />)}</div>
        ) : list.length === 0 ? (
          <p className="py-6 text-center text-xs text-muted-foreground">{t('content.itemMedia.pickEmpty')}</p>
        ) : (
          <div className="grid max-h-[60vh] grid-cols-2 gap-2 overflow-y-auto sm:grid-cols-4" data-testid="media-picker">
            {list.map((a) => {
              const on = attached.has(a.id);
              return (
                <button
                  key={a.id}
                  type="button"
                  disabled={pending || !a.latest}
                  onClick={() => a.latest && onPick(a.latest.id)}
                  className={cn('overflow-hidden rounded-md border text-left transition-colors duration-150 hover:border-border-strong disabled:opacity-50', on ? 'border-primary/50' : 'border-border')}
                >
                  <MediaThumb file={a.latest?.file} alt={a.title} className="aspect-[4/3] w-full" />
                  <div className="space-y-0.5 px-1.5 py-1 text-[11px]">
                    <div className="truncate font-medium">{a.title}</div>
                    <div className="flex items-center gap-1 text-muted-foreground">
                      <AssetStatusBadge status={a.status} />
                      {on && <span className="inline-flex items-center gap-0.5 text-primary"><Check size={11} /> {t('content.itemMedia.attachedAlready')}</span>}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </DialogBody>
    </Dialog>
  );
}
