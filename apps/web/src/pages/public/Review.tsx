/**
 * A client's page at /r/<token>: publications in review, without an account
 * (plan 2026-12-24-004, U6, R18). Each reads as it will go out, and is
 * approved or returned with a comment.
 *
 * A decision carries the version and the hash of what this page showed; the
 * API refuses it when that is no longer what would go out. A post that
 * changes under an open page is marked, and waits for the reader to say they
 * read it again: a refetch must not put new text under a ready button.
 */
import { useRef, useState, type ReactNode } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Check, Download, ExternalLink, MessageSquare } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import { useT } from '../../lib/i18n';
import { resolveFileSrc } from '../../lib/uploads';
import { Button, Card, Input, Skeleton, Textarea, fmtDate } from '../../components/ui';
import { NetworkPreview } from '../../components/content/NetworkPreview';
import { BrandDot } from '../../components/content/shared';
import { fmtWhen } from '../../components/content/itemBits';
import { isImageMime, isVideoMime } from '../../components/content/mediaHelpers';
import { fill } from '../../components/content/i18n';
import '../../components/content/planI18n';
import '../../components/content/reviewI18n';

interface ReviewFile { filename: string; mime: string; size: number; src: string }
interface ReviewItem {
  id: string;
  version: number;
  /** Stands for all that is shown of it; changes with the text, a file, the time or where it goes. */
  shown: string;
  channel: { title: string; username: string | null; atOnce: boolean } | null;
  account: { handle: string; network: { kind: string; name: string; charLimit: number | null } };
  type: string;
  publishAt: string | null;
  targetUrl: string | null;
  parts: { body: string }[];
  media: { id: string; file: ReviewFile }[];
}
/** GET /r/:token */
interface ReviewPayload {
  brand: { name: string; color: string };
  workspace: { name: string; logo: string | null };
  expiresAt: string;
  settled: number;
  items: ReviewItem[];
}
type Decision = 'approve' | 'return';
/** What this visitor decided on this page, kept on screen once the post has left the list. */
interface Decided { item: ReviewItem; decision: Decision }

export function PublicReviewPage({ token }: { token: string }) {
  const t = useT();
  const q = useQuery({
    queryKey: ['public-review', token],
    queryFn: () => api.get<ReviewPayload>(`/r/${encodeURIComponent(token)}`),
    retry: (n, e) => !(e instanceof ApiError && e.status === 404) && n < 2,
    // File links lapse within the hour, and the team may correct a post meanwhile.
    refetchInterval: 5 * 60_000,
  });
  const [name, setName] = useState('');
  const [decided, setDecided] = useState<Decided[]>([]);

  if (q.isLoading) return <Frame><Skeleton className="h-96 w-full" /></Frame>;
  const dead = q.error instanceof ApiError && q.error.status === 404;
  if (dead || !q.data) {
    return (
      <Frame>
        <Card className="space-y-3 p-10 text-center text-sm text-muted-foreground">
          <p>{t(dead ? 'review.invalid' : 'review.loadFailed')}</p>
          {!dead && <Button size="sm" variant="outline" onClick={() => void q.refetch()}>{t('review.retry')}</Button>}
        </Card>
      </Frame>
    );
  }
  const { brand, workspace, items, settled, expiresAt } = q.data;
  // Sent back, corrected and in review again: it is for them to read, no longer "decided".
  const answered = decided.filter((d) => !items.some((i) => i.id === d.item.id));
  return (
    <Frame>
      <header className="mb-6">
        <div className="mb-4 flex items-center gap-2 text-sm text-muted-foreground">
          {workspace.logo ? <img src={workspace.logo} alt={workspace.name} className="h-8 w-auto max-w-[160px] object-contain" /> : <span className="font-medium">{workspace.name}</span>}
        </div>
        <p className="flex items-center gap-2 text-sm font-medium"><BrandDot color={brand.color} /> {brand.name}</p>
        <h1 className="mt-1 text-2xl font-semibold">{t('review.title')}</h1>
        {items.length > 0 && <p className="mt-1 text-sm text-muted-foreground">{t('review.intro')} {fill(t('review.left'), { n: items.length })}.</p>}
      </header>

      {items.length > 0 && (
        <label className="mb-6 block max-w-sm">
          <span className="mb-1 block text-xs font-medium text-muted-foreground">{t('review.name')}</span>
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={t('review.namePlaceholder')} maxLength={80} autoComplete="name" className="w-full" />
        </label>
      )}

      <div className="space-y-5">
        {items.map((i) => (
          <Post
            key={i.id} token={token} item={i} color={brand.color} name={name}
            onDecided={(decision) => { setDecided((d) => [...d.filter((x) => x.item.id !== i.id), { item: i, decision }]); void q.refetch(); }}
            onStale={() => q.refetch()}
          />
        ))}
        {items.length === 0 && (
          <Card className="p-8 text-center">
            <p className="font-medium">{t('review.doneTitle')}</p>
            <p className="mx-auto mt-1 max-w-md text-sm text-muted-foreground">{t(settled || answered.length ? 'review.done' : 'review.empty')}</p>
          </Card>
        )}
        {answered.length > 0 && (
          <ul className="divide-y divide-border rounded-lg border border-border bg-card" data-testid="review-answered">
            {answered.map(({ item, decision }) => (
              <li key={item.id} className="flex items-start gap-2.5 px-4 py-3 text-sm">
                {decision === 'approve' ? <Check size={16} className="mt-0.5 shrink-0 text-success" aria-hidden /> : <MessageSquare size={16} className="mt-0.5 shrink-0 text-warning" aria-hidden />}
                <span className="min-w-0">
                  <span className="font-medium">{t(decision === 'approve' ? 'review.approved' : 'review.returned')}</span>
                  <span className="block truncate text-muted-foreground">{item.account.network.name}: {item.parts[0]?.body}</span>
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
      <footer className="mt-8 text-center text-xs text-faint">{fill(t('review.until'), { date: fmtDate(expiresAt) })}</footer>
    </Frame>
  );
}

/** The time in the reader's own zone, named: the client may sit in another one than the team. */
function whenLabel(iso: string): string {
  const zone = new Intl.DateTimeFormat(undefined, { timeZoneName: 'short' }).formatToParts(new Date(iso)).find((p) => p.type === 'timeZoneName')?.value;
  return zone ? `${fmtWhen(iso)} (${zone})` : fmtWhen(iso);
}

function Post({ token, item: i, color, name, onDecided, onStale }: {
  token: string; item: ReviewItem; color: string; name: string;
  onDecided: (d: Decision) => void; onStale: () => Promise<unknown>;
}) {
  const t = useT();
  const [asking, setAsking] = useState(false);
  const [comment, setComment] = useState('');
  const [error, setError] = useState<string | null>(null);
  /** The snapshot the reader has read: what was here first, until they say they read a newer one. */
  const [read, setRead] = useState(i.shown);
  const changed = read !== i.shown;
  const top = useRef<HTMLElement>(null);
  const decide = useMutation({
    mutationFn: (decision: Decision) => api.post(`/r/${encodeURIComponent(token)}/items/${i.id}/decision`, {
      decision, version: i.version, shown: i.shown,
      ...(decision === 'return' ? { comment: comment.trim() } : {}), ...(name.trim() ? { name: name.trim() } : {}),
    }),
    onMutate: () => setError(null),
    onSuccess: (_r, decision) => onDecided(decision),
    onError: (e) => {
      const status = e instanceof ApiError ? e.status : 0;
      // The version moved: the page shows what is there now, or drops the post when the team took it back.
      if (status === 409 || status === 404) { setRead(''); void onStale().then(() => top.current?.scrollIntoView({ block: 'start' })); return; }
      setError(t(status === 422 ? 'review.notReady' : 'review.failed'));
    },
  });
  const busy = decide.isPending;
  return (
    <article ref={top} className="scroll-mt-4 rounded-xl border border-border bg-card" aria-label={`${i.account.network.name} ${i.account.handle}`} data-testid="review-post">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-4 py-2.5 text-[13px]">
        <span className="font-medium">{i.publishAt ? fill(t(!i.channel && new Date(i.publishAt).getTime() < Date.now() ? 'review.wasPlanned' : 'review.goesOut'), { when: whenLabel(i.publishAt) }) : t('review.noTime')}</span>
        {i.type !== 'post' && <span className="text-muted-foreground">{t(`content.type.${i.type}`, i.type)}</span>}
        {i.channel && <span className="min-w-0 text-muted-foreground">{fill(t(i.channel.atOnce ? 'review.channelNow' : 'review.channel'), { channel: i.channel.username ? `${i.channel.title} (@${i.channel.username})` : i.channel.title })}</span>}
        {i.targetUrl && /^https?:/i.test(i.targetUrl) && (
          <a href={i.targetUrl} target="_blank" rel="noopener noreferrer nofollow" className="inline-flex items-center gap-1 text-primary hover:underline">{t('review.target')} <ExternalLink size={12} /></a>
        )}
      </div>
      <div className="space-y-3 bg-muted/30 px-4 py-4">
        {changed && (
          <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-[13px]">
            <span className="min-w-0 flex-1 basis-56">{t('review.changed')}</span>
            <Button size="xs" variant="outline" onClick={() => setRead(i.shown)}>{t('review.readAgain')}</Button>
          </div>
        )}
        <NetworkPreview parts={i.parts} network={i.account.network} handle={i.account.handle} color={color} folded={false} />
        {i.media.length > 0 && <Media media={i.media} />}
      </div>
      <div className="space-y-3 border-t border-border px-4 py-3">
        {asking ? (
          <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); if (comment.trim() && !busy) decide.mutate('return'); }}>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-muted-foreground">{t('review.comment')}</span>
              <Textarea autoFocus rows={3} value={comment} onChange={(e) => setComment(e.target.value)} placeholder={t('review.commentPlaceholder')} maxLength={5000} />
            </label>
            <div className="flex gap-2">
              <Button type="submit" variant="primary" disabled={!comment.trim() || busy || changed}>{t('review.send')}</Button>
              <Button type="button" variant="ghost" disabled={busy} onClick={() => setAsking(false)}>{t('common.cancel')}</Button>
            </div>
          </form>
        ) : (
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" disabled={busy || changed} onClick={() => decide.mutate('approve')}><Check size={15} /> {t('review.approve')}</Button>
            <Button variant="outline" disabled={busy || changed} onClick={() => setAsking(true)}><MessageSquare size={15} /> {t('review.change')}</Button>
          </div>
        )}
        {error && <p role="alert" className="text-[13px] text-destructive">{error}</p>}
      </div>
    </article>
  );
}

/** Every file whole and in order, not cropped to a thumbnail: the client approves these too. */
function Media({ media }: { media: ReviewItem['media'] }) {
  return (
    <ol className="mx-auto max-w-[440px] space-y-2" data-testid="review-media">
      {media.map(({ id, file }) => {
        const src = resolveFileSrc(file.src);
        return (
          <li key={id} className="overflow-hidden rounded-lg border border-border bg-card">
            {isImageMime(file.mime) ? (
              <a href={src} target="_blank" rel="noopener noreferrer"><img src={src} alt={file.filename} loading="lazy" className="max-h-[560px] w-full object-contain" /></a>
            ) : isVideoMime(file.mime) ? (
              <video src={src} controls preload="metadata" className="max-h-[560px] w-full" aria-label={file.filename} />
            ) : (
              <a href={src} target="_blank" rel="noopener noreferrer" className="flex items-center gap-2 px-3 py-2.5 text-[13px] hover:bg-muted/50"><Download size={14} className="shrink-0" /> <span className="min-w-0 truncate">{file.filename}</span></a>
            )}
          </li>
        );
      })}
    </ol>
  );
}

function Frame({ children }: { children: ReactNode }) {
  return <div className="min-h-screen bg-background px-4 py-8 sm:py-10"><div className="mx-auto max-w-2xl">{children}</div></div>;
}
