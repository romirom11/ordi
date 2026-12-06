/**
 * One asset of the media library in a side panel, at /content/media/:id
 * (plan 2026-11-30-001, U6): its newest file, what it is and where it goes
 * (type, status, "used at", networks, size, tags), its versions with their
 * comments and rejections, and the publications that carry one of them.
 *
 * The fields are saved with the version they were read at: an asset
 * someone changed meanwhile answers 409, said in words, and reloads. The
 * size of an image is read in the browser and set against the chosen size,
 * so a cover made at the wrong size shows before anyone attaches it.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Eye, ImagePlus, MoreHorizontal, Upload } from 'lucide-react';
import { CONTENT_ASSET_STATUSES, CONTENT_ASSET_TYPES, type ContentAssetStatus, type ContentAssetType } from '@ordi/shared';
import { api, ApiError } from '../../lib/api';
import { useT } from '../../lib/i18n';
import { useNavigate } from '../../lib/router';
import { UploadError, uploadAttachment } from '../../lib/uploads';
import { useContentAsset, useContentNetworks, type ContentAsset, type ContentAssetVersion } from '../../lib/queries';
import { Button, Input, Skeleton, Textarea, cn } from '../ui';
import { SearchSelect } from '../SearchSelect';
import { ConfirmDialog, Dialog, DialogBody, DialogFooter, DropdownMenu, MenuItem, SidePanel, toast } from '../overlays';
import { BrandDot, ChipInput, NetworkIcon } from './shared';
import { fill } from './i18n';
import { fmtWhen, StatusBadge } from './itemBits';
import { MediaPreviewDialog, MediaThumb } from './MediaThumb';
import { AssetStatusBadge } from './MediaLibrary';
import { isImageMime, keepEdits, presetsOf, sizeCheck } from './mediaHelpers';
import './mediaI18n';

interface AssetDraft {
  title: string;
  type: ContentAssetType;
  status: ContentAssetStatus;
  usedAt: string;
  networks: string[];
  sizePreset: string;
  width: string;
  height: string;
  tags: string[];
  description: string;
}

function draftOf(a: ContentAsset): AssetDraft {
  return {
    title: a.title, type: a.type, status: a.status, usedAt: a.usedAt ?? '', networks: a.networks.map((n) => n.id),
    sizePreset: a.sizePreset ?? '', width: a.width ? String(a.width) : '', height: a.height ? String(a.height) : '',
    tags: a.tags, description: a.description,
  };
}

const dim = (v: string): number | null => (/^\d+$/.test(v.trim()) && Number(v) > 0 ? Number(v) : null);

/** The PATCH body for what changed. */
function changesOf(base: AssetDraft, d: AssetDraft): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (d.title.trim() !== base.title) out.title = d.title.trim();
  if (d.type !== base.type) out.type = d.type;
  if (d.status !== base.status) out.status = d.status;
  if (d.usedAt.trim() !== base.usedAt) out.usedAt = d.usedAt.trim() || null;
  if (JSON.stringify(d.networks) !== JSON.stringify(base.networks)) out.networks = d.networks;
  if (d.sizePreset !== base.sizePreset) out.sizePreset = d.sizePreset || null;
  if (d.width !== base.width) out.width = dim(d.width);
  if (d.height !== base.height) out.height = dim(d.height);
  if (JSON.stringify(d.tags) !== JSON.stringify(base.tags)) out.tags = d.tags;
  if (d.description !== base.description) out.description = d.description;
  return out;
}

export function AssetPanel({ assetId, onClose }: { assetId: string | null; onClose: () => void }) {
  const t = useT();
  const q = useContentAsset(assetId);
  const asset = q.data;
  return (
    <SidePanel
      open={!!assetId}
      onClose={onClose}
      width={680}
      icon={asset ? <BrandDot color={asset.brand.color} size={14} /> : <ImagePlus size={16} />}
      title={asset ? asset.title : t('content.asset.title')}
      subtitle={asset ? `${asset.brand.name} · ${t(`content.assetType.${asset.type}`)}` : undefined}
    >
      {q.isLoading ? (
        <div className="space-y-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-12 w-full" />)}</div>
      ) : !asset ? (
        <p className="text-sm text-muted-foreground">{t('content.asset.notFound')}</p>
      ) : (
        <AssetBody key={asset.id} asset={asset} onGone={onClose} />
      )}
    </SidePanel>
  );
}

function Field({ label, hint, children, className }: { label: string; hint?: string; children: ReactNode; className?: string }) {
  return (
    <label className={cn('block min-w-0', className)}>
      <span className="mb-1 block text-xs font-medium text-muted-foreground">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-[11px] text-faint">{hint}</span>}
    </label>
  );
}

function AssetBody({ asset, onGone }: { asset: ContentAsset; onGone: () => void }) {
  const t = useT();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const networks = useContentNetworks();
  const [base, setBase] = useState(() => ({ version: asset.version, draft: draftOf(asset) }));
  const [draft, setDraft] = useState<AssetDraft>(() => draftOf(asset));
  const [pixels, setPixels] = useState<{ width: number; height: number } | null>(null);
  const [rejecting, setRejecting] = useState<ContentAssetVersion | null>(null);
  const [deleting, setDeleting] = useState(false);
  /** The version open in the viewer, by its place in the list. */
  const [viewing, setViewing] = useState<number | null>(null);
  const edit = asset.access.edit;
  const changes = useMemo(() => changesOf(base.draft, draft), [base.draft, draft]);
  const dirty = Object.keys(changes).length > 0;
  // A newer read the person has not touched replaces the form; a dirty form keeps its edits until saved or discarded.
  useEffect(() => {
    if (asset.version === base.version) return;
    if (!dirty) { setBase({ version: asset.version, draft: draftOf(asset) }); setDraft(draftOf(asset)); }
  }, [asset]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setPixels(null); }, [asset.latest?.id]);
  const set = <K extends keyof AssetDraft>(k: K, v: AssetDraft[K]) => setDraft((d) => ({ ...d, [k]: v }));

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['content-asset', asset.id] });
    qc.invalidateQueries({ queryKey: ['content-assets'] });
  };
  const accept = (next: ContentAsset) => {
    qc.setQueryData(['content-asset', asset.id], next);
    setBase({ version: next.version, draft: draftOf(next) });
    setDraft(draftOf(next));
    refresh();
  };
  /**
   * The answer to one of the person's own actions besides saving (a new
   * version, a rejection), which moves the asset's version by one: the form
   * takes the new read and keeps its unsaved edits. A jump of more than one
   * means someone else changed the asset too; the form then stays on its
   * read, and saving it answers 409 instead of writing over their change.
   */
  const rebase = (next: ContentAsset) => {
    qc.setQueryData(['content-asset', asset.id], next);
    if (next.version === base.version + 1) {
      const nextDraft = draftOf(next);
      setBase({ version: next.version, draft: nextDraft });
      setDraft((d) => keepEdits(base.draft, d, nextDraft));
    }
    refresh();
  };
  const onError = (e: unknown) => {
    if (e instanceof ApiError && e.status === 409) {
      toast.error(t('content.asset.conflict'));
      qc.invalidateQueries({ queryKey: ['content-asset', asset.id] }).then(() => {
        const fresh = qc.getQueryData<ContentAsset>(['content-asset', asset.id]);
        if (fresh) accept(fresh);
      });
    } else toast.error(e instanceof UploadError ? t(e.messageKey) : e instanceof ApiError ? e.message : t('content.action.failed'));
  };

  const save = useMutation({
    mutationFn: () => api.patch<ContentAsset>(`/content/assets/${asset.id}`, { ...changes, version: base.version }),
    onSuccess: (next) => { accept(next); toast(t('content.asset.saved')); },
    onError,
  });
  const reject = useMutation({
    mutationFn: (v: { id: string; reason: string }) => api.post<ContentAsset>(`/content/asset-versions/${v.id}/reject`, { reason: v.reason }),
    onSuccess: (next) => { setRejecting(null); rebase(next); toast(t('content.asset.rejectedDone')); },
    onError,
  });
  const remove = useMutation({
    mutationFn: () => api.del(`/content/assets/${asset.id}?version=${base.version}`),
    onSuccess: () => { setDeleting(false); qc.removeQueries({ queryKey: ['content-asset', asset.id] }); qc.invalidateQueries({ queryKey: ['content-assets'] }); toast(t('content.asset.deleted')); onGone(); },
    onError: (e) => { setDeleting(false); onError(e); },
  });

  // The networks' sizes, for the chosen networks: the helper and the preset list.
  const chosen = (networks.data ?? []).filter((n) => draft.networks.includes(n.id));
  const presets = presetsOf(chosen.length ? chosen : asset.networks);
  const wanted = { width: dim(draft.width), height: dim(draft.height) };
  const check = sizeCheck(pixels, wanted);
  const latest = asset.latest;
  const versions = versionsOf(asset);

  return (
    <div className="space-y-5 pb-4">
      <div className="flex flex-wrap items-center gap-2">
        <AssetStatusBadge status={asset.status} />
        {asset.usedAt && <span className="truncate text-xs text-muted-foreground">{asset.usedAt}</span>}
        <div className="ml-auto flex items-center gap-1.5">
          {latest && (
            <Button size="sm" variant="outline" onClick={() => setViewing(Math.max(0, versions.findIndex((v) => v.id === latest.id)))}>
              <Eye size={13} /> {t('content.asset.open')}
            </Button>
          )}
          {asset.access.delete && (
            <DropdownMenu align="end" trigger={<Button size="sm" variant="ghost" aria-label={t('content.action.more')}><MoreHorizontal size={15} /></Button>}>
              <MenuItem danger onSelect={() => setDeleting(true)}>{t('content.asset.delete')}</MenuItem>
            </DropdownMenu>
          )}
        </div>
      </div>
      {!edit && <p className="rounded-md bg-muted/60 px-3 py-2 text-xs text-muted-foreground">{t('content.asset.readOnly')}</p>}

      {/* The newest file, with its pixel size checked against the chosen size */}
      <div>
        <div className="overflow-hidden rounded-lg border border-border">
          <MediaThumb file={latest?.file} alt={asset.title} className="max-h-80 min-h-40 w-full [&_img]:object-contain" onSize={setPixels} />
        </div>
        {latest && isImageMime(latest.file.mime) && pixels && (
          check === 'mismatch' ? (
            <p role="alert" className="mt-2 flex items-start gap-1.5 text-xs text-warning" data-testid="asset-size-warning">
              <AlertTriangle size={13} className="mt-0.5 shrink-0" aria-hidden />
              {fill(t('content.asset.sizeMismatch'), { w: pixels.width, h: pixels.height, ew: wanted.width ?? '', eh: wanted.height ?? '' })}
            </p>
          ) : (
            <p className="mt-2 text-xs text-muted-foreground">
              {check === 'match' ? t('content.asset.sizeMatches') : fill(t('content.asset.pixels'), { w: pixels.width, h: pixels.height })}
            </p>
          )
        )}
      </div>

      <div className="grid grid-cols-2 gap-3">
        <Field label={t('content.asset.name')} className="col-span-2">
          <Input value={draft.title} onChange={(e) => set('title', e.target.value)} disabled={!edit} maxLength={200} />
        </Field>
        <Field label={t('content.asset.type')}>
          <SearchSelect
            className="w-full"
            value={draft.type}
            onChange={(v) => set('type', v as ContentAssetType)}
            disabled={!edit}
            ariaLabel={t('content.asset.type')}
            options={CONTENT_ASSET_TYPES.map((ty) => ({ value: ty, label: t(`content.assetType.${ty}`) }))}
          />
        </Field>
        <Field label={t('content.asset.status')}>
          <SearchSelect
            className="w-full"
            value={draft.status}
            onChange={(v) => set('status', v as ContentAssetStatus)}
            disabled={!edit}
            ariaLabel={t('content.asset.status')}
            options={CONTENT_ASSET_STATUSES.map((s) => ({ value: s, label: t(`content.assetStatus.${s}`), render: <AssetStatusBadge status={s} /> }))}
          />
        </Field>
        <Field label={t('content.asset.usedAt')} hint={t('content.asset.usedAtHint')} className="col-span-2">
          <Input value={draft.usedAt} onChange={(e) => set('usedAt', e.target.value)} disabled={!edit} maxLength={500} />
        </Field>
        <div className="col-span-2">
          <span className="mb-1 block text-xs font-medium text-muted-foreground">{t('content.asset.networks')}</span>
          <div className="flex flex-wrap gap-1.5">
            {(networks.data ?? []).map((n) => {
              const on = draft.networks.includes(n.id);
              return (
                <button
                  key={n.id}
                  type="button"
                  disabled={!edit}
                  aria-pressed={on}
                  onClick={() => set('networks', on ? draft.networks.filter((x) => x !== n.id) : [...draft.networks, n.id])}
                  className={cn(
                    'inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs transition-colors duration-150 disabled:cursor-default',
                    on ? 'border-primary/50 bg-primary/10 text-foreground' : 'border-border text-muted-foreground hover:border-border-strong',
                  )}
                >
                  <NetworkIcon kind={n.kind} size={12} /> {n.name}
                </button>
              );
            })}
          </div>
        </div>
        <Field label={t('content.asset.preset')}>
          <SearchSelect
            className="w-full"
            value={draft.sizePreset}
            disabled={!edit}
            ariaLabel={t('content.asset.preset')}
            onChange={(v) => {
              const p = presets.find((x) => x.label === v);
              setDraft((d) => ({ ...d, sizePreset: v, ...(p ? { width: String(p.width), height: String(p.height) } : {}) }));
            }}
            options={[
              { value: '', label: t('content.asset.customSize') },
              ...(draft.sizePreset && !presets.some((p) => p.label === draft.sizePreset) ? [{ value: draft.sizePreset, label: draft.sizePreset }] : []),
              // Two networks can share a preset name ("Post"): the first one wins, as before.
              ...presets.filter((p, i) => presets.findIndex((x) => x.label === p.label) === i)
                .map((p) => ({ value: p.label, label: `${p.network} · ${p.label}`, hint: `${p.width}×${p.height}` })),
            ]}
          />
        </Field>
        <div className="grid grid-cols-2 gap-2">
          <Field label={t('content.asset.width')}>
            <Input inputMode="numeric" value={draft.width} onChange={(e) => set('width', e.target.value.replace(/\D/g, ''))} disabled={!edit} />
          </Field>
          <Field label={t('content.asset.height')}>
            <Input inputMode="numeric" value={draft.height} onChange={(e) => set('height', e.target.value.replace(/\D/g, ''))} disabled={!edit} />
          </Field>
        </div>
        <div className="col-span-2 rounded-md bg-muted/40 px-3 py-2">
          <span className="mb-1 block text-[11px] font-medium text-muted-foreground">{t('content.asset.presetsHelp')}</span>
          {presets.length === 0 ? (
            <span className="text-[11px] text-faint">{t('content.asset.presetsNone')}</span>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {presets.map((p) => (
                <button
                  key={`${p.network}-${p.label}`}
                  type="button"
                  disabled={!edit}
                  onClick={() => setDraft((d) => ({ ...d, sizePreset: p.label, width: String(p.width), height: String(p.height) }))}
                  className={cn(
                    'rounded border px-1.5 py-0.5 font-mono text-[11px] transition-colors duration-150 disabled:cursor-default',
                    draft.sizePreset === p.label ? 'border-primary/50 bg-primary/10' : 'border-border hover:border-border-strong',
                  )}
                  aria-label={fill(t('content.asset.usePreset'), { label: p.label, w: p.width, h: p.height })}
                >
                  {p.network} · {p.label} {p.width}×{p.height}
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="col-span-2">
          <span className="mb-1 block text-xs font-medium text-muted-foreground">{t('content.asset.tags')}</span>
          <ChipInput value={draft.tags} onChange={(v) => set('tags', v)} disabled={!edit} ariaLabel={t('content.asset.tags')} />
        </div>
        <Field label={t('content.asset.description')} className="col-span-2">
          <Textarea rows={2} value={draft.description} onChange={(e) => set('description', e.target.value)} disabled={!edit} maxLength={5000} />
        </Field>
      </div>

      {dirty && edit && (
        <div className="sticky bottom-0 z-10 -mx-5 flex items-center justify-end gap-2 border-t border-border bg-elevated px-5 py-2.5">
          <Button size="sm" variant="ghost" onClick={() => setDraft(base.draft)} disabled={save.isPending}>{t('content.asset.discard')}</Button>
          <Button size="sm" variant="primary" onClick={() => save.mutate()} disabled={save.isPending || !draft.title.trim()}>{t('content.asset.save')}</Button>
        </div>
      )}

      <Versions asset={asset} edit={edit} onOpen={setViewing} onReject={setRejecting} onAdded={rebase} onError={onError} />

      <section>
        <h3 className="mb-2 text-[13px] font-semibold">{t('content.asset.usedIn')}</h3>
        {(asset.usedIn ?? []).length === 0 ? (
          <p className="text-xs text-muted-foreground">{t('content.asset.usedInNone')}</p>
        ) : (
          <ul className="divide-y divide-border rounded-md border border-border">
            {asset.usedIn!.map((u) => (
              <li key={`${u.itemId}-${u.assetVersionId}`}>
                <button type="button" onClick={() => navigate(`/content?item=${u.itemId}`)} className="flex w-full items-center gap-2 px-3 py-2 text-left text-[13px] hover:bg-muted/50">
                  <StatusBadge status={u.status} returned={false} />
                  <span className="min-w-0 flex-1 truncate">{u.topic || t('content.untitled')}</span>
                  <span className="shrink-0 font-mono text-[11px] text-faint">{fill(t('content.asset.usedInVersion'), { n: u.versionNo })}</span>
                  {u.publishAt && <span className="shrink-0 text-xs text-muted-foreground">{fmtWhen(u.publishAt)}</span>}
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {viewing !== null && (
        <MediaPreviewDialog
          items={versions.map((v) => ({ file: v.file, title: `${asset.title} · ${fill(t('content.asset.version'), { n: v.versionNo })}` }))}
          start={viewing}
          onClose={() => setViewing(null)}
        />
      )}
      <RejectDialog
        version={rejecting}
        pending={reject.isPending}
        onClose={() => setRejecting(null)}
        onConfirm={(reason) => rejecting && reject.mutate({ id: rejecting.id, reason })}
      />
      <ConfirmDialog
        open={deleting}
        onClose={() => setDeleting(false)}
        onConfirm={() => remove.mutate()}
        title={t('content.asset.deleteTitle')}
        body={fill(t('content.asset.deleteBody'), { title: asset.title })}
        confirmLabel={t('content.asset.delete')}
        danger
        pending={remove.isPending}
      />
    </div>
  );
}

/** The versions, newest first. */
const versionsOf = (asset: ContentAsset): ContentAssetVersion[] => asset.versions ?? (asset.latest ? [asset.latest] : []);

/** The versions, newest first, each opening in the viewer, and the upload of the next one with its comment. */
function Versions({ asset, edit, onOpen, onReject, onAdded, onError }: {
  asset: ContentAsset; edit: boolean; onOpen: (index: number) => void; onReject: (v: ContentAssetVersion) => void; onAdded: (a: ContentAsset) => void; onError: (e: unknown) => void;
}) {
  const t = useT();
  const inputRef = useRef<HTMLInputElement>(null);
  const [comment, setComment] = useState('');
  const add = useMutation({
    mutationFn: async (file: File) => {
      const uploaded = await uploadAttachment(file);
      return api.post<ContentAsset>(`/content/assets/${asset.id}/versions`, { attachmentId: uploaded.id, ...(comment.trim() ? { comment: comment.trim() } : {}) });
    },
    onSuccess: (next) => { setComment(''); onAdded(next); toast(t('content.asset.versionAdded')); },
    onError,
    onSettled: () => { if (inputRef.current) inputRef.current.value = ''; },
  });
  const versions = versionsOf(asset);
  return (
    <section>
      <h3 className="mb-2 text-[13px] font-semibold">{t('content.asset.versionsTitle')}</h3>
      {edit && (
        <div className="mb-3 flex items-center gap-2">
          <Input value={comment} onChange={(e) => setComment(e.target.value)} placeholder={t('content.asset.versionComment')} maxLength={2000} className="flex-1" aria-label={t('content.asset.versionComment')} />
          <Button size="sm" variant="outline" onClick={() => inputRef.current?.click()} disabled={add.isPending}>
            <Upload size={13} /> {t('content.asset.newVersion')}
          </Button>
          <input ref={inputRef} type="file" hidden data-testid="asset-version-input" onChange={(e) => { const f = e.target.files?.[0]; if (f) add.mutate(f); }} />
        </div>
      )}
      {versions.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t('content.asset.noFile')}</p>
      ) : (
        <ul className="space-y-2">
          {versions.map((v, i) => (
            <li key={v.id} className={cn('flex gap-3 rounded-md border p-2', v.rejectedReason ? 'border-destructive/40 bg-destructive/5' : 'border-border')}>
              <button type="button" onClick={() => onOpen(i)} className="shrink-0" aria-label={t('content.asset.open')}>
                <MediaThumb file={v.file} alt={fill(t('content.asset.version'), { n: v.versionNo })} className="h-14 w-20 rounded" />
              </button>
              <div className="min-w-0 flex-1 text-xs">
                <div className="flex items-center gap-2">
                  <span className="text-[13px] font-medium">{fill(t('content.asset.version'), { n: v.versionNo })}</span>
                  {i === 0 && <span className="rounded bg-muted px-1 text-[11px] text-muted-foreground">{t('content.asset.latest')}</span>}
                  {v.rejectedReason && <span className="rounded bg-destructive/10 px-1 text-[11px] text-destructive">{t('content.asset.rejected')}</span>}
                  <span className="truncate text-faint">{v.file.filename}</span>
                </div>
                {v.comment && <p className="mt-0.5 text-muted-foreground">{v.comment}</p>}
                {v.rejectedReason && <p className="mt-0.5 text-destructive">{v.rejectedReason}</p>}
                <p className="mt-0.5 text-faint">{fill(t('content.asset.by'), { name: v.createdBy?.name ?? '–', when: fmtWhen(v.createdAt) })}</p>
              </div>
              {edit && !v.rejectedReason && (
                <Button size="xs" variant="ghost" className="self-start" onClick={() => onReject(v)}>{t('content.asset.reject')}</Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function RejectDialog({ version, pending, onClose, onConfirm }: {
  version: ContentAssetVersion | null; pending: boolean; onClose: () => void; onConfirm: (reason: string) => void;
}) {
  const t = useT();
  const [reason, setReason] = useState('');
  useEffect(() => { if (version) setReason(''); }, [version]);
  return (
    <Dialog open={!!version} onClose={onClose} title={fill(t('content.asset.rejectTitle'), { n: version?.versionNo ?? '' })} width={460}>
      <DialogBody onSubmit={(e) => { e.preventDefault(); if (reason.trim()) onConfirm(reason.trim()); }}>
        <p className="text-xs text-muted-foreground">{t('content.asset.rejectHint')}</p>
        <Textarea rows={3} autoFocus value={reason} onChange={(e) => setReason(e.target.value)} placeholder={t('content.asset.rejectReason')} aria-label={t('content.asset.rejectReason')} maxLength={2000} required />
        <DialogFooter>
          <Button type="button" size="sm" variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" size="sm" variant="destructive" disabled={!reason.trim() || pending}>{t('content.asset.rejectConfirm')}</Button>
        </DialogFooter>
      </DialogBody>
    </Dialog>
  );
}
