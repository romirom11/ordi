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
import { useMemo, useState } from 'react';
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
import './planI18n';

interface BulkResult { approved: string[]; changed: string[]; refused: Array<{ id: string; reason: string }> }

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

export function ReviewQueue({ items }: { items: ContentItem[] }) {
  const t = useT();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [picked, setPicked] = useState<Set<string>>(new Set());
  // The last answer, kept with the titles it was about: approved ones leave the queue.
  const [result, setResult] = useState<{ approved: string[]; changed: string[]; refused: Array<{ title: string; reason: string }> } | null>(null);
  const groups = useMemo(() => groupByDay(items), [items]);
  const live = [...picked].filter((id) => items.some((i) => i.id === id));
  const toggle = (ids: string[], on: boolean) => setPicked((s) => {
    const next = new Set(s);
    for (const id of ids) { if (on) next.add(id); else next.delete(id); }
    return next;
  });

  const approve = useMutation({
    mutationFn: (sel: ContentItem[]) =>
      api.post<BulkResult>('/content/items/approve-bulk', { items: sel.map((i) => ({ id: i.id, version: i.version })) })
        .then((r) => ({ r, sel })),
    onSuccess: ({ r, sel }) => {
      const title = (id: string) => itemTitle(sel.find((i) => i.id === id) ?? { topic: '', parts: [] }, t('content.untitled'));
      setResult({
        approved: r.approved.map(title),
        changed: r.changed.map(title),
        refused: r.refused.map((x) => ({ title: title(x.id), reason: x.reason })),
      });
      // What was approved leaves the selection; what changed stays picked, to be read again.
      setPicked(new Set(r.changed));
      qc.invalidateQueries({ queryKey: ['content-items'] });
      qc.invalidateQueries({ queryKey: ['content-item'] });
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : t('content.review.failed')),
  });

  const selected = items.filter((i) => live.includes(i.id));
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
            <button type="button" onClick={() => setResult(null)} aria-label={t('content.review.dismiss')} className="text-faint hover:text-foreground"><X size={13} /></button>
          </div>
        </div>
      )}
      {groups.map((g) => {
        const ids = g.items.map((i) => i.id);
        const all = ids.every((id) => live.includes(id));
        const label = g.day ? fmtDayHeading(g.day) : t('content.review.noDate');
        return (
          <section key={g.key}>
            <div className="mb-1.5 flex items-center gap-2 text-xs font-medium text-muted-foreground">
              <Checkbox checked={all} onChange={(on) => toggle(ids, on)} ariaLabel={fill(t('content.review.selectDay'), { day: label })} />
              <span className="capitalize">{label}</span>
            </div>
            <div className="space-y-2">
              {g.items.map((it) => (
                <FullItem
                  key={it.id}
                  item={it}
                  onOpen={(id) => navigate(`/content?item=${id}`)}
                  lead={(
                    <Checkbox
                      checked={live.includes(it.id)}
                      onChange={(on) => toggle([it.id], on)}
                      ariaLabel={fill(t('content.review.select'), { topic: itemTitle(it, t('content.untitled')) })}
                    />
                  )}
                />
              ))}
            </div>
          </section>
        );
      })}
      <div className="sticky bottom-0 flex items-center justify-end gap-2 border-t border-border bg-background/90 py-2 backdrop-blur">
        {selected.length === 1 && (
          <Link to={`/content?item=${selected[0]!.id}`} className="text-xs text-primary hover:underline">{t('content.review.open')}</Link>
        )}
        <Button size="sm" variant="primary" disabled={!selected.length || approve.isPending} onClick={() => approve.mutate(selected)}>
          <CheckCheck size={14} /> {fill(t('content.review.approveSelected'), { n: selected.length })}
        </Button>
      </div>
    </div>
  );
}
