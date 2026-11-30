/**
 * A media file as a thumbnail: the image itself, or an icon for a video or
 * any other file. The src is the signed path the API handed this reader.
 */
import { FileText, Film } from 'lucide-react';
import { cn } from '../ui';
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
  return <div className={box} aria-label={alt} role="img">{isVideoMime(file.mime) ? <Film size={22} /> : <FileText size={20} />}</div>;
}
