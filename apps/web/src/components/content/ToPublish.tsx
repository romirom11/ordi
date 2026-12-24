/**
 * The "To publish" queue at /content/publish (plan 2026-12-24-004, U3, R9):
 * what is approved and overdue or due today, each with everything needed to
 * publish it by hand – the approved text to copy, the media to download, the
 * network to open, the field for the link. What comes next is folded.
 *
 * It shows the approved snapshot, never the current parts, and marking it
 * published sends the snapshot's hash back: a publication that changed since
 * is refused, and the person is told not to publish what they copied. The
 * reminder of a publication's time opens this page at it (?item=).
 */
import { useEffect, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, ExternalLink, Send } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import { openExternal } from '../../lib/desktop';
import { useT } from '../../lib/i18n';
import { Link, useSearchParams } from '../../lib/router';
import { usePublishQueue, type ContentBrand, type ContentItem } from '../../lib/queries';
import { Button, EmptyState, Input, Skeleton, cn } from '../ui';
import { toast } from '../overlays';
import { BrandDot } from './shared';
import { fill } from './i18n';
import { AccountLabel, fmtTime, fmtWhen, itemTitle } from './itemBits';
import { publishedByHand } from './delivery';
import { DeliveryStatus } from './DeliveryStatus';
import { publishTarget } from './publishTarget';
import { rememberShown, type ShownTexts } from './shownTexts';
import { SnapshotMedia, SnapshotParts } from './Snapshot';
import './planI18n';
import './publishI18n';

export function ToPublish({ brands }: { brands: ContentBrand[] }) {
  const t = useT();
  const q = usePublishQueue();
  const focus = useSearchParams().get('item');
  /** What comes next: folded under today's, open when it is all there is, unless the person says otherwise. */
  const [unfold, setUnfold] = useState<boolean | null>(null);
  const [shown, setShown] = useState<ShownTexts>({});
  const seen = rememberShown(shown, q.data?.due ?? []);
  if (seen !== shown) setShown(seen);

  if (q.isLoading) return <div className="mx-auto w-full max-w-3xl space-y-3 p-4">{[0, 1].map((i) => <Skeleton key={i} className="h-40 w-full" />)}</div>;
  if (!q.data) return <p className="p-4 text-sm text-muted-foreground">{t('content.publish.failed')}</p>;
  const { due, moreDue, later: next } = q.data;
  const later = unfold ?? due.length === 0;
  const accountUrl = (i: ContentItem) => brands.find((b) => b.id === i.brand.id)?.accounts.find((a) => a.id === i.account.id)?.url;

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-3xl space-y-4 p-4">
        {due.length === 0 && <EmptyState icon={<Send size={18} />} title={t('content.publish.empty')} hint={t('content.publish.emptyHint')} />}
        {due.map((i) => <DueItem key={i.id} item={i} accountUrl={accountUrl(i)} focused={i.id === focus} replaced={seen[i.id]?.replaced ?? false} />)}
        {moreDue && <p className="text-xs text-muted-foreground">{fill(t('content.publish.more'), { n: due.length })}</p>}
        {next.length > 0 && (
          <section>
            <button
              type="button"
              onClick={() => setUnfold(!later)}
              aria-expanded={later}
              className="inline-flex items-center gap-1 rounded-md px-1 py-1 text-[13px] font-medium text-muted-foreground transition-colors duration-150 hover:text-foreground"
            >
              <ChevronRight size={14} aria-hidden className={cn('transition-transform duration-150', later && 'rotate-90')} /> {fill(t('content.publish.later'), { n: next.length })}
            </button>
            {later && (
              <ul className="mt-1 divide-y divide-border rounded-lg border border-border bg-card">
                {next.map((i) => (
                  <li key={i.id}>
                    <Link to={`/content?item=${i.id}`} className="flex flex-wrap items-center gap-x-3 gap-y-0.5 px-3 py-2 text-[13px] transition-colors duration-150 hover:bg-muted/50">
                      <span className="w-40 shrink-0 text-xs text-muted-foreground">{i.publishAt && fmtWhen(i.publishAt)}</span>
                      <span className="order-last min-w-0 basis-full truncate sm:order-none sm:flex-1 sm:basis-0">{itemTitle(i, t('content.untitled'))}</span>
                      <span className="ml-auto inline-flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground"><BrandDot color={i.brand.color} size={8} /><AccountLabel account={i.account} /></span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}
      </div>
    </div>
  );
}

function DueItem({ item, accountUrl, focused, replaced }: {
  item: ContentItem; accountUrl: string | null | undefined; focused: boolean;
  /** Approved again with other text since the queue was opened. */
  replaced: boolean;
}) {
  const t = useT();
  const qc = useQueryClient();
  const [url, setUrl] = useState('');
  const ref = useRef<HTMLElement>(null);
  useEffect(() => { if (focused) ref.current?.scrollIntoView({ block: 'start' }); }, [focused]);
  // Approved again with other text while it was open: a link pasted for the
  // old text does not carry over.
  const [shown, setShown] = useState(item.snapshotHash);
  if (shown !== item.snapshotHash) {
    setShown(item.snapshotHash);
    setUrl('');
  }
  const snap = item.snapshot;
  const valid = /^https?:\/\/\S+$/i.test(url.trim());
  const overdue = !!item.publishAt && new Date(item.publishAt).getTime() < Date.now() && !['scheduled', 'sending'].includes(item.delivery?.state ?? '');

  const done = useMutation({
    mutationFn: () => api.post(`/content/items/${item.id}/published`, { url: url.trim(), snapshotHash: item.snapshotHash }),
    onSuccess: () => {
      toast(t('content.done.published'));
      qc.invalidateQueries({ queryKey: ['content-items'] });
      qc.invalidateQueries({ queryKey: ['content-item', item.id] });
    },
    onError: (e) => {
      const changed = e instanceof ApiError && e.status === 409;
      toast.error(changed ? t('content.publish.changed') : e instanceof ApiError ? e.message : t('content.action.failed'));
      if (changed) qc.invalidateQueries({ queryKey: ['content-items'] });
    },
  });

  if (!snap) return null;
  const target = publishTarget(snap, item.account.network.kind, accountUrl);
  const network = item.account.network.name;
  const byHand = publishedByHand(item);
  return (
    <article
      ref={ref}
      aria-label={itemTitle(item, t('content.untitled'))}
      data-testid="to-publish"
      className={cn('scroll-mt-4 rounded-lg border bg-card p-3 sm:p-4', focused ? 'border-primary/60 ring-2 ring-ring/25' : 'border-border')}
    >
      <header className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className={cn('text-[13px] font-semibold tabular-nums', overdue && 'text-warning')}>
          {item.publishAt && (isToday(item.publishAt) ? `${t('content.publish.today')}, ${fmtTime(item.publishAt)}` : fmtWhen(item.publishAt))}
        </span>
        {overdue && <span className="rounded bg-warning/15 px-1.5 py-px text-[11px] font-medium text-warning">{t('content.publish.overdue')}</span>}
        <Link to={`/content?item=${item.id}`} className="ml-auto text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline sm:order-last">{t('content.publish.openCard')}</Link>
        <span className="flex min-w-0 basis-full flex-wrap items-center gap-1.5 text-xs text-muted-foreground sm:basis-auto">
          <BrandDot color={item.brand.color} size={8} /><span>{item.brand.name}</span><span aria-hidden>·</span><AccountLabel account={item.account} /><span aria-hidden>·</span><span>{t(`content.type.${item.type}`)}</span>
        </span>
      </header>
      {item.topic.trim() && <h3 className="mb-2 text-[13px] font-medium">{item.topic}</h3>}
      {item.assignee && (
        <p className="mb-2 text-xs text-muted-foreground">
          {fill(t(item.assignee.actorType === 'agent' ? 'content.publish.agent' : 'content.publish.assignee'), { name: item.assignee.name })}
        </p>
      )}
      {replaced && <p role="status" className="mb-2 rounded-md border border-warning/40 bg-warning/5 px-3 py-2 text-xs text-warning">{t('content.publish.replaced')}</p>}
      <DeliveryStatus item={item} className="mb-3" />
      <SnapshotParts key={item.snapshotHash} parts={snap.parts} />
      <SnapshotMedia item={item} className="mt-3" />
      {byHand && <div className="mt-3 flex flex-wrap items-center gap-2">
        {target && (
          <Button type="button" size="sm" variant="outline" onClick={() => openExternal(target.url)}>
            <ExternalLink size={13} />
            {target.kind === 'target' ? t('content.publish.openTarget') : fill(t(target.kind === 'composer' ? 'content.publish.openComposer' : 'content.publish.openNetwork'), { network })}
          </Button>
        )}
        {item.access.edit && (
          <form className="flex min-w-0 flex-1 basis-72 gap-2" onSubmit={(e) => { e.preventDefault(); if (valid && !done.isPending) done.mutate(); }}>
            <Input type="url" className="min-w-0 flex-1" value={url} onChange={(e) => setUrl(e.target.value)} aria-label={t('content.publish.link')} placeholder={t('content.publish.link')} />
            <Button type="submit" size="sm" variant="primary" disabled={!valid || done.isPending}>{t('content.publish.done')}</Button>
          </form>
        )}
      </div>}
    </article>
  );
}

const isToday = (iso: string): boolean => new Date(iso).toDateString() === new Date().toDateString();
