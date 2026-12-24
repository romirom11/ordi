/**
 * The Inbox's "In review" section (plan 2026-11-30-001, R13): the
 * publications waiting for review that this person may approve, one compact
 * row each, in the order they go out. A row opens in place to the whole text,
 * with every part of a thread.
 *
 * Nothing is approved unseen. A post can be ticked, or approved on its own,
 * only after its row was opened at the version now shown; until then its
 * checkbox is disabled. Bulk approval ("1-3 yes", KD6) sends each selected
 * item with the version that was opened. The API approves those still at
 * that version and lists the ones that changed meanwhile instead of approving
 * them; the section shows that answer as it is. A post that changes loses its
 * tick, closes, and has to be opened again. One refused as changed stays
 * closed and marked until its new text has arrived: what the page holds until
 * then is the old one, and opening it would pass that off as read.
 *
 * "Approve selected" sits in the section's header, which stays under the
 * page's strip while the section is on screen. The last answer stays above
 * the rows until dismissed, also when the queue is empty or folded.
 */
import { useEffect, useId, useMemo, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { CheckCheck, ChevronDown, Megaphone, X } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import { useT } from '../../lib/i18n';
import { Link } from '../../lib/router';
import type { ContentItem } from '../../lib/queries';
import { InboxSection, SectionRows } from '../inbox/InboxSection';
import { Button, Checkbox, Spinner, Tooltip, cn } from '../ui';
import { toast } from '../overlays';
import { fill } from './i18n';
import { AccountLabel, fmtWhen, itemTitle } from './itemBits';
import { FullItem } from './PlanViews';
import { BrandDot } from './shared';
import {
  approveInBatches, awaitsNewer, reconcileRefused, reconcileReview, togglePicked, wasOpened, withRefused,
  type BulkResult, type Opened, type Picked, type Refused,
} from './reviewSelection';
import './planI18n';

/**
 * The last bulk answer, by title: approved items leave the queue, so the
 * names are kept here. The Inbox holds it, so it outlives an emptied queue
 * until the reviewer dismisses it.
 */
export interface ReviewResult { approved: string[]; changed: string[]; refused: Array<{ title: string; reason: string }> }

const without = <T,>(set: ReadonlySet<T>, drop: Iterable<T>): ReadonlySet<T> => {
  const next = new Set(set);
  for (const x of drop) next.delete(x);
  return next.size === set.size ? set : next;
};

export function ReviewQueue({ items, result, onResult, folded, onToggle }: {
  items: ContentItem[];
  result: ReviewResult | null;
  onResult: (r: ReviewResult | null) => void;
  /** The section's own fold, kept by the page with the others. */
  folded: boolean;
  onToggle: () => void;
}) {
  const t = useT();
  const qc = useQueryClient();
  // Rows that were opened, each at the version whose text was shown: only those may be ticked.
  const [opened, setOpened] = useState<Opened>(new Map());
  // Each tick keeps the version shown when it was ticked: that is what is approved.
  const [picked, setPicked] = useState<Picked>(new Map());
  // Rows open now. A closed row stays opened: it was read.
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  // Posts that changed after they were opened: closed and unticked, to be read again.
  const [moved, setMoved] = useState<ReadonlySet<string>>(new Set());
  // Posts the API refused as changed, at the version refused: closed until a newer one has arrived.
  const [refused, setRefused] = useState<Refused>(new Map());
  // In the order they go out; those with no date last.
  const sorted = useMemo(() => [...items].sort((a, b) => (a.publishAt ?? '9999').localeCompare(b.publishAt ?? '9999')), [items]);
  useEffect(() => {
    const r = reconcileReview({ opened, picked }, items);
    if (r.opened === opened && r.picked === picked) return;
    setOpened(r.opened);
    setPicked(r.picked);
    // What is no longer opened is closed: its text is another one now.
    setExpanded((e) => without(e, [...e].filter((id) => !r.opened.has(id))));
    if (r.changed.length) setMoved((m) => new Set([...m, ...r.changed]));
  }, [items, opened, picked]);
  useEffect(() => { setRefused((r) => reconcileRefused(r, items)); }, [items]);

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['content-items'] });
    qc.invalidateQueries({ queryKey: ['content-item'] });
  };
  const toggleOpen = (it: ContentItem) => {
    // The text held is the one the API refused as out of date: ask for the new one, and show nothing as read.
    if (awaitsNewer(refused, it)) { refresh(); return; }
    if (expanded.has(it.id) && wasOpened(opened, it)) { setExpanded((e) => without(e, [it.id])); return; }
    setExpanded((e) => new Set([...e, it.id]));
    setOpened((o) => new Map(o).set(it.id, it.version));
    // Opened again at the version now shown: read, so no longer marked.
    setMoved((m) => without(m, [it.id]));
  };
  const tick = (it: ContentItem, on: boolean) => setPicked((p) => togglePicked(p, [it], on, opened));

  const approve = useMutation({
    mutationFn: (sel: Array<{ item: ContentItem; version: number }>) =>
      approveInBatches(
        sel.map((s) => ({ id: s.item.id, version: s.version })),
        (batch) => api.post<BulkResult>('/content/items/approve-bulk', { items: batch }),
      ).then((r) => ({ r, sel })),
    onSuccess: ({ r, sel }) => {
      const title = (id: string) => itemTitle(sel.find((s) => s.item.id === id)?.item ?? { topic: '', parts: [] }, t('content.untitled'));
      onResult({
        approved: r.approved.map(title),
        changed: r.changed.map(title),
        refused: r.refused.map((x) => ({ title: title(x.id), reason: x.reason })),
      });
      // Everything sent leaves the selection. What changed meanwhile is closed and marked, to be opened and read
      // again once its new text is here: until the queue is loaded again the page holds the old one.
      setPicked((p) => { const next = new Map(p); for (const s of sel) next.delete(s.item.id); return next; });
      if (r.changed.length) {
        setRefused((x) => withRefused(x, sel.map((s) => ({ id: s.item.id, version: s.version })), r.changed));
        setOpened((o) => { const next = new Map(o); for (const id of r.changed) next.delete(id); return next; });
        setExpanded((e) => without(e, r.changed));
        setMoved((m) => new Set([...m, ...r.changed]));
      }
      refresh();
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : t('content.review.failed')),
  });
  // One post or many: the same request, each at the version that was opened.
  const send = (posts: ContentItem[]) => {
    const sel = posts.filter((i) => wasOpened(opened, i)).map((item) => ({ item, version: opened.get(item.id)! }));
    if (sel.length) approve.mutate(sel);
  };

  const selected = sorted.filter((i) => picked.get(i.id) === i.version);
  return (
    <InboxSection
      id="review"
      testId="review-queue"
      icon={<Megaphone size={13} />}
      title={t('content.review.section')}
      count={items.length}
      folded={folded}
      onToggle={onToggle}
      actions={items.length > 0 && (
        <Button size="sm" variant="primary" disabled={!selected.length || approve.isPending} onClick={() => send(selected)}>
          <CheckCheck size={14} /> {fill(t('content.review.approveSelected'), { n: selected.length })}
        </Button>
      )}
      pinned={result && (
        <div role="status" className="mb-1 mt-1 space-y-1 rounded-lg border border-border bg-card px-3 py-2 text-xs" data-testid="review-result">
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1 space-y-1">
              {result.approved.length > 0 && <p className="text-success">{fill(t('content.review.approved'), { list: result.approved.join(', ') })}</p>}
              {result.changed.length > 0 && <p className="text-warning">{fill(t('content.review.changed'), { list: result.changed.join(', ') })}</p>}
              {result.refused.length > 0 && (
                <p className="text-destructive">{fill(t('content.review.refused'), { list: result.refused.map((x) => `${x.title} (${x.reason})`).join('; ') })}</p>
              )}
            </div>
            <button type="button" onClick={() => onResult(null)} aria-label={t('content.review.dismiss')} className="grid h-6 w-6 shrink-0 place-items-center rounded text-faint hover:text-foreground"><X size={13} /></button>
          </div>
        </div>
      )}
    >
      {sorted.length > 0 && (
        <SectionRows>
          {sorted.map((it) => (
            <ReviewRow
              key={it.id}
              item={it}
              open={expanded.has(it.id) && wasOpened(opened, it) && !awaitsNewer(refused, it)}
              canTick={wasOpened(opened, it) && !awaitsNewer(refused, it)}
              refreshing={awaitsNewer(refused, it)}
              ticked={picked.get(it.id) === it.version}
              moved={moved.has(it.id)}
              busy={approve.isPending}
              onToggleOpen={() => toggleOpen(it)}
              onTick={(on) => tick(it, on)}
              onApprove={() => send([it])}
            />
          ))}
        </SectionRows>
      )}
    </InboxSection>
  );
}

/** One post: a row that says when, where and what, and opens in place to the whole text. */
function ReviewRow({ item, open, canTick, ticked, moved, refreshing, busy, onToggleOpen, onTick, onApprove }: {
  item: ContentItem; open: boolean; canTick: boolean; ticked: boolean; moved: boolean; busy: boolean;
  /** Refused as changed, and the new text is not here yet: the row stays closed, and a press asks for it again. */
  refreshing: boolean;
  onToggleOpen: () => void; onTick: (on: boolean) => void; onApprove: () => void;
}) {
  const t = useT();
  const bodyId = useId();
  const title = itemTitle(item, t('content.untitled'));
  return (
    <div data-testid="review-row" data-item={item.id}>
      <div className="flex min-h-12 items-stretch">
        {/* The label makes the whole corner the checkbox's target, not its 16 pixels. */}
        <label className={cn('flex shrink-0 items-center pl-3 pr-2', canTick && 'cursor-pointer')}>
          <Tooltip label={canTick ? null : t(refreshing ? 'content.review.refreshing' : 'content.review.openFirst')}>
            <Checkbox
              checked={ticked}
              disabled={!canTick}
              onChange={onTick}
              ariaLabel={canTick ? fill(t('content.review.select'), { topic: title }) : `${fill(t('content.review.select'), { topic: title })}. ${t('content.review.openFirst')}`}
            />
          </Tooltip>
        </label>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={open ? bodyId : undefined}
          onClick={onToggleOpen}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-r-lg py-2 pl-1 pr-3 text-left text-[13px] transition-colors duration-150 hover:bg-muted/50"
        >
          {/* A phone stacks it: the title, then what is known about it. */}
          <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-0.5 md:grid md:grid-cols-[9.5rem_minmax(0,14rem)_4.5rem_minmax(0,1fr)_auto]">
            <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{item.publishAt ? fmtWhen(item.publishAt) : t('content.review.noDate')}</span>
            <span className="inline-flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
              <BrandDot color={item.brand.color} size={8} />
              <span className="truncate">{item.brand.name}</span>
              <AccountLabel account={item.account} />
            </span>
            <span className="text-xs text-faint">{t(`content.type.${item.type}`)}</span>
            <span className="order-first min-w-0 basis-full truncate font-medium md:order-none">{title}</span>
            <span className="inline-flex items-center gap-2">
              {item.parts.length > 1 && <span className="text-xs text-faint">{fill(t('content.review.parts'), { n: item.parts.length })}</span>}
              {moved && (
                <span className="rounded bg-warning/15 px-1.5 py-px text-[11px] font-medium text-warning" title={t('content.review.movedHint')} data-testid="review-moved">
                  {t('content.review.moved')}
                </span>
              )}
            </span>
          </span>
          {refreshing ? (
            <span role="status" className="inline-flex shrink-0" data-testid="review-refreshing">
              <Spinner className="h-3.5 w-3.5" />
              <span className="sr-only">{t('content.review.refreshing')}</span>
            </span>
          ) : <ChevronDown size={15} aria-hidden className={cn('shrink-0 text-faint transition-transform duration-150', open && 'rotate-180')} />}
        </button>
      </div>
      {open && (
        <div id={bodyId} className="pb-3 pl-7">
          <FullItem
            item={item}
            inline
            footer={(
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                <Button size="sm" variant="primary" disabled={busy} onClick={onApprove}>{t('content.review.approveOne')}</Button>
                <label className="inline-flex min-h-8 cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                  <Checkbox checked={ticked} onChange={onTick} ariaLabel={fill(t('content.review.addOne'), { topic: title })} />
                  <span>{t('content.review.add')}</span>
                </label>
                {/* Where it is returned with a comment, or edited. */}
                <Link to={`/content?item=${item.id}`} className="inline-flex min-h-8 items-center text-xs text-primary hover:underline">{t('content.review.open')}</Link>
              </div>
            )}
          />
        </div>
      )}
    </div>
  );
}
