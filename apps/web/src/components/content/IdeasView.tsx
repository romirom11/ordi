/**
 * The idea bank (plan 2026-11-30-001, U5, R15-R16) at /content/ideas: ideas
 * grouped by brand, with filters, a quick add, and an idea's side panel at
 * `?idea=<id>`. "Make a publication" writes a publication from the idea and
 * opens its card on the plan. The rubric balance sits beside the list, so
 * the planner picks ideas from the rubrics under their target.
 *
 * Ideas are working material: a guest of a brand's project is offered none
 * (the API returns none to them), and every write goes with the version the
 * reader saw.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Bot, CircleDot, ExternalLink, Hash, Lightbulb, SignalHigh, SquarePen, Tag, Trash2, UserCircle2 } from 'lucide-react';
import { CONTENT_IDEA_PRIORITIES, CONTENT_IDEA_STATUSES } from '@ordi/shared';
import { api, ApiError } from '../../lib/api';
import { useT } from '../../lib/i18n';
import { useNavigate, useSearchParams } from '../../lib/router';
import {
  activeUsers, byName, useContentIdea, useContentIdeas, useUsersLookup, useWorkspaceTimeZone,
  type ContentBrand, type ContentIdea, type ContentItem,
} from '../../lib/queries';
import { Avatar, Button, EmptyState, IconButton, Input, Skeleton, Textarea, cn } from '../ui';
import { DateTimeField } from '../DatePicker';
import { SearchSelect } from '../SearchSelect';
import { ConfirmDialog, Dialog, DialogBody, DialogFooter, SidePanel, toast } from '../overlays';
import { FilterChipsRow, FilterMenu, ToolbarPortal, ToolbarSearch, ViewFab, type ChipSpec, type FilterDim } from '../views/ViewControls';
import { BrandDot, accountOptions } from './shared';
import { fill } from './i18n';
import { StatusBadge } from './itemBits';
import { fromZonedInput } from './schedule';
import { RubricBalancePanel } from './RubricBalancePanel';
import { followIdea, ideaDraftChanges, isIdeaStale, startIdeaDraft, type IdeaDraft, type IdeaDraftState } from './ideaDraft';
import { AssistantHere, useAssistantList } from '../assistant/AssistantContext';
import { pickedFilters } from '../assistant/listFilters';
import './ideasI18n';
import './planI18n';

type IdeaStatus = ContentIdea['status'];
type IdeaPriority = ContentIdea['priority'];

const PRIORITY_TONE: Record<IdeaPriority, string> = {
  high: 'bg-destructive/10 text-destructive',
  medium: 'bg-warning/15 text-warning',
  low: 'bg-muted text-muted-foreground',
};
const STATUS_TONE: Record<IdeaStatus, string> = {
  new: 'bg-primary/10 text-primary',
  taken: 'bg-success/15 text-success',
  dropped: 'bg-muted text-faint',
};

function Chip({ className, children, title }: { className?: string; children: ReactNode; title?: string }) {
  return <span title={title} className={cn('inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-px text-[11px] font-medium', className)}>{children}</span>;
}

export function PriorityChip({ priority }: { priority: IdeaPriority }) {
  const t = useT();
  return <Chip className={PRIORITY_TONE[priority]}>{t(`idea.priority.${priority}`)}</Chip>;
}

export function IdeaStatusChip({ status }: { status: IdeaStatus }) {
  const t = useT();
  return <Chip className={STATUS_TONE[status]}>{t(`idea.status.${status}`)}</Chip>;
}

function RubricChip({ rubric }: { rubric: NonNullable<ContentIdea['rubric']> }) {
  return (
    <Chip className="bg-muted text-foreground/80">
      <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: rubric.color }} aria-hidden />
      {rubric.name}
    </Chip>
  );
}

const rubricDot = (color: string, size = 8) => (
  <span aria-hidden className="mx-0.5 block shrink-0 rounded-full" style={{ width: size, height: size, background: color }} />
);

/** What a failed idea write tells the reader. */
function ideaError(e: unknown, t: (k: string) => string): string {
  if (e instanceof ApiError && e.status === 409) return t('idea.conflict');
  return e instanceof ApiError ? e.message : t('content.action.failed');
}

export function IdeasView({ brands, brandsLoading, toolbarSlot }: {
  brands: ContentBrand[]; brandsLoading: boolean;
  /** The page's tab line (TabToolbar): the search sits there, as on the other tabs. */
  toolbarSlot?: HTMLElement | null;
}) {
  const t = useT();
  const navigate = useNavigate();
  const sp = useSearchParams();
  const users = useUsersLookup();
  // Brands whose ideas this reader sees: a guest's brands carry no rubrics, and no ideas.
  const own = brands.filter((b) => b.rubrics !== undefined);
  const writable = own.filter((b) => b.access.edit);
  const brandId = sp.get('brand') ?? '';
  const rubricId = sp.get('rubric') ?? '';
  const status = sp.get('status') ?? 'new';
  const priority = sp.get('priority') ?? '';
  const proposedBy = sp.get('by') ?? '';
  const ideaId = sp.get('idea');
  const [text, setText] = useState(sp.get('q') ?? '');
  const brand = own.find((b) => b.id === brandId);

  const go = (next: URLSearchParams, replace = true) => {
    const s = next.toString();
    navigate(`/content/ideas${s ? `?${s}` : ''}`, { replace });
  };
  const setParam = (k: string, v: string | null) => {
    const next = new URLSearchParams(sp);
    if (v) next.set(k, v); else next.delete(k);
    if (k === 'brand') next.delete('rubric');
    go(next);
  };
  // The search box writes the URL once typing pauses.
  useEffect(() => {
    const h = setTimeout(() => { if ((sp.get('q') ?? '') !== text.trim()) setParam('q', text.trim() || null); }, 250);
    return () => clearTimeout(h);
  }, [text]); // eslint-disable-line react-hooks/exhaustive-deps

  const ideas = useContentIdeas({
    brandId: brandId || undefined, rubricId: rubricId || undefined,
    status: status === 'all' ? undefined : status, priority: priority || undefined,
    proposedBy: proposedBy || undefined, q: sp.get('q') || undefined,
  }, own.length > 0);
  const groups = useMemo(() => {
    const list = ideas.data ?? [];
    return own
      .map((b) => ({ brand: b, ideas: list.filter((i) => i.brand.id === b.id) }))
      .filter((g) => g.ideas.length > 0);
  }, [ideas.data, brands]); // eslint-disable-line react-hooks/exhaustive-deps
  const [making, setMaking] = useState<ContentIdea | null>(null);
  const people = byName(activeUsers(users.data));
  const openIdea = (id: string | null) => setParam('idea', id);

  // The filters, in the shared Filter popover: picking the picked value again
  // takes it back; a brand change clears the rubric (setParam does).
  const pick = (k: string, cur: string, v: string) => setParam(k, cur === v ? null : v);
  const rubrics = (brand?.rubrics ?? []).filter((r) => !r.archived || r.id === rubricId);
  const statusLabel = (st: string) => (st === 'all' ? t('content.filter.anyStatus') : t(`idea.status.${st}`));
  const dims: FilterDim[] = [
    {
      key: 'brand', label: t('content.filter.brand'), icon: <Tag size={14} />, count: brandId ? 1 : 0,
      options: own.map((b) => ({ key: b.id, icon: <BrandDot color={b.color} size={9} />, label: b.name, selected: brandId === b.id, toggle: () => pick('brand', brandId, b.id) })),
    },
    // Rubrics belong to a brand: the kind appears once a brand is picked.
    ...(brand ? [{
      key: 'rubric', label: t('content.filter.rubric'), icon: <Hash size={14} />, count: rubricId ? 1 : 0,
      options: rubrics.map((r) => ({ key: r.id, icon: rubricDot(r.color), label: r.name, selected: rubricId === r.id, toggle: () => pick('rubric', rubricId, r.id) })),
    }] : []),
    {
      // "New" is the default: picking it, or the picked one again, goes back to it.
      key: 'status', label: t('content.filter.status'), icon: <CircleDot size={14} />, count: status !== 'new' ? 1 : 0,
      options: [...CONTENT_IDEA_STATUSES, 'all'].map((st) => ({
        key: st, icon: <CircleDot size={14} />, label: statusLabel(st), selected: status === st,
        toggle: () => setParam('status', st === 'new' || status === st ? null : st),
      })),
    },
    {
      key: 'priority', label: t('idea.priorityLabel'), icon: <SignalHigh size={14} />, count: priority ? 1 : 0,
      options: [...CONTENT_IDEA_PRIORITIES].reverse().map((p) => ({ key: p, icon: <SignalHigh size={14} />, label: t(`idea.priority.${p}`), selected: priority === p, toggle: () => pick('priority', priority, p) })),
    },
    {
      key: 'by', label: t('idea.proposedBy'), icon: <UserCircle2 size={14} />, count: proposedBy ? 1 : 0,
      options: people.map((u) => ({
        key: u.id, icon: <Avatar name={u.name} src={u.avatar} size={16} agent={u.actorType === 'agent'} />, label: u.name,
        selected: proposedBy === u.id, toggle: () => pick('by', proposedBy, u.id),
      })),
    },
  ];
  useAssistantList({ view: 'content_ideas', filters: pickedFilters(dims, text, { brand: brandId, rubric: rubricId, by: proposedBy }) });
  const chips: ChipSpec[] = [];
  if (brandId) chips.push({ key: 'brand', icon: brand ? <BrandDot color={brand.color} size={8} /> : <Tag size={12} />, label: brand?.name ?? t('content.filter.brand'), onRemove: () => setParam('brand', null) });
  if (rubricId) {
    const r = brand?.rubrics?.find((x) => x.id === rubricId);
    chips.push({ key: 'rubric', icon: r ? rubricDot(r.color, 7) : <Hash size={12} />, label: r?.name ?? t('content.filter.rubric'), onRemove: () => setParam('rubric', null) });
  }
  if (status !== 'new') chips.push({ key: 'status', icon: <CircleDot size={12} className="text-muted-foreground" />, label: statusLabel(status), onRemove: () => setParam('status', null) });
  if (priority) chips.push({ key: 'priority', icon: <SignalHigh size={12} className="text-muted-foreground" />, label: t(`idea.priority.${priority}`), onRemove: () => setParam('priority', null) });
  if (proposedBy) {
    const u = (users.data ?? []).find((x) => x.id === proposedBy);
    chips.push({ key: 'by', icon: <Avatar name={u?.name ?? '?'} src={u?.avatar} size={14} agent={u?.actorType === 'agent'} />, label: u?.name ?? '?', onRemove: () => setParam('by', null) });
  }
  const clearFilters = () => {
    const next = new URLSearchParams(sp);
    for (const k of ['brand', 'rubric', 'status', 'priority', 'by']) next.delete(k);
    go(next);
  };

  if (!brandsLoading && !own.length) {
    return (
      <div className="p-4">
        <EmptyState icon={<Lightbulb size={20} />} title={t('idea.noBrands')} hint={t('idea.noBrandsHint')} />
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* The search in the tab line; the filters sit behind the floating
          Filter button and show as chips once set, as on the plan. */}
      <ToolbarPortal slot={toolbarSlot}>
        <div className="tab-strip-end flex items-center gap-3" data-testid="idea-filters">
          <ToolbarSearch value={text} onChange={setText} placeholder={t('idea.search')} />
        </div>
      </ToolbarPortal>
      <FilterChipsRow chips={chips} onClear={clearFilters} />
      <ViewFab>
        <FilterMenu dims={dims} active={chips.length > 0} side="top" />
      </ViewFab>

      {/* pb-16: room under the last row for the floating filter button. */}
      <div className="flex items-start gap-4 p-4 pb-16">
        <div className="min-w-0 flex-1 space-y-3">
          {/* A brand picked in the filter is where a quick add goes: none when the reader only reads it. */}
          {writable.length > 0 && (!brand || brand.access.edit) && <QuickAdd brands={writable} brandId={brand?.id} />}

          {ideas.isLoading || brandsLoading ? (
            <div className="space-y-2">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-14 w-full" />)}</div>
          ) : ideas.isError ? (
            <p className="text-sm text-destructive">{t('idea.loadFailed')}</p>
          ) : groups.length === 0 ? (
            <EmptyState icon={<Lightbulb size={20} />} title={t('idea.empty')} hint={t(chips.length || text.trim() ? 'idea.emptyHint' : 'idea.startHint')} />
          ) : (
            <div className="space-y-4" data-testid="idea-list">
              {groups.map((g) => (
                <section key={g.brand.id} aria-label={g.brand.name}>
                  <h3 className="mb-1.5 flex items-center gap-2 px-1 text-xs font-semibold">
                    <BrandDot color={g.brand.color} size={10} />
                    {g.brand.name}
                    <span className="font-normal tabular-nums text-faint">{g.ideas.length}</span>
                  </h3>
                  <div className="divide-y divide-border rounded-lg border border-border bg-card">
                    {g.ideas.map((i) => (
                      <IdeaRow key={i.id} idea={i} onOpen={() => openIdea(i.id)} onMake={() => setMaking(i)}
                        onOpenItem={(id) => navigate(`/content?item=${id}`)} />
                    ))}
                  </div>
                </section>
              ))}
            </div>
          )}
        </div>

        <RubricBalancePanel
          brands={own}
          brandId={brandId || undefined}
          refreshAt={ideas.dataUpdatedAt}
          onOpenItem={(id) => navigate(`/content?item=${id}`)}
          className={cn('sticky hidden lg:block', chips.length > 0 ? 'top-12' : 'top-3')}
        />
      </div>

      <IdeaPanel ideaId={ideaId} brands={own} onClose={() => openIdea(null)} onMake={(i) => setMaking(i)} />
      <MakePublicationDialog idea={making} brands={own} onClose={() => setMaking(null)} />
    </div>
  );
}

function IdeaRow({ idea: i, onOpen, onMake, onOpenItem }: {
  idea: ContentIdea; onOpen: () => void; onMake: () => void; onOpenItem: (id: string) => void;
}) {
  const t = useT();
  return (
    <div className="group flex items-start gap-3 px-3 py-2.5" data-testid="idea-row">
      <button type="button" onClick={onOpen} className="min-w-0 flex-1 text-left">
        <div className="flex min-w-0 items-center gap-2">
          <PriorityChip priority={i.priority} />
          <span className="truncate text-[13px] font-medium">{i.topic}</span>
        </div>
        {i.description.trim() && <p className="mt-0.5 truncate text-xs text-muted-foreground">{i.description.split('\n')[0]}</p>}
        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
          <IdeaStatusChip status={i.status} />
          {i.rubric ? <RubricChip rubric={i.rubric} /> : <Chip className="bg-muted text-faint">{t('idea.noRubric')}</Chip>}
          {i.proposedBy && (
            <span className="inline-flex items-center gap-1" title={t('idea.proposedBy')}>
              {i.proposedBy.actorType === 'agent' && <Bot size={11} aria-hidden />}
              {i.proposedBy.name}
            </span>
          )}
          {i.sourceUrl && <span className="inline-flex items-center gap-0.5 text-faint"><ExternalLink size={10} aria-hidden />{hostOf(i.sourceUrl)}</span>}
        </div>
      </button>
      <div className="flex shrink-0 items-center gap-1 pt-0.5">
        {i.contentItem ? (
          <Button size="xs" variant="ghost" onClick={() => onOpenItem(i.contentItem!.id)}>
            <StatusBadge status={i.contentItem.status} /> {t('idea.openPublication')}
          </Button>
        ) : i.status === 'new' && i.access.edit ? (
          // On a phone the label would take the topic's room: the icon stays, named for assistive tech.
          <Button size="xs" variant="outline" onClick={onMake} data-testid="idea-make" aria-label={t('idea.make')}>
            <SquarePen size={12} /> <span className="hidden sm:inline">{t('idea.make')}</span>
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function hostOf(url: string): string {
  try { return new URL(url).host.replace(/^www\./, ''); } catch { return url; }
}

/**
 * A topic in a line, added to one brand: the brand picked in the filter, or,
 * with none picked, the one chosen here. The form always names the brand it
 * adds to, so an idea never lands on a brand the reader did not see.
 */
function QuickAdd({ brands, brandId }: { brands: ContentBrand[]; brandId?: string }) {
  const t = useT();
  const qc = useQueryClient();
  const [picked, setPicked] = useState('');
  const [topic, setTopic] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const target = brandId ?? (brands.some((b) => b.id === picked) ? picked : brands[0]!.id);
  const targetBrand = brands.find((b) => b.id === target);
  const add = useMutation({
    mutationFn: () => api.post<ContentIdea>('/content/ideas', { brandId: target, topic: topic.trim() }),
    onSuccess: () => {
      setTopic('');
      qc.invalidateQueries({ queryKey: ['content-ideas'] });
      toast(t('idea.added'));
      input.current?.focus();
    },
    onError: (e) => toast.error(ideaError(e, t)),
  });
  return (
    <form
      className="flex flex-wrap items-center gap-2"
      onSubmit={(e) => { e.preventDefault(); if (topic.trim()) add.mutate(); }}
      data-testid="idea-quick-add"
    >
      <div className="relative min-w-[14rem] flex-1">
        <Lightbulb size={14} aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-faint" />
        <Input
          ref={input}
          value={topic}
          onChange={(e) => setTopic(e.target.value)}
          maxLength={500}
          placeholder={t('idea.quickAdd')}
          aria-label={t('idea.quickAdd')}
          className="pl-8"
        />
      </div>
      {/* The brand it lands on, always named: a choice when there is one to make. */}
      <div className="flex items-center gap-2 max-sm:w-full" data-testid="idea-quick-add-brand" title={t('idea.addToBrand')}>
        {!brandId && brands.length > 1 ? (
          <SearchSelect
            className="w-44 max-sm:flex-1"
            value={target}
            onChange={setPicked}
            ariaLabel={t('idea.addToBrand')}
            options={brands.map((b) => ({ value: b.id, label: b.name, icon: <BrandDot color={b.color} size={8} /> }))}
          />
        ) : targetBrand && (
          <span className="flex h-8 w-44 min-w-0 items-center gap-1.5 rounded-md border border-input px-2.5 text-[13px] max-sm:flex-1" aria-label={t('idea.addToBrand')}>
            <BrandDot color={targetBrand.color} size={8} />
            <span className="truncate">{targetBrand.name}</span>
          </span>
        )}
        <Button type="submit" size="sm" variant="primary" disabled={!topic.trim() || add.isPending}>{t('idea.add')}</Button>
      </div>
    </form>
  );
}

function IdeaPanel({ ideaId, brands, onClose, onMake }: {
  ideaId: string | null; brands: ContentBrand[]; onClose: () => void; onMake: (i: ContentIdea) => void;
}) {
  const t = useT();
  const q = useContentIdea(ideaId);
  const idea = q.data;
  return (
    <SidePanel
      open={!!ideaId}
      onClose={onClose}
      width={520}
      icon={idea ? <BrandDot color={idea.brand.color} size={14} /> : <Lightbulb size={16} />}
      title={idea ? idea.topic : t('idea.title')}
      subtitle={idea ? `${idea.brand.name} · ${t('idea.title')}` : undefined}
    >
      {idea && <AssistantHere layer="panel" page={{ entityType: 'content_idea', entityId: idea.id, label: idea.topic }} />}
      {q.isLoading ? (
        <div className="space-y-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-10 w-full" />)}</div>
      ) : !idea ? (
        <p className="text-sm text-muted-foreground">{t('idea.notFound')}</p>
      ) : (
        // Keyed by the idea alone: a refetch, a newer version included, keeps what the reader typed.
        <IdeaBody key={idea.id} idea={idea} brand={brands.find((b) => b.id === idea.brand.id)} onGone={onClose} onMake={() => onMake(idea)} />
      )}
    </SidePanel>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block min-w-0">
      <span className="mb-1 block text-xs font-medium text-muted-foreground">{label}</span>
      {children}
    </label>
  );
}

function IdeaBody({ idea, brand, onGone, onMake }: { idea: ContentIdea; brand?: ContentBrand; onGone: () => void; onMake: () => void }) {
  const t = useT();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const users = useUsersLookup();
  const [state, setState] = useState<IdeaDraftState>(() => startIdeaDraft(idea));
  // The server's idea: a clean draft follows it, a dirty one stays (ideaDraft.ts).
  useEffect(() => { setState((s) => followIdea(s, idea)); }, [idea]);
  const { base, draft: d } = state;
  const stale = isIdeaStale(state, idea);
  const [deleting, setDeleting] = useState(false);
  const changes = ideaDraftChanges(state);
  const dirty = Object.keys(changes).length > 0;
  const edit = idea.access.edit;
  const set = <K extends keyof IdeaDraft>(k: K, v: IdeaDraft[K]) => setState((s) => ({ ...s, draft: { ...s.draft, [k]: v } }));
  const reload = () => setState(startIdeaDraft(idea));
  const rubrics = (brand?.rubrics ?? []).filter((r) => !r.archived || r.id === d.rubricId);
  const people = byName(activeUsers(users.data));
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['content-ideas'] });
    qc.invalidateQueries({ queryKey: ['content-idea', idea.id] });
  };

  const save = useMutation({
    mutationFn: () => api.patch<ContentIdea>(`/content/ideas/${idea.id}`, { ...changes, version: base.version }),
    onSuccess: (next) => { setState(startIdeaDraft(next)); qc.setQueryData(['content-idea', idea.id], next); refresh(); toast(t('idea.saved')); },
    onError: (e) => {
      // The draft stays; the refetch brings the newer version, shown as a notice to reload.
      if (e instanceof ApiError && e.status === 409) { toast.error(t('idea.saveConflict')); refresh(); }
      else toast.error(ideaError(e, t));
    },
  });
  const remove = useMutation({
    mutationFn: () => api.del(`/content/ideas/${idea.id}?version=${idea.version}`),
    onSuccess: () => { setDeleting(false); refresh(); toast(t('idea.deleted')); onGone(); },
    onError: (e) => { setDeleting(false); toast.error(ideaError(e, t)); },
  });

  return (
    <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (dirty && d.topic.trim()) save.mutate(); }}>
      <div className="flex flex-wrap items-center gap-1.5">
        <IdeaStatusChip status={idea.status} />
        <PriorityChip priority={idea.priority} />
        {idea.rubric && <RubricChip rubric={idea.rubric} />}
      </div>
      {stale && (
        <div role="status" className="flex items-center justify-between gap-3 rounded-md border border-warning/40 bg-warning/5 px-3 py-2 text-xs" data-testid="idea-newer-version">
          <span>{t('idea.newerVersion')}</span>
          <Button type="button" size="xs" variant="outline" onClick={reload}>{t('idea.reload')}</Button>
        </div>
      )}
      {idea.contentItem && (
        <div className="flex items-center gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs">
          <StatusBadge status={idea.contentItem.status} />
          <span className="min-w-0 flex-1 truncate">{idea.contentItem.topic || t('content.untitled')}</span>
          <Button type="button" size="xs" variant="outline" onClick={() => navigate(`/content?item=${idea.contentItem!.id}`)}>{t('idea.openPublication')}</Button>
        </div>
      )}
      <Field label={t('idea.topic')}>
        <Input value={d.topic} onChange={(e) => set('topic', e.target.value)} maxLength={500} disabled={!edit} />
      </Field>
      <Field label={t('idea.description')}>
        <Textarea value={d.description} onChange={(e) => set('description', e.target.value)} rows={5} maxLength={5000} disabled={!edit} placeholder={t('idea.descriptionHint')} />
      </Field>
      <Field label={t('idea.source')}>
        <Input value={d.sourceUrl} onChange={(e) => set('sourceUrl', e.target.value)} placeholder="https://" disabled={!edit} type="url" />
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label={t('content.filter.rubric')}>
          <SearchSelect
            className="w-full"
            value={d.rubricId}
            onChange={(v) => set('rubricId', v)}
            disabled={!edit}
            ariaLabel={t('content.filter.rubric')}
            options={[
              { value: '', label: t('idea.noRubric') },
              ...rubrics.map((r) => ({ value: r.id, label: r.name, hint: r.archived ? t('content.archived') : undefined, icon: rubricDot(r.color) })),
            ]}
          />
        </Field>
        <Field label={t('idea.priorityLabel')}>
          <SearchSelect
            className="w-full"
            value={d.priority}
            onChange={(v) => set('priority', v as IdeaPriority)}
            disabled={!edit}
            ariaLabel={t('idea.priorityLabel')}
            options={[...CONTENT_IDEA_PRIORITIES].reverse().map((p) => ({ value: p, label: t(`idea.priority.${p}`), render: <PriorityChip priority={p} /> }))}
          />
        </Field>
        <Field label={t('content.filter.status')}>
          {idea.status === 'taken' ? (
            <p className="py-1.5 text-xs text-muted-foreground">{t('idea.takenNote')}</p>
          ) : (
            <SearchSelect
              className="w-full"
              value={d.status}
              onChange={(v) => set('status', v as IdeaStatus)}
              disabled={!edit}
              ariaLabel={t('content.filter.status')}
              options={(['new', 'dropped'] as const).map((st) => ({ value: st, label: t(`idea.status.${st}`), render: <IdeaStatusChip status={st} /> }))}
            />
          )}
        </Field>
        <Field label={t('idea.proposedBy')}>
          <SearchSelect
            className="w-full"
            value={d.proposedBy}
            onChange={(v) => set('proposedBy', v)}
            disabled={!edit}
            ariaLabel={t('idea.proposedBy')}
            options={[
              { value: '', label: t('idea.nobody') },
              ...(idea.proposedBy && !people.some((u) => u.id === idea.proposedBy!.id) ? [{ value: idea.proposedBy.id, label: idea.proposedBy.name }] : []),
              ...people.map((u) => ({ value: u.id, label: u.name, icon: <Avatar name={u.name} src={u.avatar} size={16} agent={u.actorType === 'agent'} /> })),
            ]}
          />
        </Field>
      </div>
      <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
        {edit && <Button type="submit" size="sm" variant="primary" disabled={!dirty || !d.topic.trim() || save.isPending}>{t('idea.save')}</Button>}
        {edit && idea.status === 'new' && (
          <Button type="button" size="sm" variant="outline" onClick={onMake} disabled={dirty}><SquarePen size={13} /> {t('idea.make')}</Button>
        )}
        {dirty && <Button type="button" size="sm" variant="ghost" onClick={reload}>{t('idea.discard')}</Button>}
        {idea.access.delete && (
          <IconButton size="sm" className="ml-auto" aria-label={t('idea.delete')} onClick={() => setDeleting(true)}><Trash2 size={14} /></IconButton>
        )}
      </div>
      <ConfirmDialog
        open={deleting}
        onClose={() => setDeleting(false)}
        onConfirm={() => remove.mutate()}
        title={t('idea.deleteTitle')}
        body={fill(t('idea.deleteBody'), { topic: idea.topic })}
        confirmLabel={t('idea.delete')}
        danger
        pending={remove.isPending}
      />
    </form>
  );
}

/**
 * Make a publication of an idea: the account it goes out from (the brand's
 * only one, or a choice), whether it starts as an idea or a draft, and an
 * optional time. Done, its card opens on the plan.
 */
function MakePublicationDialog({ idea, brands, onClose }: { idea: ContentIdea | null; brands: ContentBrand[]; onClose: () => void }) {
  const t = useT();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const workspaceTz = useWorkspaceTimeZone();
  const tz = workspaceTz ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const brand = idea ? brands.find((b) => b.id === idea.brand.id) : undefined;
  const accounts = (brand?.accounts ?? []).filter((a) => !a.archived);
  const [accountId, setAccountId] = useState('');
  const [status, setStatus] = useState<'draft' | 'idea'>('draft');
  const [when, setWhen] = useState('');
  useEffect(() => { setAccountId(''); setStatus('draft'); setWhen(''); }, [idea?.id]);
  const chosen = accountId || accounts[0]?.id || '';
  const make = useMutation({
    mutationFn: () => api.post<{ idea: ContentIdea; item: ContentItem }>(`/content/ideas/${idea!.id}/to-content`, {
      version: idea!.version, accountId: chosen, status, publishAt: when ? fromZonedInput(when, tz) : null,
    }),
    onSuccess: ({ item }) => {
      qc.invalidateQueries({ queryKey: ['content-ideas'] });
      qc.invalidateQueries({ queryKey: ['content-idea', idea!.id] });
      qc.invalidateQueries({ queryKey: ['content-items'] });
      qc.invalidateQueries({ queryKey: ['content-rubric-balance'] });
      toast(t('idea.made'));
      onClose();
      navigate(`/content?item=${item.id}`);
    },
    onError: (e) => {
      toast.error(ideaError(e, t));
      if (e instanceof ApiError && e.status === 409) qc.invalidateQueries({ queryKey: ['content-ideas'] });
    },
  });
  return (
    <Dialog open={!!idea} onClose={onClose} title={t('idea.makeTitle')} width={460}>
      {idea && (
        <DialogBody onSubmit={(e) => { e.preventDefault(); if (chosen) make.mutate(); }} data-testid="idea-make-dialog">
          <p className="text-xs text-muted-foreground">{fill(t('idea.makeBody'), { topic: idea.topic })}</p>
          {accounts.length === 0 ? (
            <p className="text-xs text-destructive">{t('idea.noAccounts')}</p>
          ) : (
            <Field label={t('content.filter.account')}>
              <SearchSelect
                className="w-full"
                value={chosen}
                onChange={setAccountId}
                ariaLabel={t('content.filter.account')}
                options={accountOptions(accounts.map((account) => ({ account })))}
              />
            </Field>
          )}
          <div className="grid gap-3">
            <Field label={t('content.new.startAs')}>
              <SearchSelect
                className="w-full"
                value={status}
                onChange={(v) => setStatus(v as 'draft' | 'idea')}
                ariaLabel={t('content.new.startAs')}
                options={[{ value: 'draft', label: t('content.status.draft') }, { value: 'idea', label: t('content.status.idea') }]}
              />
            </Field>
            <Field label={fill(t('idea.when'), { tz })}>
              <DateTimeField clearable aria-label={fill(t('idea.when'), { tz })} value={when} onChange={setWhen} />
            </Field>
          </div>
          <DialogFooter>
            <Button type="button" size="sm" variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
            <Button type="submit" size="sm" variant="primary" disabled={!chosen || make.isPending}>{t('idea.makeConfirm')}</Button>
          </DialogFooter>
        </DialogBody>
      )}
    </Dialog>
  );
}
