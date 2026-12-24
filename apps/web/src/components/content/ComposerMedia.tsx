/**
 * The files of a publication that is still being written: picked, dropped or
 * pasted, shown in their order, and uploaded only when it is saved.
 */
import { useEffect, useRef, useState } from 'react';
import { ImagePlus, X } from 'lucide-react';
import { useT } from '../../lib/i18n';
import type { ContentItemAsset } from '../../lib/queries';
import { Button } from '../ui';
import { MediaThumb } from './MediaThumb';
import { titleFromFilename } from './mediaHelpers';
import { fill } from './i18n';
import './mediaI18n';

/** The picked files as the card shows its media, read from this computer until they are uploaded. */
export function useLocalMedia(files: readonly File[]): ContentItemAsset[] {
  const [media, setMedia] = useState<ContentItemAsset[]>([]);
  useEffect(() => {
    const next = files.map((file, position): ContentItemAsset => ({
      assetVersionId: `local-${position}`, position, assetId: '', title: titleFromFilename(file.name), type: 'other', versionNo: 1,
      file: { id: '', filename: file.name, mime: file.type, size: file.size, src: URL.createObjectURL(file) },
    }));
    setMedia(next);
    return () => { for (const m of next) URL.revokeObjectURL(m.file.src); };
  }, [files]);
  return media;
}

export function ComposerMedia({ media, disabled, onAdd, onRemove }: {
  media: readonly ContentItemAsset[]; disabled: boolean; onAdd: (files: File[]) => void; onRemove: (index: number) => void;
}) {
  const t = useT();
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="space-y-2">
      {media.length > 0 && (
        <ol className="flex flex-wrap gap-2" data-testid="composer-media">
          {media.map((m, i) => (
            <li key={m.file.src} className="relative w-24 overflow-hidden rounded-md border border-border" title={m.file.filename}>
              <MediaThumb file={m.file} alt={m.title} className="aspect-square w-full" />
              <button
                type="button" disabled={disabled} onClick={() => onRemove(i)} aria-label={fill(t('content.itemMedia.detach'), { title: m.title })}
                className="absolute right-1 top-1 grid size-6 place-items-center rounded-full bg-background/85 text-foreground transition-colors duration-150 hover:bg-background"
              >
                <X size={13} />
              </button>
            </li>
          ))}
        </ol>
      )}
      <Button type="button" size="xs" variant="outline" disabled={disabled} onClick={() => input.current?.click()}><ImagePlus size={12} /> {t('content.itemMedia.upload')}</Button>
      <input
        ref={input} type="file" multiple hidden aria-label={t('content.itemMedia.upload')}
        onChange={(e) => { onAdd([...(e.target.files ?? [])]); e.target.value = ''; }}
      />
    </div>
  );
}
