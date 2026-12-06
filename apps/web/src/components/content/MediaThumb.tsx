/**
 * A media file as a thumbnail: the image itself, or an icon for a video or
 * any other file. The src is the signed path the API handed this reader.
 *
 * OpenableThumb is the same thumbnail as a button that opens the file in a
 * preview inside Ordi: on a publication's card every pinned file opens that
 * way, for whoever can see the publication, a guest reviewing it included.
 * The preview offers the download for a file it cannot show.
 */
import { useState } from 'react';
import { FileText, Film } from 'lucide-react';
import { cn } from '../ui';
import { openExternal } from '../../lib/desktop';
import { FilePreviewFrame } from '../FilePreview';
import { resolveFileSrc } from '../../lib/uploads';
import type { ContentAssetFile } from '../../lib/queries';
import { isImageMime, isVideoMime } from './mediaHelpers';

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

/** A media file in the in-app preview: the image, video or PDF itself, with its download. */
export function MediaPreviewDialog({ file, title, onClose }: { file: ContentAssetFile; title?: string; onClose: () => void }) {
  const href = resolveFileSrc(file.src);
  return <FilePreviewFrame file={file} title={title} href={href} onClose={onClose} onDownload={() => openExternal(href)} />;
}

/** The thumbnail as a button that opens the file in the in-app preview. */
export function OpenableThumb({ file, alt, label, className }: {
  file: ContentAssetFile | null | undefined;
  alt: string;
  /** The button's accessible name and tooltip, e.g. "Open file: Launch cover". */
  label: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  if (!file) return <MediaThumb file={file} alt={alt} className={className} />;
  return (
    <>
      <button
        type="button"
        className="block w-full cursor-zoom-in focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-primary"
        onClick={() => setOpen(true)}
        aria-label={label}
        title={label}
        data-testid="media-open"
      >
        <MediaThumb file={file} alt={alt} className={className} />
      </button>
      {open && <MediaPreviewDialog file={file} title={alt} onClose={() => setOpen(false)} />}
    </>
  );
}
