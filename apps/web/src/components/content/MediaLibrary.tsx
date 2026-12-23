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
import { CircleDot, Globe, Hash, ImagePlus, Shapes, Tag, Upload } from 'lucide-react';
import { CONTENT_ASSET_STATUSES, CONTENT_ASSET_TYPES, type ContentAssetStatus, type ContentAssetType } from '@ordi/shared';
import { api, ApiError } from '../../lib/api';
import { useT } from '../../lib/i18n';
import { UploadError, uploadAttachment } from '../../lib/uploads';
import { useContentAssets, useContentNetworks, type ContentAsset, type ContentBrand } from '../../lib/queries';
import { Badge, Button, EmptyState, Skeleton, Spinner, cn } from '../ui';
import { toast } from '../overlays';
import { SearchSelect } from '../SearchSelect';
import { useAssistantList } from '../assistant/AssistantContext';
import { pickedFilters } from '../assistant/listFilters';
import { FilterChipsRow, FilterMenu, ToolbarPortal, ToolbarSearch, ViewFab, type ChipSpec, type FilterDim } from '../views/ViewControls';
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

export function MediaLibrary({ brands, onOpen, toolbarSlot }: {
  brands: ContentBrand[]; onOpen: (id: string) => void;
  /** The page's tab line (TabToolbar): the search and the upload sit there, as on the other tabs. */
  toolbarSlot?: HTMLElement | null;
}) {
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
    status: status || undefined, tags: tag || undefined, q: text.trim() || undefined,
  });
  // The tags to filter by: every one in the library the reader sees, not only those left after filtering.
  const library = useContentAssets({});
  const tags = [...new Set((library.data ?? []).flatMap((a) => a.tags))].sort((a, b) => a.localeCompare(b));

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

  // The whole library takes a drop; the counter keeps the highlight steady while the pointer crosses tiles.
  const dragDepth = useRef(0);
  const dragProps = target ? {
    onDragEnter: (e: DragEvent<HTMLDivElement>) => { if (!e.dataTransfer.types.includes('Files')) return; dragDepth.current += 1; setDragging(true); },
    onDragOver: (e: DragEvent<HTMLDivElement>) => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); },
    onDragLeave: () => { dragDepth.current = Math.max(0, dragDepth.current - 1); if (!dragDepth.current) setDragging(false); },
    onDrop: (e: DragEvent<HTMLDivElement>) => { dragDepth.current = 0; onDrop(e); },
  } : {};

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
    ...(tags.length ? [{
      key: 'tag', label: t('content.media.tag'), icon: <Hash size={14} />, count: tag ? 1 : 0,
      options: tags.map((tg) => ({ key: tg, icon: <Hash size={14} />, label: tg, selected: tag === tg, toggle: () => setTag(tag === tg ? '' : tg) })),
    }] : []),
    {
      key: 'status', label: t('content.asset.status'), icon: <CircleDot size={14} />, count: status ? 1 : 0,
      options: CONTENT_ASSET_STATUSES.map((st) => ({ key: st, icon: <CircleDot size={14} />, label: t(`content.assetStatus.${st}`), selected: status === st, toggle: () => setStatus(status === st ? '' : st) })),
    },
  ];
  useAssistantList({ view: 'content_media', filters: pickedFilters(dims, text, { brand: brandId, network: networkId, tag }) });
  const chipBrand = brands.find((b) => b.id === brandId);
  const chipNet = nets.find((n) => n.id === networkId);
  const chips: ChipSpec[] = [
    ...(brandId ? [{ key: 'brand', icon: chipBrand ? <BrandDot color={chipBrand.color} size={8} /> : <Tag size={12} />, label: chipBrand?.name ?? t('content.filter.brand'), onRemove: () => setBrandId('') }] : []),
    ...(type ? [{ key: 'type', icon: <Shapes size={12} className="text-muted-foreground" />, label: t(`content.assetType.${type}`), onRemove: () => setType('') }] : []),
    ...(networkId ? [{ key: 'network', icon: chipNet ? <NetworkIcon kind={chipNet.kind} size={12} /> : <Globe size={12} />, label: chipNet?.name ?? t('content.asset.networks'), onRemove: () => setNetworkId('') }] : []),
    ...(status ? [{ key: 'status', icon: <CircleDot size={12} className="text-muted-foreground" />, label: t(`content.assetStatus.${status}`), onRemove: () => setStatus('') }] : []),
    ...(tag ? [{ key: 'tag', icon: <Hash size={12} className="text-muted-foreground" />, label: tag, onRemove: () => setTag('') }] : []),
  ];

  const list = assets.data ?? [];
  const filtered = !!(brandId || type || networkId || status || tag || text.trim());
  const chooseFiles = () => inputRef.current?.click();

  return (
    <div className="relative flex min-h-0 flex-1 flex-col" {...dragProps} data-testid="media-dropzone">
      {/* The tab line holds the search and the upload, as the other tabs hold theirs; the
          other filters sit behind the floating Filter button and show as chips once set. */}
      <ToolbarPortal slot={toolbarSlot}>
        <div className="tab-strip-end flex flex-wrap items-center gap-2">
          <ToolbarSearch value={text} onChange={setText} placeholder={t('content.media.search')} />
          {target && (
            <>
              <span className="tab-strip-divider h-4 w-px bg-border" aria-hidden />
              <SearchSelect
                className={FILTER_PILL}
                triggerClassName="h-7"
                ariaLabel={t('content.media.uploadTo')}
                value={target.id}
                onChange={setUploadBrand}
                disabled={uploading}
                align="end"
                options={writable.map((b) => ({ value: b.id, label: b.name, icon: <BrandDot color={b.color} size={8} /> }))}
              />
              {/* The label goes on a phone, so the search, the brand and the button keep one line. */}
              <Button size="sm" variant="outline" onClick={chooseFiles} disabled={uploading} aria-label={t('content.media.upload')} title={`${t('content.media.uploadTo')} ${target.name}`}>
                {uploading ? <Spinner className="h-3.5 w-3.5" /> : <Upload size={14} />}
                <span className="max-sm:hidden">{uploading ? t('content.media.uploading') : t('content.media.upload')}</span>
              </Button>
            </>
          )}
        </div>
      </ToolbarPortal>
      <FilterChipsRow chips={chips} onClear={() => { setBrandId(''); setType(''); setNetworkId(''); setStatus(''); setTag(''); }} />
      <ViewFab>
        <FilterMenu dims={dims} active={chips.length > 0} side="top" />
      </ViewFab>
      <input
        ref={inputRef}
        type="file"
        multiple
        hidden
        data-testid="media-file-input"
        onChange={(e) => void upload([...(e.target.files ?? [])])}
      />

      {/* pb-16: room under the last row for the floating filter button. */}
      <div className="p-4 pb-16">
        {writable.length === 0 && <p className="mb-3 text-xs text-faint">{t('content.media.noBrandToUpload')}</p>}
        {assets.isLoading ? (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">{[0, 1, 2, 3, 4].map((i) => <Skeleton key={i} className="aspect-[4/3] w-full" />)}</div>
        ) : assets.isError ? (
          <p className="text-sm text-destructive">{t('content.media.loadFailed')}</p>
        ) : list.length === 0 ? (
          filtered ? (
            <EmptyState icon={<ImagePlus size={20} />} title={t('content.media.noMatch')} />
          ) : (
            <EmptyState
              icon={<ImagePlus size={20} />}
              title={t('content.media.empty')}
              hint={target ? t('content.media.emptyHint') : undefined}
              action={target && (
                <Button size="sm" variant="primary" onClick={chooseFiles} disabled={uploading}>
                  <Upload size={14} /> {t('content.media.upload')}
                </Button>
              )}
            />
          )
        ) : (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5" data-testid="media-grid">
            {list.map((a) => <AssetTile key={a.id} asset={a} onOpen={() => onOpen(a.id)} />)}
          </div>
        )}
      </div>

      {dragging && target && (
        <div className="pointer-events-none absolute inset-2 z-20 grid place-items-center rounded-lg border-2 border-dashed border-primary bg-primary/5 backdrop-blur-[1px]">
          <span className="flex items-center gap-2 rounded-md bg-elevated px-3 py-2 text-[13px] font-medium shadow-pop">
            <ImagePlus size={16} aria-hidden /> {fill(t('content.media.dropToAdd'), { brand: target.name })}
          </span>
        </div>
      )}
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
