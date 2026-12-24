/**
 * The team's side of a client's approval by link (plan 2026-12-24-004, U6,
 * R17): make a link for publications of one brand that are in review, copy
 * it, see when it was opened and what is still undecided, turn it off.
 */
import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Check, Copy, Link2 } from 'lucide-react';
import { CONTENT_REVIEW_LINK_DAYS } from '@ordi/shared';
import { api, ApiError } from '../../lib/api';
import { useT } from '../../lib/i18n';
import { useContentItems, useContentReviewLinks, type ContentBrand, type ContentReviewLink } from '../../lib/queries';
import { Button, Checkbox, Input, Select, Skeleton, fmtDate, fmtRelative } from '../ui';
import { ConfirmDialog, Dialog, DialogBody, DialogFooter, toast } from '../overlays';
import { BrandDot, NetworkIcon } from './shared';
import { fmtWhen, itemTitle } from './itemBits';
import { fill } from './i18n';
import './planI18n';
import './reviewI18n';

const DAYS = [7, CONTENT_REVIEW_LINK_DAYS.default, 30, CONTENT_REVIEW_LINK_DAYS.max];

/** `itemId`: opened from that publication's card, so the link starts with it alone. */
export function ReviewLinksDialog({ open, onClose, brands, brandId, itemId }: {
  open: boolean; onClose: () => void; brands: ContentBrand[]; brandId?: string; itemId?: string;
}) {
  const t = useT();
  return (
    <Dialog open={open} onClose={onClose} title={t('content.links.open')} width={560}>
      {/* Mounted per opening: the selection starts afresh each time. */}
      {open && <LinksForm brands={brands} brandId={brandId} itemId={itemId} onClose={onClose} />}
    </Dialog>
  );
}

function LinksForm({ brands, brandId, itemId, onClose }: { brands: ContentBrand[]; brandId?: string; itemId?: string; onClose: () => void }) {
  const t = useT();
  const qc = useQueryClient();
  const review = useContentItems({ status: 'in_review', undated: 1, limit: 500 });
  const inReview = review.data;
  /**
   * The brand and the ticked posts, taken once from the first list and then
   * only from the person: the list refetches while the dialog is open, and a
   * post that came to review meanwhile must not slip into the link unread.
   */
  const [sel, setSel] = useState<{ brand: string | undefined; on: ReadonlySet<string> } | null>(null);
  const ofBrand = (id: string | undefined) => (inReview ?? []).filter((i) => i.brand.id === id);
  const start = (id: string | undefined, only?: string) => setSel({ brand: id, on: new Set(only ? [only] : ofBrand(id).map((p) => p.id)) });
  useEffect(() => {
    // The one opened from, or the first with something to approve.
    if (!sel && inReview) start(brandId ?? (brands.find((b) => inReview.some((i) => i.brand.id === b.id)) ?? brands[0])?.id, itemId);
  });
  const brand = brands.find((b) => b.id === sel?.brand);
  const posts = ofBrand(sel?.brand);
  const isOn = (id: string) => !!sel?.on.has(id);
  const chosen = posts.filter((p) => isOn(p.id));
  const setAll = (on: boolean) => setSel({ brand: sel?.brand, on: new Set(on ? posts.map((p) => p.id) : []) });
  const toggle = (id: string, on: boolean) => {
    const now = new Set(sel?.on);
    if (on) now.add(id); else now.delete(id);
    setSel({ brand: sel?.brand, on: now });
  };
  const [label, setLabel] = useState('');
  const [days, setDays] = useState<number>(CONTENT_REVIEW_LINK_DAYS.default);
  const [made, setMade] = useState<string | null>(null);
  const create = useMutation({
    mutationFn: () => api.post<ContentReviewLink>('/content/review-links', { itemIds: chosen.map((p) => p.id), expiresInDays: days, ...(label.trim() ? { label: label.trim() } : {}) }),
    onSuccess: (l) => { setMade(l.id); setLabel(''); void qc.invalidateQueries({ queryKey: ['content-review-links'] }); },
    onError: (e) => { toast.error(e instanceof ApiError ? e.message : t('content.links.failed')); void qc.invalidateQueries({ queryKey: ['content-items'] }); },
  });
  const ready = chosen.length > 0 && chosen.length <= 50 && !create.isPending;

  return (
    <DialogBody onSubmit={(e) => { e.preventDefault(); if (ready) create.mutate(); }}>
      <p className="text-[13px] text-muted-foreground">{t('content.links.intro')} {t('content.links.warn')}</p>
      {brands.length > 1 && (
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-muted-foreground">{t('content.links.brand')}</span>
          {/* Until the posts are here there is nothing to tick for the brand picked. */}
          <Select className="w-full" value={brand?.id ?? ''} disabled={!sel} onChange={(e) => start(e.target.value)}>
            {brands.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </Select>
        </label>
      )}
      <fieldset>
        <legend className="mb-1 text-xs font-medium text-muted-foreground">{t('content.links.posts')}</legend>
        {!sel && !review.isError ? <Skeleton className="h-16 w-full" /> : posts.length === 0 ? (
          <p className="rounded-md bg-muted/60 px-3 py-2 text-[13px] text-muted-foreground">{t('content.links.none')}</p>
        ) : (
          <div className="max-h-52 divide-y divide-border overflow-y-auto rounded-md border border-border">
            {posts.length > 1 && (
              <div className="flex items-center gap-2 px-3 py-1.5 text-xs text-muted-foreground">
                <Checkbox checked={chosen.length === posts.length} onChange={setAll} ariaLabel={t('content.links.all')} /> {t('content.links.all')}
              </div>
            )}
            {posts.map((p) => {
              const title = itemTitle(p, t('content.untitled'));
              return (
                <div key={p.id} className="flex items-center gap-2 px-3 py-1.5 text-[13px]">
                  <Checkbox checked={isOn(p.id)} onChange={(on) => toggle(p.id, on)} ariaLabel={title} />
                  <span className="shrink-0 text-muted-foreground"><NetworkIcon kind={p.account.network.kind} size={13} /></span>
                  <span className="min-w-0 flex-1 truncate">{title}</span>
                  {p.publishAt && <span className="shrink-0 text-xs text-faint">{fmtWhen(p.publishAt)}</span>}
                </div>
              );
            })}
          </div>
        )}
      </fieldset>
      <div className="flex flex-col gap-3 sm:flex-row">
        <label className="block min-w-0 flex-1">
          <span className="mb-1 block text-xs font-medium text-muted-foreground">{t('content.links.label')}</span>
          <Input value={label} onChange={(e) => setLabel(e.target.value)} maxLength={120} className="w-full" />
        </label>
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-muted-foreground">{t('content.links.days')}</span>
          <Select className="w-full" value={days} onChange={(e) => setDays(Number(e.target.value))}>
            {DAYS.map((n) => <option key={n} value={n}>{fill(t('content.links.nDays'), { n })}</option>)}
          </Select>
        </label>
      </div>
      <Links brandId={brand?.id} made={made} />
      <DialogFooter>
        <Button type="button" size="sm" variant="ghost" onClick={onClose}>{t('common.close')}</Button>
        <Button type="submit" size="sm" variant="primary" disabled={!ready}><Link2 size={14} /> {t('content.links.create')}</Button>
      </DialogFooter>
    </DialogBody>
  );
}

function Links({ brandId, made }: { brandId?: string; made: string | null }) {
  const t = useT();
  const qc = useQueryClient();
  const links = useContentReviewLinks(brandId);
  const [revoking, setRevoking] = useState<ContentReviewLink | null>(null);
  const revoke = useMutation({
    mutationFn: (id: string) => api.del(`/content/review-links/${id}`),
    onSuccess: () => { setRevoking(null); toast(t('content.links.revoked')); void qc.invalidateQueries({ queryKey: ['content-review-links'] }); },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : t('content.saveFailed')),
  });
  // Those that work first, each group newest first as the API lists them.
  const rows = useMemo(() => [...(links.data ?? [])].sort((a, b) => Number(b.state === 'open') - Number(a.state === 'open')), [links.data]);
  if (links.isError) return <p className="text-xs text-destructive">{t('content.links.loadFailed')}</p>;
  if (!rows.length) return null;
  return (
    <section aria-label={t('content.links.existing')}>
      <h3 className="mb-1 text-xs font-medium text-muted-foreground">{t('content.links.existing')}</h3>
      <ul className="max-h-64 divide-y divide-border overflow-y-auto rounded-md border border-border">
        {rows.map((l) => <LinkRow key={l.id} link={l} made={l.id === made} onRevoke={() => setRevoking(l)} />)}
      </ul>
      <ConfirmDialog
        open={!!revoking}
        onClose={() => setRevoking(null)}
        onConfirm={() => { if (revoking) revoke.mutate(revoking.id); }}
        title={t('content.links.revokeTitle')}
        body={t('content.links.revokeBody')}
        confirmLabel={t('content.links.revoke')}
        danger
        pending={revoke.isPending}
      />
    </section>
  );
}

function LinkRow({ link: l, made, onRevoke }: { link: ContentReviewLink; made: boolean; onRevoke: () => void }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(l.url!);
      setCopied(true);
      toast(t('content.links.copied'));
    } catch {
      toast.error(t('content.links.copyFailed'));
    }
  };
  const left = l.items.filter((i) => i.status === 'in_review').length;
  return (
    <li className="space-y-1.5 px-3 py-2" data-testid="review-link" data-state={l.state}>
      {made && <p role="status" className="text-xs font-medium text-success">{t('content.links.created')}</p>}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <BrandDot color={l.brand.color} />
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{l.label || t('content.links.unnamed')}</span>
        {l.state === 'open' && <Button type="button" size="xs" variant="ghost" onClick={onRevoke}>{t('content.links.revoke')}</Button>}
      </div>
      <p className="text-xs text-muted-foreground">
        {[
          fill(t(`content.links.state.${l.state}`), { date: fmtDate(l.expiresAt) }),
          fill(t('content.links.progress'), { left, total: l.items.length }),
          l.lastOpenedAt ? fill(t('content.links.opened'), { when: fmtRelative(l.lastOpenedAt) }) : t('content.links.notOpened'),
        ].join(' · ')}
      </p>
      {l.url && (
        <div className="flex gap-1.5">
          <Input readOnly value={l.url} onFocus={(e) => e.target.select()} aria-label={t('content.links.unnamed')} className="min-w-0 flex-1 font-mono text-xs" />
          <Button type="button" size="sm" variant={made ? 'primary' : 'outline'} onClick={() => void copy()}>{copied ? <Check size={13} /> : <Copy size={13} />} {t('content.links.copy')}</Button>
        </div>
      )}
    </li>
  );
}
