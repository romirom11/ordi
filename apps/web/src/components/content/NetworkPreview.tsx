/**
 * How a publication reads where it goes out (plan 2026-12-24-004, R13): each
 * part as a post of the account, its media under the first, and the text
 * past the network's "see more" cut greyed. An aid to writing, not a copy of
 * the network's own page.
 */
import { contentTextLength } from '@ordi/shared';
import { useT } from '../../lib/i18n';
import type { ContentItemAsset } from '../../lib/queries';
import { cn } from '../ui';
import { NetworkIcon } from './shared';
import { MediaThumb } from './MediaThumb';
import { fill } from './i18n';
import { foldText } from './fold';
import './planI18n';
import './versionsI18n';

export function NetworkPreview({ parts, network, handle, color, media = [], folded = true }: {
  parts: ReadonlyArray<{ body: string }>;
  network: { kind: string; name: string; charLimit: number | null };
  handle: string;
  /** The brand's colour, for the avatar. */
  color: string;
  media?: readonly ContentItemAsset[];
  /** False for somebody who has to read all of it: the text past the cut is not greyed. */
  folded?: boolean;
}) {
  const t = useT();
  const shown = parts.filter((p) => p.body.trim());
  const cut = (body: string) => (folded ? foldText(body, network.kind) : { head: body, rest: '' });
  const folds = shown.some((p) => cut(p.body).rest);
  return (
    <div className="space-y-2" data-testid="network-preview">
      <div className="mx-auto max-w-[440px] rounded-xl border border-border bg-card p-3">
        {shown.length === 0 && media.length === 0 && <p className="py-6 text-center text-xs text-muted-foreground">{t('content.preview.empty')}</p>}
        {(shown.length ? shown : media.length ? [{ body: '' }] : []).map((p, i, all) => {
          const { head, rest } = cut(p.body);
          const over = network.charLimit === null ? 0 : contentTextLength(p.body) - network.charLimit;
          const last = i === all.length - 1;
          return (
            <div key={i} className="flex gap-2.5">
              <div className="flex flex-col items-center">
                <span aria-hidden className="grid size-8 shrink-0 place-items-center rounded-full text-white" style={{ background: color }}><NetworkIcon kind={network.kind} size={14} /></span>
                {!last && <span aria-hidden className="w-px flex-1 bg-border" />}
              </div>
              <div className={cn('min-w-0 flex-1', !last && 'pb-4')}>
                <div className="flex items-baseline gap-1.5 text-[13px]">
                  <span className="min-w-0 truncate font-semibold">{handle}</span>
                  <span className="shrink-0 text-xs text-faint">{network.name}</span>
                </div>
                <p className="mt-0.5 whitespace-pre-wrap break-words text-[13px] leading-relaxed">
                  {head}
                  {rest && <><span className="text-muted-foreground">… <span className="font-medium">{t('content.preview.more')}</span></span><span className="text-faint/80" data-testid="preview-rest">{rest}</span></>}
                </p>
                {over > 0 && <p className="mt-1 text-xs text-destructive">{fill(t('content.preview.over'), { n: over, network: network.name })}</p>}
                {i === 0 && media.length > 0 && (
                  <div className={cn('mt-2 grid gap-1 overflow-hidden rounded-lg border border-border', media.length > 1 && 'grid-cols-2')}>
                    {media.slice(0, 4).map((m, n) => (
                      <div key={m.assetVersionId} className="relative">
                        <MediaThumb file={m.file} alt={m.title} className={cn('w-full', media.length > 1 ? 'aspect-square' : 'aspect-[4/3]')} />
                        {n === 3 && media.length > 4 && <span className="absolute inset-0 grid place-items-center bg-black/50 text-lg font-semibold text-white">+{media.length - 4}</span>}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
      {folds && <p className="text-center text-[11px] text-faint">{fill(t('content.preview.foldHint'), { network: network.name })}</p>}
    </div>
  );
}
