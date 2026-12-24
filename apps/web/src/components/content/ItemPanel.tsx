/**
 * One publication in a side panel (plan 2026-11-30-001, U3, R12), opened at
 * /content?item=<id> – the link notifications use.
 *
 * The fields and the text are edited as a draft and saved with the version
 * they were read at (itemDraft.ts). Every status action sends that version
 * too: a publication someone changed meanwhile answers 409, which the panel
 * puts in words and reloads. What the reader may do comes from the API's
 * `access` flags, decided by the rule its routes apply; approve and return
 * show only to a signed-in person who may review. A guest gets the narrowed
 * card the API gives them: no rubric, no warnings, no history.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Copy, ExternalLink, Megaphone, MoreHorizontal } from 'lucide-react';
import { CONTENT_ITEM_TYPES_WITH_TARGET, checkContentText } from '@ordi/shared';
import { api, ApiError } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { useT } from '../../lib/i18n';
import { Link } from '../../lib/router';
import { useContentBrands, useContentItem, type ContentBrand, type ContentItem } from '../../lib/queries';
import { Button, Input, SegmentedControl, Skeleton, Textarea } from '../ui';
import { DateTimeField } from '../DatePicker';
import { SearchSelect } from '../SearchSelect';
import { ConfirmDialog, Dialog, DialogBody, DialogFooter, DropdownMenu, MenuItem, MenuSeparator, SidePanel, toast } from '../overlays';
import { BrandDot, NetworkIcon, accountOptions } from './shared';
import { Field, ItemDetails, ReviewGaps } from './ItemDetails';
import { publishedByHand } from './delivery';
import { DeliveryStatus } from './DeliveryStatus';
import { fill } from './i18n';
import { AccountLabel, StatusBadge, clientLabel, fmtWhen, itemTitle, partLabel } from './itemBits';
import { PartsEditor } from './PartsEditor';
import { WritingHelp } from './WritingHelp';
import { ItemThread } from './ItemThread';
import { CrmLinkSection } from './CrmLinkSection';
import { ItemMedia } from './ItemMedia';
import { ItemSiblings } from './ItemSiblings';
import { NetworkPreview } from './NetworkPreview';
import { SnapshotMedia, SnapshotParts } from './Snapshot';
import { AssistantHere } from '../assistant/AssistantContext';
import { MediaPreviewDialog, MediaThumb, OpenableThumb } from './MediaThumb';
import { clocksDiffer, fromZonedInput, toZonedInput } from './schedule';
import {
  MULTI_PART_TYPES, followItem, isItemLost, isItemReceipt, itemChanges, itemDirty, startItemDraft, typeForParts, withdrawsApproval,
  type ItemActionResult, type ItemDraft, type ItemDraftState,
} from './itemDraft';
import { ReviewLinksDialog } from './ReviewLinks';
import './planI18n';
import './mediaI18n';
import './versionsI18n';

export function ItemPanel({ itemId, onClose }: { itemId: string | null; onClose: () => void }) {
  const t = useT();
  const qc = useQueryClient();
  const q = useContentItem(itemId);
  // A 404 or 403 outranks the cache: the reader may no longer see it (a guest after it left review).
  const lost = !!itemId && isItemLost(q.error);
  const item = lost ? undefined : q.data;
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (!lost || !itemId) return;
    qc.removeQueries({ queryKey: ['content-item', itemId] });
    qc.invalidateQueries({ queryKey: ['content-items'] });
    toast(t('content.item.lost'));
    closeRef.current();
  }, [lost, itemId]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <SidePanel
      open={!!itemId}
      onClose={onClose}
      width={780}
      icon={item ? <BrandDot color={item.brand.color} size={14} /> : <Megaphone size={16} />}
      title={item ? itemTitle(item, t('content.untitled')) : t('content.item.title')}
      subtitle={item ? (
        <span className="flex min-w-0 flex-wrap items-center gap-x-1.5">
          <span>{item.brand.name}</span><span aria-hidden>·</span><AccountLabel account={item.account} /><span aria-hidden>·</span><span>{t(`content.type.${item.type}`)}</span>
        </span>
      ) : undefined}
    >
      {/* Named by what the card's title shows: the topic, or the text's first line when a guest's card or a draft has none. */}
      {item && <AssistantHere layer="panel" page={{ entityType: 'content_item', entityId: item.id, label: itemTitle(item, t('content.untitled')) }} />}
      {q.isLoading ? (
        <div className="space-y-3">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-10 w-full" />)}</div>
      ) : !item ? (
        <p className="text-sm text-muted-foreground">{t('content.item.notFound')}</p>
      ) : (
        <ItemBody key={item.id} item={item} onGone={onClose} />
      )}
    </SidePanel>
  );
}

function ItemBody({ item, onGone }: { item: ContentItem; onGone: () => void }) {
  const t = useT();
  const qc = useQueryClient();
  const brands = useContentBrands();
  const can = useCan();
  const [state, setState] = useState<ItemDraftState>(() => startItemDraft(item));
  const [conflict, setConflict] = useState(false);
  const [view, setView] = useState<'write' | 'preview'>('write');
  const [dialog, setDialog] = useState<null | 'return' | 'published' | 'client' | 'duplicate' | 'add' | 'delete'>(null);
  // What the confirmation was opened on: the version (and, to mark published, the
  // snapshot hash) is sent as read then, so a change meanwhile answers 409.
  const [opened, setOpened] = useState<{ version: number; snapshotHash: string | null }>({ version: item.version, snapshotHash: null });
  const openDialog = (d: 'published' | 'delete') => { setOpened({ version: base.version, snapshotHash: item.snapshotHash ?? null }); setDialog(d); };
  useEffect(() => { setState((s) => followItem(s, item)); }, [item]);
  const { base, draft } = state;
  const stale = item.version !== base.version;
  const changes = useMemo(() => itemChanges(base, draft), [base, draft]);
  const dirty = itemDirty(state);
  const edit = item.access.edit;
  // The API leaves the rubric out for a guest of the brand's project.
  const guest = item.rubric === undefined;
  const set = <K extends keyof ItemDraft>(k: K, v: ItemDraft[K]) => setState((s) => ({ ...s, draft: { ...s.draft, [k]: v } }));

  const setParts = (p: { body: string }[], type?: ItemDraft['type']) =>
    setState((s) => ({ ...s, draft: { ...s.draft, parts: p, type: type ?? typeForParts(s.draft.type, p.length) } }));

  const brand: ContentBrand | undefined = brands.data?.find((b) => b.id === item.brand.id);
  const accounts = (brand?.accounts ?? []).filter((a) => !a.archived || a.id === draft.accountId);
  const account = accounts.find((a) => a.id === draft.accountId);
  const network = account?.network ?? item.account.network;
  // The same checks the API runs (KD9), live on the draft; the card's own when the brand card is not ours to read.
  const warnings = useMemo(
    () => (brand?.card ? checkContentText(draft.parts, network, brand.card) : (item.warnings ?? [])),
    [brand?.card, draft.parts, network, item.warnings],
  );
  const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone;

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['content-item', item.id] });
    qc.invalidateQueries({ queryKey: ['content-items'] });
    qc.invalidateQueries({ queryKey: ['content-item-versions', item.id] });
    qc.invalidateQueries({ queryKey: ['content-item-activity', item.id] });
    qc.invalidateQueries({ queryKey: ['content-item-comments', item.id] });
  };
  const reload = () => { setConflict(false); setState(startItemDraft(item)); refresh(); };

  const save = useMutation({
    mutationFn: () => api.patch<ContentItem>(`/content/items/${item.id}`, { ...changes, version: base.version }),
    onSuccess: (next) => {
      setConflict(false);
      setState(startItemDraft(next));
      qc.setQueryData(['content-item', item.id], next);
      refresh();
      toast(t('content.item.saved'));
    },
    onError: (e) => {
      if (e instanceof ApiError && e.status === 409) { setConflict(true); qc.invalidateQueries({ queryKey: ['content-item', item.id] }); }
      else toast.error(e instanceof ApiError ? e.message : t('content.action.failed'));
    },
  });

  /** Run a status action against the version shown (or the one a dialog opened on); a 409 is said in words and the card reloads. */
  const action = useMutation({
    mutationFn: (a: { path: string; body?: Record<string, unknown>; method?: 'post' | 'patch'; done: string; version?: number }) => {
      const version = a.version ?? base.version;
      return (a.method === 'patch'
        ? api.patch<ItemActionResult>(`/content/items/${item.id}`, { ...a.body, version })
        : api.post<ItemActionResult>(`/content/items/${item.id}/${a.path}`, { ...a.body, version })
      ).then((r) => ({ r, done: a.done }));
    },
    onSuccess: ({ r, done }) => {
      setDialog(null);
      if (!isItemReceipt(r)) {
        setState(startItemDraft(r));
        qc.setQueryData(['content-item', item.id], r);
        refresh();
        toast(t(done === 'content.done.approved' && r.delivery?.state === 'scheduled' ? 'content.done.approvedScheduled' : done));
      } else {
        // Out of the reader's sight: the cached card goes too, so it cannot be reopened from the cache.
        qc.removeQueries({ queryKey: ['content-item', item.id] });
        qc.invalidateQueries({ queryKey: ['content-items'] });
        toast(t('content.done.gone'));
        onGone();
      }
    },
    onError: (e) => {
      if (e instanceof ApiError && e.status === 409) {
        setDialog(null);
        toast.error(t('content.item.conflict'));
        reload();
      } else toast.error(e instanceof ApiError ? e.message : t('content.action.failed'));
    },
  });
  const run = (path: string, done: string, body?: Record<string, unknown>) => action.mutate({ path, done, body });
  const toStatus = (status: 'idea' | 'draft', done = 'content.done.moved') => action.mutate({ path: '', method: 'patch', body: { status }, done });

  const duplicate = useMutation({
    mutationFn: (accountId: string) => api.post<ContentItem>(`/content/items/${item.id}/duplicate`, { accountId }),
    onSuccess: () => {
      setDialog(null);
      qc.invalidateQueries({ queryKey: ['content-items'] });
      qc.invalidateQueries({ queryKey: ['content-item'] }); // every version lists the new one
      toast(t('content.done.duplicated'));
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : t('content.action.failed')),
  });
  const remove = useMutation({
    mutationFn: (version: number) => api.del(`/content/items/${item.id}?version=${version}`),
    onSuccess: () => {
      setDialog(null);
      qc.removeQueries({ queryKey: ['content-item', item.id] });
      qc.invalidateQueries({ queryKey: ['content-items'] });
      toast(t('content.done.deleted'));
      onGone();
    },
    onError: (e) => {
      if (e instanceof ApiError && e.status === 409) {
        setDialog(null);
        toast.error(t('content.item.conflict'));
        reload();
      } else toast.error(e instanceof ApiError ? e.message : t('content.action.failed'));
    },
  });

  const [mediaBusy, setMediaBusy] = useState(false);
  const busy = action.isPending || save.isPending || mediaBusy;
  // Read-only while a save is in flight: its answer replaces the draft, so a keystroke then would be lost.
  const editable = edit && !save.isPending && !mediaBusy;
  const status = item.status;

  return (
    <div className="space-y-5 pb-4">
      {/* Status and what can be done with it */}
      <div className="flex flex-wrap items-center gap-2">
        <StatusBadge status={status} returned={item.returned} />
        {status === 'paused' && item.pausedFrom && (
          <span className="text-xs text-faint">{fill(t('content.pausedFrom'), { status: t(`content.status.${item.pausedFrom}`) })}</span>
        )}
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          <StatusActions
            item={item}
            guest={guest}
            disabled={busy || dirty}
            onSubmit={() => run('submit', 'content.done.submitted')}
            onApprove={() => run('approve', 'content.done.approved')}
            onReturn={() => setDialog('return')}
            onPause={() => run('pause', 'content.done.paused')}
            onResume={() => run('resume', 'content.done.resumed')}
            onPublished={() => openDialog('published')}
            onStatus={toStatus}
            onClientLink={() => setDialog('client')}
            onDuplicate={() => setDialog('duplicate')}
            onDelete={() => openDialog('delete')}
          />
        </div>
      </div>
      {dirty && <p className="-mt-3 text-right text-[11px] text-faint">{t('content.item.saveFirst')}</p>}
      {!dirty && status === 'draft' && edit && <ReviewGaps draft={draft} brand={brand} className="-mt-3 text-right" />}

      {item.blocker && (
        <div role="alert" className="flex gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-[13px] text-destructive">
          <AlertTriangle size={15} className="mt-0.5 shrink-0" aria-hidden />
          <span><span className="font-semibold">{t('content.item.blocked')}:</span> {item.blocker}</span>
        </div>
      )}
      {item.returned && status === 'draft' && (
        <p className="rounded-md border border-warning/40 bg-warning/5 px-3 py-2 text-xs">{t('content.item.returned')}</p>
      )}
      {!edit && <p className="rounded-md bg-muted/60 px-3 py-2 text-xs text-muted-foreground">{t('content.item.readOnly')}</p>}
      {(stale || conflict) && (
        <div role="status" className="flex items-center justify-between gap-3 rounded-md border border-warning/40 bg-warning/5 px-3 py-2 text-xs">
          <span>{conflict ? t('content.item.conflictDirty') : t('content.item.newer')}</span>
          <Button size="xs" variant="outline" onClick={reload}>{t('content.item.reload')}</Button>
        </div>
      )}
      {item.publishedUrl && (
        <a href={item.publishedUrl} target="_blank" rel="noreferrer" className="flex items-center gap-1.5 text-xs text-primary hover:underline">
          <ExternalLink size={12} /> {fill(t('content.item.publishedLink'), { url: item.publishedUrl })}
        </a>
      )}

      <DeliveryStatus item={item} disabled={dirty || mediaBusy} />

      <ItemSiblings item={item} dirty={dirty} canAdd={!guest && !!brand?.access.edit} onAdd={() => setDialog('add')} />

      {/* What goes out, when it is approved: read and copied before anything is edited. */}
      {status === 'approved' && edit && <NextStep item={item} />}
      {item.snapshot && <Snapshot item={item} />}

      {/* The text first, then where and when, then the rest folded (plan 2026-12-24-004, R3). */}
      <section aria-label={t('content.item.text')}>
        <div className="mb-2 flex justify-end">
          <SegmentedControl
            fit
            value={view}
            onChange={setView}
            options={[{ key: 'write', label: t('content.preview.write') }, { key: 'preview', label: t('content.preview.show') }]}
          />
        </div>
        {view === 'preview' ? (
          <NetworkPreview parts={draft.parts} network={network} handle={account?.handle ?? item.account.handle} color={item.brand.color} media={item.assets} />
        ) : (
          <PartsEditor
            parts={draft.parts}
            onChange={setParts}
            editable={editable}
            multi={draft.type === 'post' || MULTI_PART_TYPES.includes(draft.type)}
            network={network}
            warnings={warnings}
            minRows={item.snapshot ? 3 : 5}
          />
        )}
        {warnings.length > 0 && (
          <p className="mt-2 text-xs text-warning">{fill(t('content.item.checks'), { n: warnings.length })}</p>
        )}
        {edit && !guest && view === 'write' && (
          <WritingHelp
            key={draft.accountId}
            disabled={!editable}
            className="mt-2"
            parts={draft.parts}
            type={draft.type}
            accountId={draft.accountId}
            network={network}
            card={brand?.card}
            idea={item.ideaId ? { id: item.ideaId } : null}
            onUse={setParts}
          />
        )}
      </section>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label={t('content.filter.account')}>
          <SearchSelect
            className="w-full"
            value={draft.accountId}
            onChange={(v) => set('accountId', v)}
            disabled={!editable}
            ariaLabel={t('content.filter.account')}
            options={[
              ...(!accounts.some((a) => a.id === draft.accountId)
                ? [{ value: item.account.id, label: item.account.handle, icon: <NetworkIcon kind={item.account.network.kind} size={14} /> }]
                : []),
              ...accountOptions(accounts.map((account) => ({ account }))),
            ]}
          />
        </Field>
        <Field
          label={t('content.item.publishAt')}
          hint={draft.publishAt && clocksDiffer(draft.publishAt, draft.timezone, browserTz) ? fill(t('content.item.yourTime'), { when: fmtWhen(draft.publishAt) }) : undefined}
        >
          <DateTimeField
            clearable
            aria-label={t('content.item.publishAt')}
            value={toZonedInput(draft.publishAt, draft.timezone)}
            onChange={(v) => set('publishAt', fromZonedInput(v, draft.timezone))}
            disabled={!editable}
          />
        </Field>
      </div>

      <ItemDetails
        draft={draft}
        onChange={(patch) => setState((s) => ({ ...s, draft: { ...s.draft, ...patch } }))}
        brand={brand}
        editable={editable}
        guest={guest}
        item={item}
      />

      <ItemMedia
        item={item}
        version={base.version}
        editable={edit && !busy && !stale}
        blockedByDraft={dirty}
        onBusy={setMediaBusy}
        onChanged={(next) => {
          setState(startItemDraft(next));
          qc.setQueryData(['content-item', item.id], next);
          refresh();
        }}
        onConflict={reload}
      />

      {dirty && edit && (
        <div className="sticky bottom-0 z-10 -mx-5 flex items-center justify-between gap-3 border-t border-border bg-elevated px-5 py-2.5">
          <span className="text-xs text-muted-foreground">
            {withdrawsApproval(item, changes) ? <span className="text-warning">{t('content.item.approvedEdit')}</span> : t('content.item.unsaved')}
          </span>
          <span className="flex shrink-0 gap-2">
            <Button size="sm" variant="ghost" onClick={() => setState(startItemDraft(item))} disabled={save.isPending}>{t('content.item.discard')}</Button>
            <Button size="sm" variant="primary" onClick={() => save.mutate()} disabled={save.isPending || stale}>{t('content.item.save')}</Button>
          </span>
        </div>
      )}

      {/* A comment or reply under someone's post is a touch on their lead (U7); never a guest's to see. */}
      {!guest && can('crm.read') && (CONTENT_ITEM_TYPES_WITH_TARGET as readonly string[]).includes(item.type) && (
        <CrmLinkSection itemId={item.id} itemVersion={item.version} canWrite={can('crm.write')} />
      )}

      <ItemThread itemId={item.id} guest={guest} canComment={item.access.comment} />

      <ReturnDialog open={dialog === 'return'} pending={action.isPending} onClose={() => setDialog(null)} onReturn={(comment) => run('return', 'content.done.returned', { comment })} />
      <PublishedDialog
        open={dialog === 'published'}
        pending={action.isPending}
        onClose={() => setDialog(null)}
        onConfirm={(url) => action.mutate({
          path: 'published', done: 'content.done.published', version: opened.version, body: { url, snapshotHash: opened.snapshotHash },
        })}
      />
      <ReviewLinksDialog open={dialog === 'client'} onClose={() => setDialog(null)} brands={(brands.data ?? []).filter((b) => b.id === item.brand.id)} brandId={item.brand.id} itemId={item.id} />
      <DuplicateDialog open={dialog === 'duplicate' || dialog === 'add'} add={dialog === 'add'} item={item} brands={brands.data ?? []} pending={duplicate.isPending} onClose={() => setDialog(null)} onConfirm={(id) => duplicate.mutate(id)} />
      <ConfirmDialog
        open={dialog === 'delete'}
        onClose={() => setDialog(null)}
        onConfirm={() => remove.mutate(opened.version)}
        title={t('content.delete.title')}
        body={fill(t('content.delete.body'), { topic: itemTitle(item, t('content.untitled')) })}
        confirmLabel={t('content.action.delete')}
        danger
        pending={remove.isPending}
      />
    </div>
  );
}

/**
 * The moves this reader may make from the status the publication is in.
 * The primary one is a button; the rest sit in a menu.
 */
function StatusActions({ item, guest, disabled, onSubmit, onApprove, onReturn, onPause, onResume, onPublished, onStatus, onClientLink, onDuplicate, onDelete }: {
  item: ContentItem; guest: boolean; disabled: boolean;
  onSubmit: () => void; onApprove: () => void; onReturn: () => void; onPause: () => void; onResume: () => void;
  onPublished: () => void; onStatus: (s: 'idea' | 'draft') => void; onClientLink: () => void; onDuplicate: () => void; onDelete: () => void;
}) {
  const t = useT();
  const { edit, review } = item.access;
  const due = useDue(item.publishAt);
  const s = item.status;
  const buttons: ReactNode[] = [];
  const menu: ReactNode[] = [];
  if (s === 'idea' && edit) buttons.push(<Button key="draft" size="sm" variant="outline" onClick={() => onStatus('draft')} disabled={disabled}>{t('content.action.toDraft')}</Button>);
  if (s === 'draft' && edit) {
    buttons.push(<Button key="submit" size="sm" variant="primary" onClick={onSubmit} disabled={disabled}>{t('content.action.submit')}</Button>);
    menu.push(<MenuItem key="idea" onSelect={() => onStatus('idea')}>{t('content.action.toIdea')}</MenuItem>);
  }
  if (s === 'in_review' && review) {
    buttons.push(<Button key="approve" size="sm" variant="primary" onClick={onApprove} disabled={disabled}>{t('content.action.approve')}</Button>);
    buttons.push(<Button key="return" size="sm" variant="outline" onClick={onReturn} disabled={disabled}>{t('content.action.return')}</Button>);
  }
  if (s === 'approved' && edit && publishedByHand(item)) buttons.push(<Button key="pub" size="sm" variant={item.delivery?.canPublishNow || !due ? 'outline' : 'primary'} onClick={onPublished} disabled={disabled}>{t('content.action.published')}</Button>);
  if (s === 'approved' && review) buttons.push(<Button key="return" size="sm" variant="outline" onClick={onReturn} disabled={disabled}>{t('content.action.return')}</Button>);
  if (s === 'in_review' && edit) menu.push(<MenuItem key="client" onSelect={onClientLink}>{t('content.links.open')}</MenuItem>);
  if ((s === 'in_review' || s === 'approved') && edit) menu.push(<MenuItem key="withdraw" onSelect={() => onStatus('draft')}>{t('content.action.withdraw')}</MenuItem>);
  if (s === 'paused' && edit) buttons.push(<Button key="resume" size="sm" variant="primary" onClick={onResume} disabled={disabled}>{t('content.action.resume')}</Button>);
  if (s !== 'paused' && s !== 'published' && edit) menu.push(<MenuItem key="pause" onSelect={onPause}>{t('content.action.pause')}</MenuItem>);
  if (!guest) menu.push(<MenuItem key="dup" onSelect={onDuplicate}>{t('content.action.duplicate')}</MenuItem>);
  if (item.access.delete) {
    menu.push(<MenuSeparator key="sep" />);
    menu.push(<MenuItem key="del" danger onSelect={onDelete}>{t('content.action.delete')}</MenuItem>);
  }
  return (
    <>
      {buttons}
      {menu.length > 0 && (
        <DropdownMenu
          align="end"
          disabled={disabled}
          trigger={<Button size="sm" variant="ghost" aria-label={t('content.action.more')} disabled={disabled}><MoreHorizontal size={15} /></Button>}
        >
          {menu}
        </DropdownMenu>
      )}
    </>
  );
}

/** Whether its time has come, turning by itself on a card left open. */
function useDue(publishAt: string | null): boolean {
  const [now, setNow] = useState(() => Date.now());
  const left = publishAt ? new Date(publishAt).getTime() - now : 0;
  useEffect(() => {
    if (left <= 0) return;
    // A timer holds 24 days at most; a card open for longer sets it again.
    const timer = setTimeout(() => setNow(Date.now()), Math.min(left, 86_400_000));
    return () => clearTimeout(timer);
  }, [left]);
  return !!publishAt && left <= 0;
}

/** What happens now that it is approved, where a person publishes it by hand; a connected channel says its own (DeliveryStatus). */
function NextStep({ item }: { item: ContentItem }) {
  const t = useT();
  const due = useDue(item.publishAt);
  if (item.delivery || !item.publishAt || item.assignee?.actorType === 'agent') return null;
  return (
    <p className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md bg-muted/60 px-3 py-2 text-xs text-muted-foreground" data-testid="next-step">
      <span className="min-w-0 flex-1 basis-64">{due ? t('content.next.due') : fill(t('content.next.later'), { when: fmtWhen(item.publishAt) })}</span>
      <Link to="/content/publish" className="font-medium text-primary hover:underline">{t('content.next.open')}</Link>
    </p>
  );
}

/** The approved snapshot, read-only: what the publisher copies, part by part (KD7). */
function Snapshot({ item }: { item: ContentItem }) {
  const t = useT();
  const snap = item.snapshot!;
  return (
    <section className="rounded-lg border border-success/40 bg-success/5 p-3" aria-label={t('content.snapshot.title')}>
      <div className="mb-1 flex flex-wrap items-baseline gap-x-2">
        <h3 className="text-[13px] font-semibold">{t('content.snapshot.title')}</h3>
        {item.approvedBy && item.approvedAt && (
          <span className="text-xs text-muted-foreground">{fill(t('content.snapshot.by'), { name: item.approvedBy.via === 'client_link' ? clientLabel(item.approvedBy.name, t) : item.approvedBy.name, when: fmtWhen(item.approvedAt) })}</span>
        )}
      </div>
      <p className="mb-3 text-[11px] text-muted-foreground">{t('content.snapshot.hint')}</p>
      <div className="mb-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1"><NetworkIcon kind={item.account.network.kind} size={12} /> {snap.accountHandle}</span>
        {snap.publishAt && <span>{fmtWhen(snap.publishAt)}</span>}
        <span>{t(`content.type.${snap.type}`, snap.type)}</span>
        {snap.targetUrl && <a href={snap.targetUrl} target="_blank" rel="noreferrer" className="truncate text-primary hover:underline">{snap.targetUrl}</a>}
      </div>
      <SnapshotParts parts={snap.parts} />
      <SnapshotMedia item={item} className="mt-3" />
    </section>
  );
}

function ReturnDialog({ open, pending, onClose, onReturn }: { open: boolean; pending: boolean; onClose: () => void; onReturn: (comment: string) => void }) {
  const t = useT();
  const [text, setText] = useState('');
  useEffect(() => { if (open) setText(''); }, [open]);
  return (
    <Dialog open={open} onClose={onClose} title={t('content.action.return')} width={460}>
      <DialogBody onSubmit={(e) => { e.preventDefault(); if (text.trim()) onReturn(text.trim()); }}>
        <p className="text-xs text-muted-foreground">{t('content.return.hint')}</p>
        <Textarea rows={4} autoFocus value={text} onChange={(e) => setText(e.target.value)} placeholder={t('content.return.placeholder')} maxLength={10000} required />
        <DialogFooter>
          <Button type="button" size="sm" variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" size="sm" variant="primary" disabled={!text.trim() || pending}>{t('content.return.confirm')}</Button>
        </DialogFooter>
      </DialogBody>
    </Dialog>
  );
}

function PublishedDialog({ open, pending, onClose, onConfirm }: { open: boolean; pending: boolean; onClose: () => void; onConfirm: (url: string) => void }) {
  const t = useT();
  const [url, setUrl] = useState('');
  useEffect(() => { if (open) setUrl(''); }, [open]);
  const valid = /^https?:\/\/\S+$/i.test(url.trim());
  return (
    <Dialog open={open} onClose={onClose} title={t('content.action.published')} width={460}>
      <DialogBody onSubmit={(e) => { e.preventDefault(); if (valid) onConfirm(url.trim()); }}>
        <p className="text-xs text-muted-foreground">{t('content.published.hint')}</p>
        <Input type="url" autoFocus value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://" aria-label={t('content.published.url')} />
        <DialogFooter>
          <Button type="button" size="sm" variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" size="sm" variant="primary" disabled={!valid || pending}>{t('content.action.published')}</Button>
        </DialogFooter>
      </DialogBody>
    </Dialog>
  );
}

/** `add`: one more account for the group, so the accounts already in it are left out. */
function DuplicateDialog({ open, add, item, brands, pending, onClose, onConfirm }: {
  open: boolean; add: boolean; item: ContentItem; brands: ContentBrand[]; pending: boolean; onClose: () => void; onConfirm: (accountId: string) => void;
}) {
  const t = useT();
  // Any live account of a brand this person writes for, other than the one it is on.
  const targets = brands.filter((b) => b.access.edit).flatMap((b) =>
    b.accounts.filter((a) => !a.archived && a.id !== item.account.id && !(add && item.siblings?.some((s) => s.account.id === a.id))).map((a) => ({ brand: b, account: a })));
  const [accountId, setAccountId] = useState('');
  useEffect(() => { if (open) setAccountId(targets[0]?.account.id ?? ''); }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <Dialog open={open} onClose={onClose} title={t(add ? 'content.siblings.add' : 'content.action.duplicate')} width={460}>
      <DialogBody onSubmit={(e) => { e.preventDefault(); if (accountId) onConfirm(accountId); }}>
        <p className="text-xs text-muted-foreground">{t('content.duplicate.hint')}</p>
        {targets.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t('content.new.noAccounts')}</p>
        ) : (
          <SearchSelect
            className="w-full"
            value={accountId}
            onChange={setAccountId}
            ariaLabel={t('content.filter.account')}
            options={accountOptions(targets)}
          />
        )}
        <DialogFooter>
          <Button type="button" size="sm" variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" size="sm" variant="primary" disabled={!accountId || pending}>{t('content.duplicate.confirm')}</Button>
        </DialogFooter>
      </DialogBody>
    </Dialog>
  );
}
