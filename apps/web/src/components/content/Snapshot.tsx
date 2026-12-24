/**
 * What a person approved, ready to publish by hand: each part to copy and
 * the pinned media to open or download. The card and the "To publish" queue
 * show the same (plan 2026-12-24-004, R9).
 */
import { useState } from 'react';
import { Check, Copy, Download } from 'lucide-react';
import { downloadFile } from '../../lib/fileLinks';
import { useT } from '../../lib/i18n';
import type { ContentItem } from '../../lib/queries';
import { Button, IconButton, cn } from '../ui';
import { toast } from '../overlays';
import { MediaPreviewDialog, OpenableThumb } from './MediaThumb';
import { fill } from './i18n';
import { partLabel } from './itemBits';
import './planI18n';
import './mediaI18n';
import './publishI18n';

export function SnapshotParts({ parts }: { parts: ReadonlyArray<{ body: string }> }) {
  const t = useT();
  /** Which part was copied last: posting a thread by hand, it is easy to lose one's place. */
  const [copied, setCopied] = useState<number | null>(null);
  const copy = async (i: number, text: string) => {
    try {
      if (!navigator.clipboard) throw new Error('no clipboard');
      await navigator.clipboard.writeText(text);
      setCopied(i);
      toast(t('content.snapshot.copied'));
    } catch {
      toast.error(t('content.snapshot.copyFailed'));
    }
  };
  return (
    <div className="space-y-2">
      {parts.map((p, i) => (
        <div key={i} className="rounded-md border border-border bg-card">
          <div className="flex items-center justify-between border-b border-border px-3 py-1">
            <span className="font-mono text-xs text-muted-foreground">{partLabel(i, parts.length, t)}</span>
            <Button type="button" size="xs" variant="ghost" onClick={() => void copy(i, p.body)} aria-label={fill(t('content.snapshot.copyPart'), { n: i + 1 })}>
              {copied === i ? <Check size={12} className="text-success" /> : <Copy size={12} />} {t('content.snapshot.copy')}
            </Button>
          </div>
          <p className="whitespace-pre-wrap break-words px-3 py-2 text-[13px] leading-relaxed" data-testid={`snapshot-part-${i}`}>{p.body}</p>
        </div>
      ))}
    </div>
  );
}

export function SnapshotMedia({ item, className }: { item: ContentItem; className?: string }) {
  const t = useT();
  const [viewing, setViewing] = useState<string | null>(null);
  const ids = item.snapshot?.assets ?? [];
  if (!ids.length) return null;
  const pinned = ids.map((id) => item.assets?.find((a) => a.assetVersionId === id));
  return (
    <div className={className}>
      <span className="mb-1 block text-xs font-medium text-muted-foreground">{t('content.snapshot.media')}</span>
      <ol className="flex flex-wrap gap-2" data-testid="snapshot-media">
        {ids.map((id, i) => {
          const m = pinned[i];
          return (
            <li key={id} className="w-32 overflow-hidden rounded border border-border bg-card" title={m ? `${m.title} · v${m.versionNo}` : id}>
              <OpenableThumb file={m?.file} alt={m ? `${i + 1}. ${m.title}` : String(i + 1)} label={fill(t('content.itemMedia.open'), { title: m?.title ?? String(i + 1) })} className="aspect-[4/3] w-full" onOpen={() => setViewing(id)} />
              {m && (
                <div className="flex items-center gap-1 px-1 py-0.5 text-[11px]">
                  <span className={cn('min-w-0 flex-1 truncate')}>{i + 1}. {m.title} <span className="font-mono text-faint">v{m.versionNo}</span></span>
                  <IconButton
                    type="button"
                    size="sm"
                    aria-label={fill(t('content.publish.download'), { title: m.title })}
                    title={fill(t('content.publish.download'), { title: m.title })}
                    onClick={() => { void downloadFile(m.file.src, m.file.filename).catch(() => toast.error(t('content.publish.downloadFailed'))); }}
                  >
                    <Download size={12} />
                  </IconButton>
                </div>
              )}
            </li>
          );
        })}
      </ol>
      {viewing !== null && (
        <MediaPreviewDialog items={ids.map((id, i) => ({ id, file: pinned[i]?.file, title: pinned[i]?.title ?? '' }))} openId={viewing} onClose={() => setViewing(null)} />
      )}
    </div>
  );
}
