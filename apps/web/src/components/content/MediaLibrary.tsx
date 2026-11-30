/**
 * The media library (plan 2026-11-30-001, U6): every asset of the brands
 * the reader can see, as a grid with the filters above, and a drop zone that
 * adds files to one brand's library. A dropped file goes up the one way
 * every file does (lib/uploads), loose, and the new asset claims it.
 *
 * A guest of a project has no library: the tab is not offered to them, and
 * the API refuses them anyway.
 */
import { useRef, useState, type DragEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { CircleDot, Globe, ImagePlus, Search, Shapes, Tag } from 'lucide-react';
import { CONTENT_ASSET_STATUSES, CONTENT_ASSET_TYPES, type ContentAssetStatus, type ContentAssetType } from '@ordi/shared';
import { api, ApiError } from '../../lib/api';
import { useT } from '../../lib/i18n';
import { UploadError, uploadAttachment } from '../../lib/uploads';
import { useContentAssets, useContentNetworks, type ContentAsset, type ContentBrand } from '../../lib/queries';
import { Badge, EmptyState, Input, Skeleton, Spinner, cn } from '../ui';
import { toast } from '../overlays';
import { SearchSelect } from '../SearchSelect';
import { FilterChipsRow, FilterMenu, ViewFab, type ChipSpec, type FilterDim } from '../views/ViewControls';
import { BrandDot, FILTER_PILL, NetworkIcon } from './shared';
import { fill } from './i18n';
import { MediaThumb } from './MediaThumb';
import { titleFromFilename, typeForUpload } from './mediaHelpers';
import './mediaI18n';

export const ASSET_STATUS_TONE: Record<ContentAssetStatus, string> = {
  draft: 'bg-muted text-muted-foreground',
  approved: 'bg-success/15 text-success',
  in_use: 'bg-primary/15 text-primary',
  archived: 'bg-muted text-faint',
};

export function AssetStatusBadge({ status }: { status: ContentAssetStatus }) {
  const t = useT();
  return <span className={cn('rounded px-1.5 py-0.5 text-[11px] font-medium', ASSET_STATUS_TONE[status])}>{t(`content.assetStatus.${status}`)}</span>;
}

export function MediaLibrary({ brands, onOpen }: { brands: ContentBrand[]; onOpen: (id: string) => void }) {
  const t = useT();
  const qc = useQueryClient();
  const networks = useContentNetworks();
  const [brandId, setBrandId] = useState('');
  const [type, setType] = useState<ContentAssetType | ''>('');
  const [networkId, setNetworkId] = useState('');
  const [status, setStatus] = useState<ContentAssetStatus | ''>('');
  const [tag, setTag] = useState('');
  const [text, setText] = useState('');
  const assets = useContentAssets({
    brandId: brandId || undefined, type: type || undefined, networkId: networkId || undefined,
    status: status || undefined, tags: tag.trim() || undefined, q: text.trim() || undefined,
  });

  // Uploads go to one brand whose project the reader works on.
  const writable = brands.filter((b) => b.access.edit);
  const [uploadBrand, setUploadBrand] = useState('');
  const target = writable.find((b) => b.id === (uploadBrand || brandId)) ?? writable[0];
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState(false);

  /** One at a time: one clear error per file beats a burst of them. */
  const upload = async (files: File[]) => {
    if (!target || !files.length) return;
    setUploading(true);
    let ok = 0;
    let firstError: string | null = null;
    for (const file of files) {
      try {
        const uploaded = await uploadAttachment(file);
        await api.post<ContentAsset>('/content/assets', {
          brandId: target.id, title: titleFromFilename(file.name), type: typeForUpload(file.type, type),
          networks: networkId ? [networkId] : [], attachmentId: uploaded.id,
        });
        ok += 1;
      } catch (e) {
        const message = e instanceof UploadError ? t(e.messageKey) : e instanceof ApiError ? e.message : t('uploads.failed');
        if (!firstError) firstError = files.length > 1 ? `${file.name}: ${message}` : message;
      }
    }
    setUploading(false);
    if (inputRef.current) inputRef.current.value = '';
    if (ok) qc.invalidateQueries({ queryKey: ['content-assets'] });
    if (firstError) toast.error(firstError);
    else toast(ok === 1 ? t('content.media.uploaded') : fill(t('content.media.uploadedN'), { n: ok }));
  };

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    if (target) void upload([...e.dataTransfer.files]);
  };

  // The filters, in the shared Filter popover; picking the picked value again takes it back.
  const nets = networks.data ?? [];
  const dims: FilterDim[] = [
    {
      key: 'brand', label: t('content.filter.brand'), icon: <Tag size={14} />, count: brandId ? 1 : 0,
      options: brands.map((b) => ({ key: b.id, icon: <BrandDot color={b.color} size={9} />, label: b.name, selected: brandId === b.id, toggle: () => setBrandId(brandId === b.id ? '' : b.id) })),
    },
    {
      key: 'type', label: t('content.asset.type'), icon: <Shapes size={14} />, count: type ? 1 : 0,
      options: CONTENT_ASSET_TYPES.map((ty) => ({ key: ty, icon: <Shapes size={14} />, label: t(`content.assetType.${ty}`), selected: type === ty, toggle: () => setType(type === ty ? '' : ty) })),
    },
    {
      key: 'network', label: t('content.asset.networks'), icon: <Globe size={14} />, count: networkId ? 1 : 0,
      options: nets.map((n) => ({ key: n.id, icon: <NetworkIcon kind={n.kind} size={14} />, label: n.name, selected: networkId === n.id, toggle: () => setNetworkId(networkId === n.id ? '' : n.id) })),
    },
    {
      key: 'status', label: t('content.asset.status'), icon: <CircleDot size={14} />, count: status ? 1 : 0,
      options: CONTENT_ASSET_STATUSES.map((st) => ({ key: st, icon: <CircleDot size={14} />, label: t(`content.assetStatus.${st}`), selected: status === st, toggle: () => setStatus(status === st ? '' : st) })),
    },
  ];
  const chipBrand = brands.find((b) => b.id === brandId);
  const chipNet = nets.find((n) => n.id === networkId);
  const chips: ChipSpec[] = [
    ...(brandId ? [{ key: 'brand', icon: chipBrand ? <BrandDot color={chipBrand.color} size={8} /> : <Tag size={12} />, label: chipBrand?.name ?? t('content.filter.brand'), onRemove: () => setBrandId('') }] : []),
    ...(type ? [{ key: 'type', icon: <Shapes size={12} className="text-muted-foreground" />, label: t(`content.assetType.${type}`), onRemove: () => setType('') }] : []),
    ...(networkId ? [{ key: 'network', icon: chipNet ? <NetworkIcon kind={chipNet.kind} size={12} /> : <Globe size={12} />, label: chipNet?.name ?? t('content.asset.networks'), onRemove: () => setNetworkId('') }] : []),
    ...(status ? [{ key: 'status', icon: <CircleDot size={12} className="text-muted-foreground" />, label: t(`content.assetStatus.${status}`), onRemove: () => setStatus('') }] : []),
  ];

  const list = assets.data ?? [];
  const filtered = !!(brandId || type || networkId || status || tag.trim() || text.trim());

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* One quiet line with the two text fields; the other filters sit behind
          the floating Filter button and show as chips once set, as on the plan. */}
      <div className="flex min-h-[44px] flex-wrap items-center gap-2 border-b border-border px-4 py-1.5">
        <div className="relative w-56">
          <Search size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-faint" aria-hidden />
          <Input value={text} onChange={(e) => setText(e.target.value)} placeholder={t('content.media.search')} aria-label={t('content.media.search')} className="pl-7" />
        </div>
        <div className="w-32">
          <Input value={tag} onChange={(e) => setTag(e.target.value)} placeholder={t('content.media.tag')} aria-label={t('content.media.tag')} />
        </div>
      </div>
      <FilterChipsRow chips={chips} onClear={() => { setBrandId(''); setType(''); setNetworkId(''); setStatus(''); }} />
      <ViewFab>
        <FilterMenu dims={dims} active={chips.length > 0} side="top" />
      </ViewFab>

      {/* pb-16: room under the last row for the floating filter button. */}
      <div className="space-y-4 p-4 pb-16">
        {writable.length > 0 ? (
          <div
            onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
            onDragLeave={() => setDragging(false)}
            onDrop={onDrop}
            data-testid="media-dropzone"
            className={cn(
              'flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-dashed border-border-strong px-4 py-3 text-[13px] text-muted-foreground transition-colors duration-150',
              dragging && 'border-primary bg-primary/5 text-foreground',
            )}
          >
            {uploading ? <Spinner className="h-4 w-4" /> : <ImagePlus size={16} aria-hidden />}
            {uploading ? (
              <span>{t('content.media.uploading')}</span>
            ) : (
              <span>
                {t('content.media.dropHere')}{' '}
                <button type="button" className="font-medium text-primary hover:underline" onClick={() => inputRef.current?.click()}>{t('content.media.choose')}</button>
              </span>
            )}
            <div className="ml-auto flex items-center gap-2 text-xs">
              <span aria-hidden>{t('content.media.uploadTo')}</span>
              <SearchSelect
                className={FILTER_PILL}
                ariaLabel={t('content.media.uploadTo')}
                value={target?.id ?? ''}
                onChange={setUploadBrand}
                disabled={uploading}
                options={writable.map((b) => ({ value: b.id, label: b.name, icon: <BrandDot color={b.color} size={8} /> }))}
              />
            </div>
            <input
              ref={inputRef}
              type="file"
              multiple
              hidden
              data-testid="media-file-input"
              onChange={(e) => void upload([...(e.target.files ?? [])])}
            />
          </div>
        ) : (
          <p className="text-xs text-faint">{t('content.media.noBrandToUpload')}</p>
        )}

        {assets.isLoading ? (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">{[0, 1, 2, 3, 4].map((i) => <Skeleton key={i} className="aspect-[4/3] w-full" />)}</div>
        ) : assets.isError ? (
          <p className="text-sm text-destructive">{t('content.media.loadFailed')}</p>
        ) : list.length === 0 ? (
          <div className="rounded-lg border border-border bg-card">
            <EmptyState icon={<ImagePlus size={18} />} title={filtered ? t('content.media.noMatch') : t('content.media.empty')} hint={filtered ? undefined : t('content.media.emptyHint')} />
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5" data-testid="media-grid">
            {list.map((a) => <AssetTile key={a.id} asset={a} onOpen={() => onOpen(a.id)} />)}
          </div>
        )}
      </div>
    </div>
  );
}

function AssetTile({ asset: a, onOpen }: { asset: ContentAsset; onOpen: () => void }) {
  const t = useT();
  const rejected = !!a.latest?.rejectedReason;
  return (
    <button
      type="button"
      onClick={onOpen}
      className="group flex flex-col overflow-hidden rounded-lg border border-border bg-card text-left transition-colors duration-150 hover:border-border-strong"
    >
      <MediaThumb file={a.latest?.file} alt={a.title} className="aspect-[4/3] w-full" />
      <div className="space-y-1 px-2.5 py-2">
        <div className="flex items-center gap-1.5">
          <BrandDot color={a.brand.color} size={8} />
          <span className="truncate text-[13px] font-medium" title={a.title}>{a.title}</span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
          <AssetStatusBadge status={a.status} />
          <span>{t(`content.assetType.${a.type}`)}</span>
          {a.width && a.height ? <span className="font-mono">{a.width}×{a.height}</span> : null}
          {a.networks.map((n) => <NetworkIcon key={n.id} kind={n.kind} size={11} />)}
          <span className="ml-auto font-mono text-faint">{fill(t('content.media.versions'), { n: a.versionCount })}</span>
        </div>
        {rejected && <Badge className="bg-destructive/10 text-destructive">{t('content.asset.rejected')}</Badge>}
      </div>
    </button>
  );
}
