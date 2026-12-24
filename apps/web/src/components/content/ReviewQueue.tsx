/**
 * The Inbox's "In review" section (plan 2026-11-30-001, R13): the
 * publications waiting for review that this person may approve, grouped by
 * the day they go out, each with its whole text and a checkbox.
 *
 * Bulk approval ("1-3 yes", KD6) sends each selected item with the version
 * shown here. The API approves those still at that version and lists the
 * ones that changed meanwhile instead of approving them; the section shows
 * that answer as it is, so nothing changed is approved unseen.
 */
import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { CheckCheck, X } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import { useT } from '../../lib/i18n';
import { Link, useNavigate } from '../../lib/router';
import { toDayValue } from '../../lib/dates';
import type { ContentItem } from '../../lib/queries';
import { Button, Checkbox } from '../ui';
import { toast } from '../overlays';
import { fill } from './i18n';
import { fmtDayHeading, itemTitle } from './itemBits';
import { FullItem } from './PlanViews';
import { localDay } from './schedule';
import { approveInBatches, reconcilePicked, togglePicked, type BulkResult, type Picked } from './reviewSelection';
import './planI18n';

/**
 * The last bulk answer, by title: approved items leave the queue, so the
 * names are kept here. The Inbox holds it, so it outlives an emptied queue
 * until the reviewer dismisses it.
 */
export interface ReviewResult { approved: string[]; changed: string[]; refused: Array<{ title: string; reason: string }> }

/** Items by the local day they go out, in time order; those with no date last. */
function groupByDay(items: ContentItem[]): Array<{ key: string; day: Date | null; items: ContentItem[] }> {
  const groups = new Map<string, { key: string; day: Date | null; items: ContentItem[] }>();
  const sorted = [...items].sort((a, b) => (a.publishAt ?? '9999').localeCompare(b.publishAt ?? '9999'));
  for (const it of sorted) {
    const day = it.publishAt ? localDay(it.publishAt) : null;
    const key = day ? toDayValue(day) : 'none';
    const g = groups.get(key) ?? { key, day, items: [] };
    g.items.push(it);
    groups.set(key, g);
  }
  return [...groups.values()];
}

export function ReviewQueue({ items, result, onResult }: {
  items: ContentItem[];
  result: ReviewResult | null;
  onResult: (r: ReviewResult | null) => void;
}) {
  const t = useT();
  const qc = useQueryClient();
  const navigate = useNavigate();
  // Each tick keeps the version shown when it was ticked: that is what is approved.
  const [picked, setPicked] = useState<Picked>(new Map());
  // Items that changed after they were ticked: unticked, to be read again.
  const [moved, setMoved] = useState<ReadonlySet<string>>(new Set());
  const groups = useMemo(() => groupByDay(items), [items]);
  useEffect(() => {
    const r = reconcilePicked(picked, items);
    if (r.picked === picked) return;
    setPicked(r.picked);
    if (r.changed.length) setMoved((m) => new Set([...m, ...r.changed]));
  }, [items, picked]);
  const toggle = (sel: ContentItem[], on: boolean) => {
    setPicked((p) => togglePicked(p, sel, on));
    // Ticked again at the version now shown: read, so no longer marked.
    if (on) setMoved((m) => { const next = new Set(m); for (const i of sel) next.delete(i.id); return next; });
  };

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
      // Everything sent leaves the selection. What changed meanwhile is marked, to be read and ticked again.
      setPicked((p) => { const next = new Map(p); for (const s of sel) next.delete(s.item.id); return next; });
      if (r.changed.length) setMoved((m) => new Set([...m, ...r.changed]));
      qc.invalidateQueries({ queryKey: ['content-items'] });
      qc.invalidateQueries({ queryKey: ['content-item'] });
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : t('content.review.failed')),
  });

  const selected = items.filter((i) => picked.get(i.id) === i.version);
  return (
    <div className="space-y-3" data-testid="review-queue">
      {result && (
        <div role="status" className="space-y-1 rounded-lg border border-border bg-card px-3 py-2 text-xs" data-testid="review-result">
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1 space-y-1">
              {result.approved.length > 0 && <p className="text-success">{fill(t('content.review.approved'), { list: result.approved.join(', ') })}</p>}
              {result.changed.length > 0 && <p className="text-warning">{fill(t('content.review.changed'), { list: result.changed.join(', ') })}</p>}
              {result.refused.length > 0 && (
                <p className="text-destructive">{fill(t('content.review.refused'), { list: result.refused.map((x) => `${x.title} (${x.reason})`).join('; ') })}</p>
              )}
            </div>
            <button type="button" onClick={() => onResult(null)} aria-label={t('content.review.dismiss')} className="text-faint hover:text-foreground"><X size={13} /></button>
          </div>
        </div>
      )}
      {groups.map((g) => {
        const all = g.items.every((i) => picked.get(i.id) === i.version);
        const label = g.day ? fmtDayHeading(g.day) : t('content.review.noDate');
        return (
          <section key={g.key}>
            <div className="mb-1.5 flex items-center gap-2 text-xs font-medium text-muted-foreground">
              <Checkbox checked={all} onChange={(on) => toggle(g.items, on)} ariaLabel={fill(t('content.review.selectDay'), { day: label })} />
              <span className="inline-block first-letter:uppercase">{label}</span>
            </div>
            <div className="space-y-2">
              {g.items.map((it) => (
                <FullItem
                  key={it.id}
                  item={it}
                  onOpen={(id) => navigate(`/content?item=${id}`)}
                  lead={(
                    <>
                      <Checkbox
                        checked={picked.get(it.id) === it.version}
                        onChange={(on) => toggle([it], on)}
                        ariaLabel={fill(t('content.review.select'), { topic: itemTitle(it, t('content.untitled')) })}
                      />
                      {moved.has(it.id) && (
                        <span className="rounded bg-warning/15 px-1.5 py-px text-[11px] font-medium text-warning" data-testid="review-moved">
                          {t('content.review.moved')}
                        </span>
                      )}
                    </>
                  )}
                />
              ))}
            </div>
          </section>
        );
      })}
      {items.length > 0 && <div className="flex items-center justify-end gap-2 pt-1">
        {selected.length === 1 && (
          <Link to={`/content?item=${selected[0]!.id}`} className="text-xs text-primary hover:underline">{t('content.review.open')}</Link>
        )}
        <Button size="sm" variant="primary" disabled={!selected.length || approve.isPending} onClick={() => approve.mutate(selected.map((item) => ({ item, version: picked.get(item.id)! })))}>
          <CheckCheck size={14} /> {fill(t('content.review.approveSelected'), { n: selected.length })}
        </Button>
      </div>}
    </div>
  );
}
