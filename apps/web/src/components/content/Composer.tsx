/**
 * Writing a new publication (plan 2026-12-24-004, U1): the cursor starts in
 * the text, and everything else already has a value a person can see and
 * change – the account used last, tomorrow at the usual hour, the rubric
 * furthest under its target. The rest is folded (ItemDetails.tsx).
 *
 * It can go out on several accounts of the brand at once (U4): the text
 * written first is everyone's until a version is changed for its own network,
 * and saving creates one linked publication for each.
 *
 * Photos and files are picked here too, and go to every version. They are
 * uploaded as it is saved, before anything is created: a file that does not
 * get in leaves the composer as it was.
 *
 * Nothing is saved until the person says so. Text typed and not saved is
 * kept in this browser for a week, with the account it is for, so closing the composer by mistake loses nothing.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Plus, X } from 'lucide-react';
import { checkContentText } from '@ordi/shared';
import { api, ApiError } from '../../lib/api';
import { useMe } from '../../lib/auth';
import { useT } from '../../lib/i18n';
import { useRubricBalance, useWorkspaceTimeZone, type ContentBrand, type ContentItem } from '../../lib/queries';
import { Button, SegmentedControl, cn } from '../ui';
import { DateTimeField } from '../DatePicker';
import { SearchSelect } from '../SearchSelect';
import { ConfirmDialog, Dialog, DialogBody, DialogFooter, DropdownMenu, MenuItem, toast } from '../overlays';
import { NetworkIcon, accountOptions } from './shared';
import { fill } from './i18n';
import { PartsEditor } from './PartsEditor';
import { WritingHelp } from './WritingHelp';
import { ComposerMedia, useLocalMedia } from './ComposerMedia';
import { attachAll, uploadFailure, uploadToLibrary } from './uploadMedia';
import { Field, ItemDetails, ReviewGaps, hasLiveRubrics } from './ItemDetails';
import { MULTI_PART_TYPES, reviewGaps, typeForParts, type ItemDraft } from './itemDraft';
import { fromZonedInput, toZonedInput } from './schedule';
import { clockOf, defaultPublishAt, defaultRubricId, readLastUsed, rememberLastUsed } from './compose';
import { periodRange } from './balance';
import { NetworkPreview } from './NetworkPreview';
import { alsoBody, hasText, promote, trimParts, typeOfParts, versionParts, type Parts, type Version } from './versions';
import './planI18n';
import './versionsI18n';
import './composeI18n';

/** How long text that was never saved is kept in this browser. */
const UNSENT_MS = 7 * 86_400_000;
/** Per person: a shared computer never shows one person's text to another. */
const unsentKey = (userId: string) => `ordi:content:unsent:${userId}`;

/** The text with the account it was written for: it never moves to another one by itself. */
interface Unsent { parts: Parts; accountId: string; versions: Version[]; /** Names only. */ files: string[] }

const readParts = (v: unknown): Parts | null => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').map((body) => ({ body })) : null);

function readUnsent(userId: string): Unsent | null {
  try {
    const v = JSON.parse(localStorage.getItem(unsentKey(userId)) ?? 'null') as { parts?: unknown; accountId?: unknown; versions?: unknown; files?: unknown; at?: unknown } | null;
    const parts = readParts(v?.parts);
    if (!v || !parts || typeof v.at !== 'number' || Date.now() - v.at > UNSENT_MS) return null;
    const versions = (Array.isArray(v.versions) ? v.versions as { accountId?: unknown; parts?: unknown }[] : [])
      .flatMap((x) => (typeof x?.accountId === 'string' ? [{ accountId: x.accountId, parts: readParts(x.parts) }] : []));
    return anyText(parts, versions) ? { parts, accountId: typeof v.accountId === 'string' ? v.accountId : '', versions, files: Array.isArray(v.files) ? v.files.filter((x): x is string => typeof x === 'string') : [] } : null;
  } catch {
    return null;
  }
}

function writeUnsent(userId: string, { parts, accountId, versions, files }: Unsent): void {
  try {
    if (anyText(parts, versions)) {
      localStorage.setItem(unsentKey(userId), JSON.stringify({
        parts: parts.map((p) => p.body), accountId, versions: versions.map((v) => ({ accountId: v.accountId, parts: v.parts?.map((p) => p.body) ?? null })), files, at: Date.now(),
      }));
    }
    else localStorage.removeItem(unsentKey(userId));
  } catch { /* storage unavailable: the text lives as long as the page */ }
}

const anyText = (parts: Parts, versions: readonly Version[]): boolean => hasText(parts) || versions.some((v) => v.parts && hasText(v.parts));

/** Before an account is chosen the text is only text: no limit, no name. */
const NO_NETWORK = { kind: 'other', name: '', charLimit: null };

const EMPTY: Omit<ItemDraft, 'accountId' | 'timezone' | 'publishAt' | 'rubricId' | 'parts'> = {
  type: 'post', topic: '', mediaNote: '', blocker: '', sources: [], targetUrl: '', assigneeId: '',
};

/** What POST /content/items takes of a draft. */
function createBody(d: ItemDraft, versions: readonly Version[], status: 'idea' | 'draft'): Record<string, unknown> {
  return {
    accountId: d.accountId, type: d.type, status, publishAt: d.publishAt, timezone: d.timezone, topic: d.topic.trim(), parts: trimParts(d.parts),
    ...(versions.length ? { also: alsoBody(versions, d.type) } : {}),
    ...(d.rubricId ? { rubricId: d.rubricId } : {}),
    ...(d.assigneeId ? { assigneeId: d.assigneeId } : {}),
    ...(d.targetUrl.trim() ? { targetUrl: d.targetUrl.trim() } : {}),
    ...(d.mediaNote.trim() ? { mediaNote: d.mediaNote } : {}),
    ...(d.blocker.trim() ? { blocker: d.blocker.trim() } : {}),
    ...(d.sources.length ? { sources: d.sources } : {}),
  };
}

export function Composer({ open, onClose, brands, accountId: preferred, onCreated }: {
  open: boolean;
  onClose: () => void;
  /** Brands the reader writes for, each with an account in use. */
  brands: ContentBrand[];
  /** The account to start on, such as one just added; otherwise the one used last. */
  accountId?: string | null;
  onCreated: (id: string) => void;
}) {
  const t = useT();
  const qc = useQueryClient();
  const me = useMe().user.id;
  const workspaceTz = useWorkspaceTimeZone();
  const accounts = brands.flatMap((b) => b.accounts.filter((a) => !a.archived).map((a) => ({ brand: b, account: a })));
  const [draft, setDraft] = useState<ItemDraft>(() => {
    const unsent = readUnsent(me);
    return {
      ...EMPTY, accountId: unsent?.accountId ?? '', timezone: '', publishAt: null, rubricId: '',
      parts: unsent?.parts ?? [{ body: '' }], type: typeForParts('post', unsent?.parts.length ?? 1),
    };
  });
  const [versions, setVersions] = useState<Version[]>(() => readUnsent(me)?.versions ?? []);
  // The account whose text is on the screen: the first one's unless a version is picked.
  const [tab, setTab] = useState('');
  const [view, setView] = useState<'write' | 'preview'>('write');
  const [removing, setRemoving] = useState<string | null>(null);
  const [restored, setRestored] = useState(() => readUnsent(me) !== null);
  // The person chose the rubric (or no rubric) themselves: the default no longer follows the brand.
  const [rubricPicked, setRubricPicked] = useState(false);
  // The same for the time, which each brand has its own usual hour for.
  const [timePicked, setTimePicked] = useState(false);
  // A new one per publication: a suggestion asked for the last text is not offered to the next.
  const [round, setRound] = useState(0);
  const [startAs, setStartAs] = useState<'idea' | 'draft'>('draft');
  const [files, setFiles] = useState<File[]>([]);
  /** Files that were picked with the text that is back: a browser keeps no files, so they are named to be picked again. */
  const [missingFiles, setMissingFiles] = useState<string[]>(() => readUnsent(me)?.files ?? []);
  const media = useLocalMedia(files);
  /** What of them is in the brand's library already, so saving again after a failure uploads nothing twice. */
  const uploaded = useRef(new WeakMap<File, { brandId: string; versionId: string }>());
  const addFiles = (more: File[]) => { if (more.length && !create.isPending) { setFiles((f) => [...f, ...more]); setMissingFiles([]); } };
  const set = (patch: Partial<ItemDraft>) => setDraft((d) => ({ ...d, ...patch }));

  // Defaults are filled in as the composer opens, over nothing the person already chose.
  const wasOpen = useRef(false);
  useEffect(() => {
    if (open && !wasOpen.current && (accounts.length === 0 || !workspaceTz)) return; // still loading
    if (open && !wasOpen.current) {
      const last = readLastUsed(me);
      const has = (id: string | null | undefined): id is string => !!id && accounts.some((a) => a.account.id === id);
      setDraft((d) => {
        // Text already written stays with its account; when that one is gone, the person says where it goes.
        const accountId = anyText(d.parts, versions) ? (has(d.accountId) ? d.accountId : '')
          : has(preferred) ? preferred : has(d.accountId) ? d.accountId : has(last.accountId) ? last.accountId : accounts[0]!.account.id;
        return { ...d, accountId, timezone: d.timezone || workspaceTz! };
      });
      // A time that passed while the composer was closed is no choice any more.
      if (draft.publishAt && new Date(draft.publishAt) <= new Date()) setTimePicked(false);
    }
    wasOpen.current = open;
  }, [open, accounts.length, workspaceTz]); // eslint-disable-line react-hooks/exhaustive-deps

  const chosen = accounts.find((a) => a.account.id === draft.accountId);
  const brand = chosen?.brand;
  // Versions stay within the brand; one whose account is gone since is left out.
  const others = versions.flatMap((v) => {
    const a = brand?.accounts.find((x) => x.id === v.accountId && !x.archived && x.id !== draft.accountId);
    return a ? [{ ...v, account: a }] : [];
  });
  const shown = others.find((v) => v.accountId === tab);
  const account = shown?.account ?? chosen?.account;
  const network = account?.network;
  const parts = shown ? versionParts(shown, draft.parts) : draft.parts;

  // Tomorrow at the brand's usual hour, until the person sets a time.
  useEffect(() => {
    if (!open || timePicked || !draft.timezone) return;
    set({ publishAt: defaultPublishAt(draft.timezone, brand ? readLastUsed(me).clocks?.[brand.id] : undefined) });
  }, [open, timePicked, brand?.id, draft.timezone]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (open && draft.accountId) writeUnsent(me, { ...draft, versions, files: files.length ? files.map((f) => f.name) : missingFiles });
  }, [open, me, draft.parts, draft.accountId, versions, files, missingFiles]); // eslint-disable-line react-hooks/exhaustive-deps

  const month = useMemo(() => periodRange('month', new Date(), { from: '', to: '' })!, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const balance = useRubricBalance(open && brand && hasLiveRubrics(brand) ? brand.id : null, month.from, month.to);
  useEffect(() => {
    if (!brand) return;
    const ours = brand.rubrics?.some((r) => r.id === draft.rubricId && !r.archived);
    if (rubricPicked && (ours || !draft.rubricId)) return;
    const next = defaultRubricId(brand.rubrics ?? [], balance.data?.brand.id === brand.id ? balance.data.rubrics : undefined);
    if (next !== draft.rubricId) set({ rubricId: next });
  }, [brand, balance.data, rubricPicked]); // eslint-disable-line react-hooks/exhaustive-deps

  const warnings = useMemo(
    () => (brand?.card && network ? checkContentText(parts, network, brand.card) : []),
    [brand?.card, parts, network],
  );
  const needsWork = (p: Parts, n: { name: string; charLimit: number | null }) => !!brand?.card && checkContentText(p, n, brand.card).length > 0;
  const setParts = (next: Parts, type?: ItemDraft['type']) => {
    if (shown) setVersions((vs) => vs.map((v) => (v.accountId === shown.accountId ? { ...v, parts: next } : v)));
    else setDraft((d) => ({ ...d, parts: next, type: type ?? typeForParts(d.type, next.length) }));
  };
  // Undoing a suggestion on a version that followed the first text makes it follow again.
  const followed = useRef(new Set<string>());
  const applySuggestion = (next: Parts, undoneTo?: ItemDraft['type']) => {
    const id = shown?.accountId;
    if (id && undoneTo !== undefined && followed.current.delete(id)) {
      setVersions((vs) => vs.map((v) => (v.accountId === id ? { ...v, parts: null } : v)));
      return;
    }
    if (id && undoneTo === undefined) { if (shown.parts) followed.current.delete(id); else followed.current.add(id); }
    setParts(next, undoneTo);
  };
  const removeVersion = (accountId: string) => {
    setVersions((vs) => vs.filter((v) => v.accountId !== accountId));
    setRemoving(null);
  };
  const reset = () => {
    writeUnsent(me, { parts: [], accountId: '', versions: [], files: [] });
    setVersions([]);
    setTab('');
    setView('write');
    setRestored(false);
    setRubricPicked(false);
    setTimePicked(false);
    setStartAs('draft');
    setFiles([]);
    setMissingFiles([]);
    setRound((n) => n + 1);
    setDraft((d) => ({ ...EMPTY, accountId: d.accountId || accounts[0]?.account.id || '', timezone: workspaceTz ?? d.timezone, publishAt: null, rubricId: '', parts: [{ body: '' }] }));
  };

  const create = useMutation({
    mutationFn: async (review: boolean) => {
      const pins: string[] = [];
      for (const file of files) {
        let was = uploaded.current.get(file);
        if (was?.brandId !== brand!.id) {
          try {
            was = { brandId: brand!.id, versionId: await uploadToLibrary(file, brand!.id) };
          } catch (e) {
            throw new Error(uploadFailure(e, file, t));
          }
          uploaded.current.set(file, was);
        }
        pins.push(was!.versionId);
      }
      const made = await api.post<ContentItem>('/content/items', createBody(draft, others, review ? 'draft' : startAs));
      const all: Pick<ContentItem, 'id' | 'version' | 'account'>[] = [made, ...(made.siblings ?? [])];
      const refused: { handle: string; why: string }[] = [];
      let first = made;
      const unfit = new Set<string>();
      if (pins.length) {
        for (const [n, one] of all.entries()) {
          try {
            all[n] = await attachAll(one, pins);
            if (n === 0) first = all[n] as ContentItem;
          } catch (e) {
            // It exists by now, so it opens as the draft it is; without its files it does not go to review.
            unfit.add(one.id);
            refused.push({ handle: one.account.handle, why: e instanceof ApiError ? e.message : t('content.action.failed') });
          }
        }
      }
      if (review) {
        // Each is reviewed on its own. The text is saved either way: the card opens and says what is missing.
        for (const one of all) {
          if (unfit.has(one.id)) continue;
          try {
            const sent = await api.post<ContentItem>(`/content/items/${one.id}/submit`, { version: one.version });
            if (one.id === made.id) first = sent;
          } catch (e) {
            refused.push({ handle: one.account.handle, why: e instanceof ApiError ? e.message : t('content.action.failed') });
          }
        }
      }
      return { item: first, review, refused, filesLost: unfit.size > 0, count: all.length };
    },
    onSuccess: ({ item, review, refused, filesLost, count }) => {
      rememberLastUsed(me, item.account.id, item.brand.id, clockOf(item.publishAt, item.timezone));
      // With versions the card is read again: it lists them as they stand after the submit.
      if (count === 1 && !refused.length) qc.setQueryData(['content-item', item.id], item);
      qc.invalidateQueries({ queryKey: ['content-items'] });
      qc.invalidateQueries({ queryKey: ['content-rubric-balance'] });
      if (count === 1 && refused.length) toast.error(fill(t(filesLost ? 'content.compose.filesFailed' : 'content.compose.submitFailed'), { why: refused[0]!.why }));
      else if (count === 1) toast(t(review ? 'content.done.submitted' : 'content.new.created'));
      else {
        const done = count - refused.length;
        if (done) toast(fill(t(review ? 'content.versions.submitted' : 'content.versions.created'), { n: done }));
        for (const r of refused) toast.error(fill(t('content.versions.refused'), r));
      }
      reset();
      onCreated(item.id);
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : t('content.action.failed')),
  });

  const written = anyText(draft.parts, others);
  // Each version needs a text of its own to review; the first one's gaps are listed with the rest.
  const missing = others.find((v) => v.parts && !hasText(v.parts));
  // A slot in the plan can be saved with its topic alone and written later.
  const savable = !!brand && (written || !!draft.topic.trim());
  const ready = !!brand && !missing && reviewGaps(draft, brand.rubrics).length === 0;
  const busy = create.isPending;
  const addable = (brand?.accounts ?? []).filter((a) => !a.archived && a.id !== draft.accountId && !others.some((v) => v.accountId === a.id));

  // What is being saved is what was there when it started, so the composer holds still until it is.
  const close = () => { if (!busy) onClose(); };
  return (
    <Dialog open={open} onClose={close} title={t('content.new.title')} width={640}>
      {accounts.length === 0 || !draft.timezone ? (
        <DialogBody>
          <p className="text-xs text-muted-foreground">{accounts.length === 0 ? t('content.new.noAccounts') : t('common.loading')}</p>
        </DialogBody>
      ) : (
        <DialogBody space="loose" onSubmit={(e) => {
          e.preventDefault();
          // Both buttons submit the form, so a date the field refused stops them both.
          const review = (e.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'review';
          if (!busy && (review ? ready : savable)) create.mutate(review);
        }}>
          {restored && written && (
            <p className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
              {t('content.compose.kept')}
              <Button type="button" size="xs" variant="ghost" onClick={reset}>{t('content.compose.clear')}</Button>
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <SearchSelect
              className="w-full sm:w-80"
              value={draft.accountId}
              disabled={busy}
              onChange={(accountId) => {
                const next = promote(accountId, draft.parts, versions);
                setVersions(next.versions);
                set({ accountId, parts: next.parts, type: typeOfParts(draft.type, next.parts.length) });
                setTab('');
              }}
              ariaLabel={t('content.filter.account')}
              placeholder={t('content.compose.pickAccount')}
              // With versions the brand is settled: another one would leave them, and their text, behind.
              options={accountOptions(others.length ? accounts.filter((a) => a.brand.id === brand?.id && !others.some((v) => v.accountId === a.account.id)) : accounts)}
            />
            {brand && addable.length > 0 && (
              <DropdownMenu
                trigger={<Button type="button" size="sm" variant="ghost" disabled={busy} aria-label={t('content.versions.addAria')}><Plus size={13} /> {t('content.versions.add')}</Button>}
              >
                {addable.map((a) => (
                  <MenuItem key={a.id} icon={<NetworkIcon kind={a.network.kind} size={14} />} onSelect={() => { setVersions((vs) => [...vs.filter((v) => v.accountId !== a.id), { accountId: a.id, parts: null }]); setTab(a.id); }}>
                    {a.handle} <span className="text-muted-foreground">{a.network.name}</span>
                  </MenuItem>
                ))}
              </DropdownMenu>
            )}
          </div>
          <div
            className="space-y-2"
            // Text copied from a document brings a picture of itself along: then it is the text that was meant.
            onPaste={(e) => { if (e.clipboardData.types.includes('text/plain')) return; const got = [...e.clipboardData.files]; if (got.length) { e.preventDefault(); addFiles(got); } }}
            onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); }}
            onDrop={(e) => { const got = [...e.dataTransfer.files]; if (got.length) { e.preventDefault(); addFiles(got); } }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              {others.length > 0 && chosen ? (
                <div role="tablist" aria-label={t('content.versions.label')} className="flex min-w-0 flex-wrap gap-1">
                  {[{ account: chosen.account, parts: draft.parts, first: true }, ...others.map((v) => ({ account: v.account, parts: versionParts(v, draft.parts), first: false }))].map(({ account: a, parts: p, first }) => {
                    const active = first ? !shown : shown?.accountId === a.id;
                    const flagged = needsWork(p, a.network);
                    return (
                      <span key={a.id} className={cn('inline-flex items-center rounded-md border text-xs transition-colors duration-150', active ? 'border-primary/60 bg-muted text-foreground' : 'border-border text-muted-foreground hover:text-foreground')}>
                        <button type="button" role="tab" aria-selected={active} onClick={() => setTab(first ? '' : a.id)} className="inline-flex max-w-[11rem] items-center gap-1.5 px-2 py-1">
                          <NetworkIcon kind={a.network.kind} size={12} />
                          <span className="truncate">{a.handle}</span>
                          {flagged && <span className="size-1.5 shrink-0 rounded-full bg-warning"><span className="sr-only">{t('content.versions.needsWork')}</span></span>}
                        </button>
                        {!first && (
                          <button
                            type="button"
                            disabled={busy}
                            aria-label={fill(t('content.versions.remove'), { handle: a.handle })}
                            onClick={() => { const own = versions.find((v) => v.accountId === a.id)?.parts; if (own && hasText(own)) setRemoving(a.id); else removeVersion(a.id); }}
                            className="px-1.5 py-1 text-faint hover:text-foreground"
                          >
                            <X size={11} />
                          </button>
                        )}
                      </span>
                    );
                  })}
                </div>
              ) : <span />}
              {network && (
                <SegmentedControl
                  fit
                  className="ml-auto"
                  value={view}
                  onChange={setView}
                  options={[{ key: 'write', label: t('content.preview.write') }, { key: 'preview', label: t('content.preview.show') }]}
                />
              )}
            </div>
            {view === 'preview' && network && account && brand ? (
              <NetworkPreview parts={parts} network={network} handle={account.handle} color={brand.color} media={media} />
            ) : (
              <PartsEditor
                key={shown?.accountId ?? 'first'}
                parts={parts}
                onChange={setParts}
                editable={!busy}
                multi={draft.type === 'post' || MULTI_PART_TYPES.includes(draft.type)}
                network={network ?? NO_NETWORK}
                warnings={warnings}
                autoFocus
                minRows={6}
                placeholder={t('content.compose.write')}
              />
            )}
            {shown && chosen && (
              <p className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                {shown.parts ? t('content.versions.own') : fill(t('content.versions.follows'), { handle: chosen.account.handle })}
                {shown.parts && (
                  <Button type="button" size="xs" variant="ghost" disabled={busy} onClick={() => setVersions((vs) => vs.map((v) => (v.accountId === shown.accountId ? { ...v, parts: null } : v)))}>
                    {fill(t('content.versions.useMain'), { handle: chosen.account.handle })}
                  </Button>
                )}
              </p>
            )}
          </div>
          {missingFiles.length > 0 && <p role="status" className="text-xs text-warning">{fill(t('content.compose.pickAgain'), { names: missingFiles.join(', ') })}</p>}
          <ComposerMedia media={media} disabled={busy} onAdd={addFiles} onRemove={(n) => setFiles((f) => f.filter((_, i) => i !== n))} />
          {network && account && view === 'write' && (
            <WritingHelp key={`${round}:${account.id}`} disabled={busy} parts={parts} type={draft.type} accountId={account.id} network={network} card={brand?.card} onUse={applySuggestion} />
          )}
          <Field label={t('content.compose.goesOut')} className="sm:max-w-xs">
            <DateTimeField
              clearable
              aria-label={t('content.item.publishAt')}
              value={toZonedInput(draft.publishAt, draft.timezone)}
              onChange={(v) => { setTimePicked(true); set({ publishAt: fromZonedInput(v, draft.timezone) }); }}
              disabled={busy}
            />
          </Field>
          <ItemDetails
            draft={draft}
            onChange={(patch) => { if ('rubricId' in patch) setRubricPicked(true); if ('publishAt' in patch) setTimePicked(true); set(patch); }}
            brand={brand}
            editable={!busy}
            // The defaults fill it: a gap here is one the person just made, with the fold open.
            autoOpen={false}
            startAs={{ value: startAs, onChange: setStartAs }}
          />
          {written && brand && !ready && <ReviewGaps draft={draft} brand={brand} />}
          {missing && <p className="text-xs text-muted-foreground">{fill(t('content.versions.missing'), { handle: missing.account.handle })}</p>}
          <DialogFooter>
            <Button type="button" size="sm" variant="ghost" onClick={close} disabled={busy}>{t('common.cancel')}</Button>
            <Button type="submit" size="sm" variant="outline" disabled={!savable || busy}>{t('content.compose.saveDraft')}</Button>
            <Button type="submit" value="review" size="sm" variant="primary" disabled={!ready || busy}>{t('content.action.submit')}</Button>
          </DialogFooter>
        </DialogBody>
      )}
      <ConfirmDialog
        open={removing !== null}
        onClose={() => setRemoving(null)}
        onConfirm={() => removing && removeVersion(removing)}
        title={t('content.versions.removeTitle')}
        body={fill(t('content.versions.removeBody'), { handle: others.find((v) => v.accountId === removing)?.account.handle ?? '' })}
        confirmLabel={t('content.versions.removeConfirm')}
        danger
      />
    </Dialog>
  );
}
