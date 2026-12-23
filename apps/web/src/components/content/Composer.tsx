/**
 * Writing a new publication (plan 2026-12-24-004, U1): the cursor starts in
 * the text, and everything else already has a value a person can see and
 * change – the account used last, tomorrow at the usual hour, the rubric
 * furthest under its target. The rest is folded (ItemDetails.tsx).
 *
 * Nothing is saved until the person says so. Text typed and not saved is
 * kept in this browser for a week, so closing the composer by mistake loses nothing.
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

function readUnsent(userId: string): { body: string }[] | null {
  try {
    const v = JSON.parse(localStorage.getItem(unsentKey(userId)) ?? 'null') as { parts?: unknown; at?: unknown } | null;
    if (!v || !Array.isArray(v.parts) || typeof v.at !== 'number' || Date.now() - v.at > UNSENT_MS) return null;
    const parts = v.parts.filter((x): x is string => typeof x === 'string').map((body) => ({ body }));
    return parts.some((p) => p.body.trim()) ? parts : null;
  } catch {
    return null;
  }
}

function writeUnsent(userId: string, parts: { body: string }[]): void {
  try {
    if (parts.some((p) => p.body.trim())) localStorage.setItem(unsentKey(userId), JSON.stringify({ parts: parts.map((p) => p.body), at: Date.now() }));
    else localStorage.removeItem(unsentKey(userId));
  } catch { /* storage unavailable: the text lives as long as the page */ }
}

const EMPTY: Omit<ItemDraft, 'accountId' | 'timezone' | 'publishAt' | 'rubricId' | 'parts'> = {
  type: 'post', topic: '', mediaNote: '', blocker: '', sources: [], targetUrl: '', assigneeId: '',
};

/** What POST /content/items takes of a draft. */
function createBody(d: ItemDraft): Record<string, unknown> {
  const parts = [...d.parts];
  while (parts.length && !parts[parts.length - 1]!.body.trim()) parts.pop();
  return {
    accountId: d.accountId, type: d.type, publishAt: d.publishAt, timezone: d.timezone, topic: d.topic.trim(), parts,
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
      ...EMPTY, accountId: '', timezone: '', publishAt: null, rubricId: '',
      parts: unsent ?? [{ body: '' }], type: typeForParts('post', unsent?.length ?? 1),
    };
  });
  const [restored, setRestored] = useState(() => readUnsent(me) !== null);
  // The person chose the rubric (or no rubric) themselves: the default no longer follows the brand.
  const [rubricPicked, setRubricPicked] = useState(false);
  const set = (patch: Partial<ItemDraft>) => setDraft((d) => ({ ...d, ...patch }));

  // Defaults are filled in as the composer opens, over nothing the person already chose.
  const wasOpen = useRef(false);
  useEffect(() => {
    if (open && !wasOpen.current && (accounts.length === 0 || !workspaceTz)) return; // still loading
    if (open && !wasOpen.current) {
      const last = readLastUsed();
      const has = (id: string | null | undefined): id is string => !!id && accounts.some((a) => a.account.id === id);
      setDraft((d) => {
        const accountId = has(preferred) ? preferred : has(d.accountId) ? d.accountId : has(last.accountId) ? last.accountId : accounts[0]!.account.id;
        const timezone = d.timezone || workspaceTz!;
        // A time that passed while the composer was closed is no default.
        const publishAt = d.publishAt && new Date(d.publishAt) > new Date() ? d.publishAt : defaultPublishAt(timezone, last);
        return { ...d, accountId, timezone, publishAt };
      });
    }
    wasOpen.current = open;
  }, [open, accounts.length, workspaceTz]); // eslint-disable-line react-hooks/exhaustive-deps

  const chosen = accounts.find((a) => a.account.id === draft.accountId);
  const brand = chosen?.brand;
  const network = chosen?.account.network;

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
  const setParts = (parts: { body: string }[]) => {
    writeUnsent(me, parts);
    setDraft((d) => ({ ...d, parts, type: typeForParts(d.type, parts.length) }));
  };
  const reset = () => {
    writeUnsent(me, []);
    setRestored(false);
    setRubricPicked(false);
    setDraft((d) => ({ ...EMPTY, accountId: d.accountId, timezone: workspaceTz ?? d.timezone, publishAt: defaultPublishAt(workspaceTz ?? d.timezone, readLastUsed()), rubricId: '', parts: [{ body: '' }] }));
  };

  const create = useMutation({
    mutationFn: async (review: boolean) => {
      const made = await api.post<ContentItem>('/content/items', createBody(draft));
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
      rememberLastUsed({ accountId: item.account.id, ...clockOf(item.publishAt, item.timezone) });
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

  const written = draft.parts.some((p) => p.body.trim());
  const ready = !!brand && reviewGaps(draft, hasLiveRubrics(brand)).length === 0;
  const busy = create.isPending;

  return (
    <Dialog open={open} onClose={onClose} title={t('content.new.title')} width={640}>
      {accounts.length === 0 || !network ? (
        <DialogBody>
          <p className="text-xs text-muted-foreground">{accounts.length === 0 ? t('content.new.noAccounts') : t('common.loading')}</p>
        </DialogBody>
      ) : (
        <DialogBody space="loose" onSubmit={(e) => { e.preventDefault(); if (written && !busy) create.mutate(false); }}>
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
            options={accountOptions(accounts)}
          />
          <PartsEditor
            parts={draft.parts}
            onChange={setParts}
            editable={!busy}
            multi={draft.type === 'post' || MULTI_PART_TYPES.includes(draft.type)}
            network={network}
            warnings={warnings}
            autoFocus
            minRows={6}
            placeholder={t('content.compose.write')}
          />
          <Field label={t('content.compose.goesOut')} className="sm:max-w-xs">
            <DateTimeField
              clearable
              aria-label={t('content.item.publishAt')}
              value={toZonedInput(draft.publishAt, draft.timezone)}
              onChange={(v) => set({ publishAt: fromZonedInput(v, draft.timezone) })}
              disabled={busy}
            />
          </Field>
          <ItemDetails
            draft={draft}
            onChange={(patch) => { if ('rubricId' in patch) setRubricPicked(true); set(patch); }}
            brand={brand}
            editable={!busy}
            // The defaults fill it: a gap here is one the person just made, with the fold open.
            autoOpen={false}
          />
          {written && !ready && <ReviewGaps draft={draft} brand={brand} />}
          <DialogFooter>
            <Button type="button" size="sm" variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
            <Button type="submit" size="sm" variant="outline" disabled={!written || busy}>{t('content.compose.saveDraft')}</Button>
            <Button type="button" size="sm" variant="primary" disabled={!ready || busy} onClick={() => create.mutate(true)}>{t('content.action.submit')}</Button>
          </DialogFooter>
        </DialogBody>
      )}
    </Dialog>
  );
}
