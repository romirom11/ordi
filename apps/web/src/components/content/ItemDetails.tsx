/**
 * A publication's details, folded under its text (plan 2026-12-24-004, R1,
 * R3): rubric, type, topic, assignee, time zone, target link, sources, the
 * media still needed and the blocker. The composer and the card show the
 * same block. Folded, it says in one line what it holds; it opens by itself
 * when something in it keeps the publication from review.
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { ChevronRight, ExternalLink } from 'lucide-react';
import { CONTENT_ITEM_TYPES, CONTENT_ITEM_TYPES_WITH_TARGET } from '@ordi/shared';
import { useT } from '../../lib/i18n';
import { activeUsers, byName, useUsersLookup, useWorkspaceTimeZone, type ContentBrand, type ContentItem } from '../../lib/queries';
import { Avatar, Input, Textarea, cn } from '../ui';
import { SearchSelect } from '../SearchSelect';
import { BrandDot, ChipInput } from './shared';
import { FOLDED_GAPS, reviewGaps, type ItemDraft } from './itemDraft';
import { fromZonedInput, timeZones, toZonedInput } from './schedule';
import { fill } from './i18n';
import './planI18n';
import './composeI18n';

export function Field({ label, hint, children, className }: { label: string; hint?: string; children: ReactNode; className?: string }) {
  return (
    <label className={cn('block min-w-0', className)}>
      <span className="mb-1 block text-xs font-medium text-muted-foreground">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-[11px] text-faint">{hint}</span>}
    </label>
  );
}

/** Only a complete http(s) address gets an open button: a half-typed one would open nothing useful. */
function isWebUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value.trim());
    return protocol === 'https:' || protocol === 'http:';
  } catch {
    return false;
  }
}

export function hasLiveRubrics(brand: Pick<ContentBrand, 'rubrics'> | undefined): boolean {
  return (brand?.rubrics ?? []).some((r) => !r.archived);
}

/** "Before review: set the time, pick a rubric." Nothing when it is ready. */
export function ReviewGaps({ draft, brand, className }: { draft: ItemDraft; brand: ContentBrand | undefined; className?: string }) {
  const t = useT();
  const gaps = reviewGaps(draft, brand?.rubrics);
  if (!gaps.length) return null;
  return (
    <p className={cn('text-xs text-muted-foreground', className)} data-testid="review-gaps">
      {fill(t('content.gaps'), { list: gaps.map((g) => t(`content.gap.${g}`)).join(', ') })}
    </p>
  );
}

export function ItemDetails({ draft, onChange, brand, editable, guest = false, item, autoOpen = true, startAs, className }: {
  draft: ItemDraft;
  onChange: (patch: Partial<ItemDraft>) => void;
  brand: ContentBrand | undefined;
  editable: boolean;
  /** A guest of the brand's project is not told its rubric. */
  guest?: boolean;
  /** The saved publication: names its rubric and assignee when they are no longer offered. */
  item?: Pick<ContentItem, 'rubric' | 'assignee' | 'status'>;
  /** Open the fold when something in it keeps the publication from review. */
  autoOpen?: boolean;
  className?: string;
  /** A new publication: whether it starts as a draft or an idea. */
  startAs?: { value: 'idea' | 'draft'; onChange: (v: 'idea' | 'draft') => void };
}) {
  const t = useT();
  const users = useUsersLookup();
  const workspaceTz = useWorkspaceTimeZone();
  const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const zones = useMemo(() => timeZones(draft.timezone, workspaceTz, browserTz), [draft.timezone, workspaceTz, browserTz]);
  const people = byName(activeUsers(users.data));
  const rubrics = (brand?.rubrics ?? []).filter((r) => !r.archived || r.id === draft.rubricId);

  // Only while it can still be sent to review: a gap in an approved one is nobody's next step.
  const gated = autoOpen && editable && (!item || item.status === 'draft' || item.status === 'idea');
  const gap = gated && !!brand && reviewGaps(draft, brand?.rubrics).some((g) => FOLDED_GAPS.includes(g));
  const [open, setOpen] = useState(gap);
  // Opens when a gap appears; closing it again is the person's call.
  useEffect(() => { if (gap) setOpen(true); }, [gap]);

  const rubricName = rubrics.find((r) => r.id === draft.rubricId)?.name ?? (draft.rubricId ? item?.rubric?.name : undefined);
  const assignee = draft.assigneeId ? (people.find((u) => u.id === draft.assigneeId)?.name ?? item?.assignee?.name) : undefined;
  const summary = [
    t(`content.type.${draft.type}`),
    ...(guest ? [] : [rubricName ?? (brand?.rubrics?.length ? t('content.details.noRubric') : null)]),
    draft.topic.trim() || null,
    assignee ?? null,
    workspaceTz && draft.timezone !== workspaceTz ? draft.timezone : null,
  ].filter(Boolean).join(' · ');
  const needsTarget = CONTENT_ITEM_TYPES_WITH_TARGET.includes(draft.type);

  return (
    <section className={cn('rounded-lg border border-border', className)}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full min-w-0 items-center gap-2 rounded-lg px-3 py-2 text-left text-[13px] transition-colors duration-150 hover:bg-muted/50"
      >
        <ChevronRight size={14} aria-hidden className={cn('shrink-0 text-faint transition-transform duration-150', open && 'rotate-90')} />
        <span className="shrink-0 font-medium">{t('content.details')}</span>
        {!open && <span className="min-w-0 truncate text-xs text-muted-foreground">{summary}</span>}
      </button>
      {open && (
        <div className="grid grid-cols-1 gap-3 border-t border-border p-3 sm:grid-cols-2">
          {!guest && (
            <Field label={t('content.item.rubric')}>
              <SearchSelect
                className="w-full"
                value={draft.rubricId}
                onChange={(v) => onChange({ rubricId: v })}
                disabled={!editable}
                ariaLabel={t('content.item.rubric')}
                options={[
                  { value: '', label: t('content.item.noRubric') },
                  ...(draft.rubricId && !rubrics.some((r) => r.id === draft.rubricId) && item?.rubric ? [{ value: item.rubric.id, label: item.rubric.name }] : []),
                  ...rubrics.map((r) => ({ value: r.id, label: r.name, icon: <BrandDot color={r.color} size={8} /> })),
                ]}
              />
            </Field>
          )}
          <Field label={t('content.filter.type')}>
            <SearchSelect
              className="w-full"
              value={draft.type}
              onChange={(v) => onChange({ type: v as ItemDraft['type'] })}
              disabled={!editable}
              ariaLabel={t('content.filter.type')}
              options={CONTENT_ITEM_TYPES.map((ty) => ({ value: ty, label: t(`content.type.${ty}`) }))}
            />
          </Field>
          {startAs && (
            <Field label={t('content.new.startAs')}>
              <SearchSelect
                className="w-full"
                value={startAs.value}
                onChange={(v) => startAs.onChange(v as 'idea' | 'draft')}
                disabled={!editable}
                ariaLabel={t('content.new.startAs')}
                options={[{ value: 'draft', label: t('content.status.draft') }, { value: 'idea', label: t('content.status.idea') }]}
              />
            </Field>
          )}
          {(needsTarget || draft.targetUrl) && (
            <Field label={t('content.item.targetUrl')} hint={t('content.item.targetUrlHint')} className="sm:col-span-2">
              <div className="flex items-center gap-1.5">
                <Input type="url" value={draft.targetUrl} onChange={(e) => onChange({ targetUrl: e.target.value })} disabled={!editable} placeholder="https://" />
                {isWebUrl(draft.targetUrl) && (
                  <a
                    href={draft.targetUrl.trim()}
                    target="_blank"
                    rel="noreferrer"
                    title={t('content.item.openTarget')}
                    aria-label={t('content.item.openTarget')}
                    className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-input text-muted-foreground transition-colors duration-150 hover:border-border-strong hover:bg-muted hover:text-foreground"
                  >
                    <ExternalLink size={14} aria-hidden />
                  </a>
                )}
              </div>
            </Field>
          )}
          <Field label={t('content.item.topic')} className="sm:col-span-2">
            <Input value={draft.topic} onChange={(e) => onChange({ topic: e.target.value })} disabled={!editable} maxLength={500} placeholder={t('content.item.topicPlaceholder')} />
          </Field>
          <Field label={t('content.item.assignee')}>
            <SearchSelect
              className="w-full"
              value={draft.assigneeId}
              onChange={(v) => onChange({ assigneeId: v })}
              disabled={!editable}
              ariaLabel={t('content.item.assignee')}
              options={[
                { value: '', label: t('content.item.unassigned') },
                ...(item?.assignee && !people.some((u) => u.id === item.assignee!.id) ? [{ value: item.assignee.id, label: item.assignee.name }] : []),
                ...people.map((u) => ({
                  value: u.id,
                  label: u.name,
                  hint: u.actorType === 'agent' ? t('content.item.agent') : undefined,
                  icon: <Avatar name={u.name} src={u.avatar} size={16} agent={u.actorType === 'agent'} />,
                })),
              ]}
            />
          </Field>
          <Field label={t('content.item.timezone')}>
            <SearchSelect
              className="w-full"
              value={draft.timezone}
              // The time stays as written: a new zone means "09:30 there".
              onChange={(tz) => onChange({
                timezone: tz,
                publishAt: draft.publishAt ? fromZonedInput(toZonedInput(draft.publishAt, draft.timezone), tz) : null,
              })}
              disabled={!editable}
              ariaLabel={t('content.item.timezone')}
              options={zones.map((z) => ({ value: z, label: z }))}
            />
          </Field>
          <Field label={t('content.item.mediaNote')} hint={t('content.item.mediaNoteHint')}>
            <Textarea rows={2} value={draft.mediaNote} onChange={(e) => onChange({ mediaNote: e.target.value })} disabled={!editable} maxLength={2000} />
          </Field>
          <Field label={t('content.item.blocker')} hint={t('content.item.blockerHint')}>
            <Textarea
              rows={2}
              value={draft.blocker}
              onChange={(e) => onChange({ blocker: e.target.value })}
              disabled={!editable}
              maxLength={2000}
              className={cn(draft.blocker.trim() && 'border-destructive/50 bg-destructive/5')}
            />
          </Field>
          <div className="sm:col-span-2">
            <span className="mb-1 block text-xs font-medium text-muted-foreground">{t('content.item.sources')}</span>
            <ChipInput value={draft.sources} onChange={(v) => onChange({ sources: v })} disabled={!editable} ariaLabel={t('content.item.sources')} placeholder="https://" />
            <span className="mt-1 block text-[11px] text-faint">{t('content.item.sourcesHint')}</span>
          </div>
        </div>
      )}
    </section>
  );
}
