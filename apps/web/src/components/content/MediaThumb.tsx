/**
 * A media file as a thumbnail: the image itself, or an icon for a video or
 * any other file. The src is the signed path the API handed this reader.
 *
 * OpenableThumb is the same thumbnail as a button that opens the file in
 * MediaPreviewDialog, inside ordi: on a publication's card every pinned file
 * opens that way, for whoever can see the publication, a guest reviewing it
 * included. Only the dialog's Download button leaves ordi.
 */
import { useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, FileText, Film } from 'lucide-react';
import { cn, IconButton } from '../ui';
import { FileDownloadButton, FileViewerDialog } from '../FilePreview';
import { openExternal } from '../../lib/desktop';
import { useT } from '../../lib/i18n';
import { isTextEntry } from '../../lib/overlayA11y';
import { resolveFileSrc } from '../../lib/uploads';
import type { ContentAssetFile } from '../../lib/queries';
import { fill } from './i18n';
import { isImageMime, isVideoMime } from './mediaHelpers';
import './mediaI18n';

export function MediaThumb({ file, alt, className, onSize }: {
  file: ContentAssetFile | null | undefined;
  alt: string;
  className?: string;
  /** The image's own pixel size, read once it loads. */
  onSize?: (size: { width: number; height: number }) => void;
}) {
  const box = cn('flex items-center justify-center overflow-hidden bg-muted text-faint', className);
  if (!file) return <div className={box} aria-hidden><FileText size={20} /></div>;
  if (isImageMime(file.mime)) {
    return (
      <div className={box}>
        <img
          src={resolveFileSrc(file.src)}
          alt={alt}
          loading="lazy"
          className="h-full w-full object-cover"
          onLoad={(e) => onSize?.({ width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight })}
        />
      </div>
    );
  }
  return (
    <div className={cn(box, 'flex-col gap-1 px-2')} aria-label={alt} role="img">
      {isVideoMime(file.mime) ? <Film size={22} /> : <FileText size={20} />}
      <span className="max-w-full truncate text-[10px]" aria-hidden>{file.filename}</span>
    </div>
  );
}

/** The thumbnail as a button that opens the file in ordi's own viewer, through `onOpen`. */
export function OpenableThumb({ file, alt, label, className, onOpen }: {
  file: ContentAssetFile | null | undefined;
  alt: string;
  /** The button's accessible name and tooltip, e.g. "Open file: Launch cover". */
  label: string;
  className?: string;
  onOpen: () => void;
}) {
  if (!file) return <MediaThumb file={file} alt={alt} className={className} />;
  return (
    <button
      type="button"
      className="block w-full cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-primary"
      onClick={onOpen}
      aria-label={label}
      title={label}
      data-testid="media-open"
    >
      <MediaThumb file={file} alt={alt} className={className} />
    </button>
  );
}

/** One file of a list the viewer steps through; an entry without a file is skipped. */
export interface MediaEntry { file: ContentAssetFile | null | undefined; title: string }

/**
 * Media files shown inside ordi, starting at `items[start]`. With several,
 * the arrows in the footer and the ← and → keys step to the previous and
 * next one. Download opens the original outside ordi.
 */
export function MediaPreviewDialog({ items, start, onClose }: { items: MediaEntry[]; start: number; onClose: () => void }) {
  const t = useT();
  const shown = items.filter((m): m is MediaEntry & { file: ContentAssetFile } => !!m.file);
  const [at, setAt] = useState(() => Math.max(0, shown.findIndex((m) => m === items[start])));
  const i = Math.min(at, shown.length - 1);
  const count = shown.length;

  useEffect(() => {
    if (count < 2) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      // A video or audio player seeks with the arrows, a text field moves its caret.
      const el = e.target instanceof Element ? e.target : null;
      if (el && (isTextEntry(el) || el.closest('video, audio'))) return;
      e.preventDefault();
      const step = e.key === 'ArrowLeft' ? -1 : 1;
      setAt((n) => Math.min(count - 1, Math.max(0, n + step)));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [count]);

  const cur = shown[i];
  if (!cur) return null;
  const href = resolveFileSrc(cur.file.src);
  return (
    <FileViewerDialog
      file={cur.file}
      href={href}
      title={cur.title}
      onClose={onClose}
      footerStart={count > 1 && (
        <>
          <IconButton type="button" size="sm" disabled={i === 0} onClick={() => setAt(i - 1)} aria-label={t('content.mediaPreview.prev')}>
            <ChevronLeft size={14} />
          </IconButton>
          <span className="font-mono text-xs text-muted-foreground" data-testid="media-preview-position">{fill(t('content.mediaPreview.position'), { n: i + 1, total: count })}</span>
          <IconButton type="button" size="sm" disabled={i === count - 1} onClick={() => setAt(i + 1)} aria-label={t('content.mediaPreview.next')}>
            <ChevronRight size={14} />
          </IconButton>
        </>
      )}
      footer={<FileDownloadButton onClick={() => openExternal(href)} />}
    />
  );
}
