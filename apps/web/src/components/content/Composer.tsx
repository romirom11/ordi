/**
 * Writing a new publication (plan 2026-12-24-004, U1): the cursor starts in
 * the text, and everything else already has a value a person can see and
 * change – the account used last, tomorrow at the usual hour, the rubric
 * furthest under its target. The rest is folded (ItemDetails.tsx).
 *
 * Nothing is saved until the person says so. Text typed and not saved is
 * kept in this browser for a week, with the account it is for, so closing the composer by mistake loses nothing.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { checkContentText } from '@ordi/shared';
import { api, ApiError } from '../../lib/api';
import { useMe } from '../../lib/auth';
import { useT } from '../../lib/i18n';
import { useRubricBalance, useWorkspaceTimeZone, type ContentBrand, type ContentItem } from '../../lib/queries';
import { Button } from '../ui';
import { DateTimeField } from '../DatePicker';
import { SearchSelect } from '../SearchSelect';
import { Dialog, DialogBody, DialogFooter, toast } from '../overlays';
import { accountOptions } from './shared';
import { fill } from './i18n';
import { PartsEditor } from './PartsEditor';
import { WritingHelp } from './WritingHelp';
import { Field, ItemDetails, ReviewGaps, hasLiveRubrics } from './ItemDetails';
import { MULTI_PART_TYPES, reviewGaps, typeForParts, type ItemDraft } from './itemDraft';
import { fromZonedInput, toZonedInput } from './schedule';
import { clockOf, defaultPublishAt, defaultRubricId, readLastUsed, rememberLastUsed } from './compose';
import { periodRange } from './balance';
import './planI18n';
import './composeI18n';

/** How long text that was never saved is kept in this browser. */
const UNSENT_MS = 7 * 86_400_000;
/** Per person: a shared computer never shows one person's text to another. */
const unsentKey = (userId: string) => `ordi:content:unsent:${userId}`;

/** The text with the account it was written for: it never moves to another one by itself. */
interface Unsent { parts: { body: string }[]; accountId: string }

function readUnsent(userId: string): Unsent | null {
  try {
    const v = JSON.parse(localStorage.getItem(unsentKey(userId)) ?? 'null') as { parts?: unknown; accountId?: unknown; at?: unknown } | null;
    if (!v || !Array.isArray(v.parts) || typeof v.at !== 'number' || Date.now() - v.at > UNSENT_MS) return null;
    const parts = v.parts.filter((x): x is string => typeof x === 'string').map((body) => ({ body }));
    return hasText(parts) ? { parts, accountId: typeof v.accountId === 'string' ? v.accountId : '' } : null;
  } catch {
    return null;
  }
}

function writeUnsent(userId: string, { parts, accountId }: Unsent): void {
  try {
    if (hasText(parts)) localStorage.setItem(unsentKey(userId), JSON.stringify({ parts: parts.map((p) => p.body), accountId, at: Date.now() }));
    else localStorage.removeItem(unsentKey(userId));
  } catch { /* storage unavailable: the text lives as long as the page */ }
}

const hasText = (parts: { body: string }[]): boolean => parts.some((p) => p.body.trim());

/** Before an account is chosen the text is only text: no limit, no name. */
const NO_NETWORK = { kind: 'other', name: '', charLimit: null };

const EMPTY: Omit<ItemDraft, 'accountId' | 'timezone' | 'publishAt' | 'rubricId' | 'parts'> = {
  type: 'post', topic: '', mediaNote: '', blocker: '', sources: [], targetUrl: '', assigneeId: '',
};

/** What POST /content/items takes of a draft. */
function createBody(d: ItemDraft, status: 'idea' | 'draft'): Record<string, unknown> {
  const parts = [...d.parts];
  while (parts.length && !parts[parts.length - 1]!.body.trim()) parts.pop();
  return {
    accountId: d.accountId, type: d.type, status, publishAt: d.publishAt, timezone: d.timezone, topic: d.topic.trim(), parts,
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
  const [restored, setRestored] = useState(() => readUnsent(me) !== null);
  // The person chose the rubric (or no rubric) themselves: the default no longer follows the brand.
  const [rubricPicked, setRubricPicked] = useState(false);
  // The same for the time, which each brand has its own usual hour for.
  const [timePicked, setTimePicked] = useState(false);
  // A new one per publication: a suggestion asked for the last text is not offered to the next.
  const [round, setRound] = useState(0);
  const [startAs, setStartAs] = useState<'idea' | 'draft'>('draft');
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
        const accountId = hasText(d.parts) ? (has(d.accountId) ? d.accountId : '')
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
  const network = chosen?.account.network;

  // Tomorrow at the brand's usual hour, until the person sets a time.
  useEffect(() => {
    if (!open || timePicked || !draft.timezone) return;
    set({ publishAt: defaultPublishAt(draft.timezone, brand ? readLastUsed(me).clocks?.[brand.id] : undefined) });
  }, [open, timePicked, brand?.id, draft.timezone]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (open && draft.accountId) writeUnsent(me, draft);
  }, [open, me, draft.parts, draft.accountId]); // eslint-disable-line react-hooks/exhaustive-deps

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
    () => (brand?.card && network ? checkContentText(draft.parts, network, brand.card) : []),
    [brand?.card, draft.parts, network],
  );
  const setParts = (parts: { body: string }[], type?: ItemDraft['type']) => {
    setDraft((d) => ({ ...d, parts, type: type ?? typeForParts(d.type, parts.length) }));
  };
  const reset = () => {
    writeUnsent(me, { parts: [], accountId: '' });
    setRestored(false);
    setRubricPicked(false);
    setTimePicked(false);
    setStartAs('draft');
    setRound((n) => n + 1);
    setDraft((d) => ({ ...EMPTY, accountId: d.accountId || accounts[0]?.account.id || '', timezone: workspaceTz ?? d.timezone, publishAt: null, rubricId: '', parts: [{ body: '' }] }));
  };

  const create = useMutation({
    mutationFn: async (review: boolean) => {
      const made = await api.post<ContentItem>('/content/items', createBody(draft, review ? 'draft' : startAs));
      if (!review) return { item: made, review, refused: null as string | null };
      try {
        const sent = await api.post<ContentItem>(`/content/items/${made.id}/submit`, { version: made.version });
        return { item: sent, review, refused: null };
      } catch (e) {
        // The text is saved either way: the card opens on it and says what is missing.
        return { item: made, review, refused: e instanceof ApiError ? e.message : t('content.action.failed') };
      }
    },
    onSuccess: ({ item, review, refused }) => {
      rememberLastUsed(me, item.account.id, item.brand.id, clockOf(item.publishAt, item.timezone));
      qc.setQueryData(['content-item', item.id], item);
      qc.invalidateQueries({ queryKey: ['content-items'] });
      qc.invalidateQueries({ queryKey: ['content-rubric-balance'] });
      if (refused) toast.error(fill(t('content.compose.submitFailed'), { why: refused }));
      else toast(t(review ? 'content.done.submitted' : 'content.new.created'));
      reset();
      onCreated(item.id);
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : t('content.action.failed')),
  });

  const written = hasText(draft.parts);
  // A slot in the plan can be saved with its topic alone and written later.
  const savable = !!brand && (written || !!draft.topic.trim());
  const ready = !!brand && reviewGaps(draft, brand.rubrics).length === 0;
  const busy = create.isPending;

  return (
    <Dialog open={open} onClose={onClose} title={t('content.new.title')} width={640}>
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
          <SearchSelect
            className="w-full sm:w-80"
            value={draft.accountId}
            onChange={(accountId) => set({ accountId })}
            ariaLabel={t('content.filter.account')}
            placeholder={t('content.compose.pickAccount')}
            options={accountOptions(accounts)}
          />
          <PartsEditor
            parts={draft.parts}
            onChange={setParts}
            editable={!busy}
            multi={draft.type === 'post' || MULTI_PART_TYPES.includes(draft.type)}
            network={network ?? NO_NETWORK}
            warnings={warnings}
            autoFocus
            minRows={6}
            placeholder={t('content.compose.write')}
          />
          {network && (
            <WritingHelp key={`${round}:${draft.accountId}`} disabled={busy} parts={draft.parts} type={draft.type} accountId={draft.accountId} network={network} card={brand?.card} onUse={setParts} />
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
          <DialogFooter>
            <Button type="button" size="sm" variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
            <Button type="submit" size="sm" variant="outline" disabled={!savable || busy}>{t('content.compose.saveDraft')}</Button>
            <Button type="submit" value="review" size="sm" variant="primary" disabled={!ready || busy}>{t('content.action.submit')}</Button>
          </DialogFooter>
        </DialogBody>
      )}
    </Dialog>
  );
}
