/**
 * One brand in a side panel (plan 2026-11-30-001, U1): the card writers
 * follow, the accounts it posts from and its rubrics.
 *
 * The card is edited as a whole and saved with the version it was read at
 * (cardDraft.ts): a refetch never overwrites unsaved edits, a newer version
 * shows as a notice offering to reload, and a save against the old one is
 * refused with a 409 the panel puts in words. Accounts and rubrics save one
 * field at a time. What the reader may do comes from the API
 * (`access`), decided by the same rule its writes apply; a guest of the
 * brand's project gets no card at all.
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Archive, ArchiveRestore, ExternalLink, Megaphone, Plus, Trash2 } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import { useT } from '../../lib/i18n';
import {
  useContentBrand, useContentNetworks,
  type ContentAccount, type ContentBrand, type ContentBrandFact, type ContentRubric,
} from '../../lib/queries';
import { Badge, Button, IconButton, Input, Skeleton, Switch, Textarea, cn } from '../ui';
import { SearchSelect } from '../SearchSelect';
import { ConfirmDialog, SidePanel, toast } from '../overlays';
import { BrandDot, ChipInput, NetworkIcon, useBrandProjects } from './shared';
import { ChannelConnect, canConnect } from './ChannelConnect';
import { fill } from './i18n';
import { AssistantHere } from '../assistant/AssistantContext';
import { changesOf, followServer, isDirty, isStale, startDraft, type Draft, type DraftState } from './cardDraft';

export const CONTENT_LANGUAGES = ['uk', 'en', 'pl', 'de', 'es'] as const;

export function BrandPanel({ brandId, onClose }: { brandId: string | null; onClose: () => void }) {
  const t = useT();
  const q = useContentBrand(brandId);
  const b = q.data;
  return (
    <SidePanel
      open={!!brandId}
      onClose={onClose}
      width={720}
      icon={b ? <BrandDot color={b.color} size={14} /> : <Megaphone size={16} />}
      title={b?.name ?? t('content.card')}
      subtitle={b ? `${b.project.key} · ${b.project.name}` : undefined}
    >
      {b && <AssistantHere layer="panel" page={{ entityType: 'content_brand', entityId: b.id, label: b.name }} />}
      {q.isLoading ? (
        <div className="space-y-3">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-10 w-full" />)}</div>
      ) : !b ? (
        <p className="text-sm text-muted-foreground">{t('content.notFound')}</p>
      ) : (
        <BrandBody key={b.id} brand={b} onDeleted={onClose} />
      )}
    </SidePanel>
  );
}

function BrandBody({ brand: b, onDeleted }: { brand: ContentBrand; onDeleted: () => void }) {
  const t = useT();
  return (
    <div className="space-y-8">
      {!b.access.edit && <p className="rounded-md bg-muted/60 px-3 py-2 text-xs text-muted-foreground">{t('content.readOnly')}</p>}
      {b.card ? <CardEditor brand={b} /> : <p className="text-sm text-muted-foreground">{t('content.guestNote')}</p>}
      <AccountsSection brand={b} />
      {b.rubrics && <RubricsSection brand={b} rubrics={b.rubrics} />}
      {b.access.admin && <DeleteSection brand={b} onDeleted={onDeleted} />}
    </div>
  );
}

function Section({ title, hint, actions, children }: { title: string; hint?: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <section>
      <div className="mb-3 flex flex-wrap items-end justify-between gap-x-3 gap-y-1">
        <div className="min-w-0 flex-1 basis-64">
          <h3 className="text-[13px] font-semibold">{title}</h3>
          {hint && <p className="mt-0.5 text-xs text-muted-foreground">{hint}</p>}
        </div>
        {actions}
      </div>
      {children}
    </section>
  );
}

function Labelled({ label, hint, children, className }: { label: string; hint?: string; children: ReactNode; className?: string }) {
  return (
    <div className={className}>
      <div className="mb-1 text-xs font-medium text-muted-foreground">{label}</div>
      {children}
      {hint && <p className="mt-1 text-[11px] text-faint">{hint}</p>}
    </div>
  );
}

function useRefreshBrand(id: string) {
  const qc = useQueryClient();
  return () => {
    qc.invalidateQueries({ queryKey: ['content-brand', id] });
    qc.invalidateQueries({ queryKey: ['content-brands'] });
  };
}

function CardEditor({ brand: b }: { brand: ContentBrand }) {
  const t = useT();
  const refresh = useRefreshBrand(b.id);
  const qc = useQueryClient();
  const edit = b.access.edit;
  const [state, setState] = useState<DraftState>(() => startDraft(b));
  // The server's brand: a clean draft follows it, a dirty one stays (cardDraft.ts).
  useEffect(() => { setState((s) => followServer(s, b)); }, [b]);
  const { base, draft } = state;
  const stale = isStale(state, b);

  const changes = useMemo(() => changesOf(base, draft), [base, draft]);
  const dirty = isDirty(state);
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setState((s) => ({ ...s, draft: { ...s.draft, [k]: v } }));
  const reload = () => setState(startDraft(b));
  // Moving a brand takes admin on the project it goes to as well.
  const moveTargets = useBrandProjects('admin').projects;

  const save = useMutation({
    mutationFn: () => api.patch<ContentBrand>(`/content/brands/${b.id}`, { ...changes, version: base.version }),
    onSuccess: (next) => {
      setState(startDraft(next));
      qc.setQueryData(['content-brand', b.id], next);
      qc.invalidateQueries({ queryKey: ['content-brands'] });
      toast(t('content.saved'));
    },
    onError: (e) => {
      if (e instanceof ApiError && e.status === 409) {
        toast.error(t('content.conflict'));
        refresh();
      } else toast.error(e instanceof ApiError ? e.message : t('content.saveFailed'));
    },
  });

  const setFact = (i: number, patch: Partial<ContentBrandFact>) =>
    set('facts', draft.facts.map((f, j) => (j === i ? { ...f, ...patch } : f)));
  const langs = CONTENT_LANGUAGES.includes(draft.language as (typeof CONTENT_LANGUAGES)[number])
    ? CONTENT_LANGUAGES : [...CONTENT_LANGUAGES, draft.language];

  return (
    <Section title={t('content.card')} hint={t('content.cardHint')}>
      <div className="space-y-4">
        {stale && (
          <div role="status" className="flex items-center justify-between gap-3 rounded-md border border-warning/40 bg-warning/5 px-3 py-2 text-xs">
            <span>{t('content.newerVersion')}</span>
            <Button size="xs" variant="outline" onClick={reload}>{t('content.reload')}</Button>
          </div>
        )}
        <div className="grid grid-cols-[1fr_auto_auto] gap-3">
          <Labelled label={t('content.name')}>
            <Input value={draft.name} onChange={(e) => set('name', e.target.value)} disabled={!edit} maxLength={120} />
          </Labelled>
          <Labelled label={t('content.color')}>
            <input
              type="color"
              value={draft.color}
              onChange={(e) => set('color', e.target.value)}
              disabled={!edit}
              aria-label={t('content.color')}
              className="h-8 w-12 cursor-pointer rounded-md border border-input bg-transparent p-0.5 disabled:cursor-default"
            />
          </Labelled>
          <Labelled label={t('content.language')}>
            <SearchSelect
              className="w-36"
              value={draft.language}
              onChange={(v) => set('language', v)}
              disabled={!edit}
              ariaLabel={t('content.language')}
              options={langs.map((l) => ({ value: l, label: t(`content.lang.${l}`, l) }))}
            />
          </Labelled>
        </div>
        {b.access.admin && (
          <Labelled label={t('content.project')} hint={t('content.moveHint')}>
            <SearchSelect
              className="w-full"
              value={draft.projectId}
              onChange={(v) => set('projectId', v)}
              ariaLabel={t('content.project')}
              options={[
                ...(!moveTargets.some((p) => p.id === draft.projectId) ? [{ value: draft.projectId, label: b.project.name, hint: b.project.key }] : []),
                ...moveTargets.map((p) => ({ value: p.id, label: p.name, hint: p.key ?? undefined })),
              ]}
            />
          </Labelled>
        )}
        <Labelled label={t('content.positioning')} hint={t('content.positioningHint')}>
          <Textarea rows={2} value={draft.positioning} onChange={(e) => set('positioning', e.target.value)} disabled={!edit} maxLength={5000} />
        </Labelled>
        <div className="grid grid-cols-2 gap-3">
          <Labelled label={t('content.audience')}>
            <Textarea rows={3} value={draft.audience} onChange={(e) => set('audience', e.target.value)} disabled={!edit} maxLength={5000} />
          </Labelled>
          <Labelled label={t('content.tone')}>
            <Textarea rows={3} value={draft.tone} onChange={(e) => set('tone', e.target.value)} disabled={!edit} maxLength={5000} />
          </Labelled>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <Labelled label={t('content.bannedTopics')}>
            <ChipInput value={draft.bannedTopics} onChange={(v) => set('bannedTopics', v)} disabled={!edit} ariaLabel={t('content.bannedTopics')} placeholder={t('content.chipPlaceholder')} />
          </Labelled>
          <Labelled label={t('content.bannedWords')}>
            <ChipInput value={draft.bannedWords} onChange={(v) => set('bannedWords', v)} disabled={!edit} ariaLabel={t('content.bannedWords')} placeholder={t('content.chipPlaceholder')} />
          </Labelled>
          <Labelled label={t('content.bannedSymbols')} hint={t('content.bannedSymbolsHint')}>
            <ChipInput value={draft.bannedSymbols} onChange={(v) => set('bannedSymbols', v)} disabled={!edit} ariaLabel={t('content.bannedSymbols')} placeholder={t('content.chipPlaceholder')} mono />
          </Labelled>
          <Labelled label={t('content.neverMention')}>
            <ChipInput value={draft.neverMention} onChange={(v) => set('neverMention', v)} disabled={!edit} ariaLabel={t('content.neverMention')} placeholder={t('content.chipPlaceholder')} />
          </Labelled>
        </div>
        <Labelled label={t('content.numberRules')} hint={t('content.numberRulesHint')}>
          <Textarea rows={2} value={draft.numberRules} onChange={(e) => set('numberRules', e.target.value)} disabled={!edit} maxLength={5000} />
        </Labelled>

        <Labelled label={t('content.facts')} hint={t('content.factsHint')}>
          <div className="space-y-2">
            {draft.facts.length === 0 && <p className="text-xs text-faint">{t('content.noFacts')}</p>}
            {draft.facts.map((f, i) => (
              <div key={f.id ?? `new-${i}`} className="rounded-md border border-border p-2">
                <div className="flex items-start gap-2">
                  <Textarea
                    rows={1}
                    value={f.text}
                    onChange={(e) => setFact(i, { text: e.target.value })}
                    disabled={!edit}
                    placeholder={t('content.factText')}
                    aria-label={t('content.factText')}
                    maxLength={1000}
                    className="min-h-8 flex-1"
                  />
                  {edit && (
                    <IconButton size="sm" aria-label={t('content.removeFact')} onClick={() => set('facts', draft.facts.filter((_, j) => j !== i))}>
                      <Trash2 size={13} />
                    </IconButton>
                  )}
                </div>
                <div className="mt-2 flex items-center gap-3">
                  {edit ? (
                    <Input
                      value={f.sourceUrl ?? ''}
                      onChange={(e) => setFact(i, { sourceUrl: e.target.value })}
                      placeholder={t('content.factSource')}
                      aria-label={t('content.factSource')}
                      type="url"
                      className="h-7 flex-1 text-xs"
                    />
                  ) : f.sourceUrl ? (
                    <a href={f.sourceUrl} target="_blank" rel="noreferrer" className="flex min-w-0 flex-1 items-center gap-1 truncate text-xs text-primary hover:underline">
                      <ExternalLink size={11} /> <span className="truncate">{f.sourceUrl}</span>
                    </a>
                  ) : <span className="flex-1" />}
                  <label className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                    <Switch checked={f.confirmed} onChange={(v) => setFact(i, { confirmed: v })} disabled={!edit} label={t('content.factConfirmed')} />
                    <span className={cn(f.confirmed ? 'text-success' : 'text-warning')}>
                      {f.confirmed ? t('content.factConfirmed') : t('content.factUnconfirmed')}
                    </span>
                  </label>
                </div>
              </div>
            ))}
            {edit && (
              <Button size="xs" variant="outline" onClick={() => set('facts', [...draft.facts, { text: '', sourceUrl: null, confirmed: false }])}>
                <Plus size={12} /> {t('content.addFact')}
              </Button>
            )}
          </div>
        </Labelled>

        {/* Only while there is something to save, as on a publication's card: an idle
            bar would float over the accounts below as the panel scrolls. */}
        {edit && dirty && (
          <div className="sticky bottom-0 z-10 -mx-5 flex items-center justify-between gap-3 border-t border-border bg-elevated px-5 py-2.5">
            <span className="text-xs text-muted-foreground">{t('content.unsaved')}</span>
            <span className="flex shrink-0 gap-2">
              <Button size="sm" variant="ghost" disabled={save.isPending} onClick={reload}>{t('content.revert')}</Button>
              <Button size="sm" variant="primary" disabled={save.isPending || !draft.name.trim()} onClick={() => save.mutate()}>{t('common.save')}</Button>
            </span>
          </div>
        )}
      </div>
    </Section>
  );
}

function AccountsSection({ brand: b }: { brand: ContentBrand }) {
  const t = useT();
  const refresh = useRefreshBrand(b.id);
  const networks = useContentNetworks();
  const edit = b.access.edit;
  const [networkId, setNetworkId] = useState('');
  const [handle, setHandle] = useState('');
  const [url, setUrl] = useState('');
  const [kind, setKind] = useState<'page' | 'personal'>('page');
  const onError = (e: unknown) => toast.error(e instanceof ApiError ? e.message : t('content.saveFailed'));
  const live = networks.data ?? [];
  const chosen = networkId || live[0]?.id || '';

  const add = useMutation({
    mutationFn: () => api.post(`/content/brands/${b.id}/accounts`, { networkId: chosen, handle: handle.trim(), url: url.trim() || null, kind }),
    onSuccess: () => { setHandle(''); setUrl(''); refresh(); },
    onError,
  });
  const patch = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Record<string, unknown> }) => api.patch(`/content/accounts/${id}`, body),
    onSuccess: refresh,
    onError: (e) => { onError(e); refresh(); },
  });
  return (
    <Section title={t('content.accounts')} hint={t('content.accountsHint')}>
      {b.accounts.length === 0 && !edit ? (
        <p className="text-xs text-faint">{t('content.noAccounts')}</p>
      ) : (
        <div className="divide-y divide-border rounded-lg border border-border">
          {/* Column names once, over rows that line up under them; a phone stacks each row instead. */}
          <div className={cn(ACCOUNT_ROW, 'hidden py-1.5 text-[11px] font-medium text-faint sm:flex')} aria-hidden>
            <span className="w-28 shrink-0">{t('content.col.network')}</span>
            <span className="w-40 shrink-0">{t('content.handle')}</span>
            <span className="min-w-0 flex-1">{t('content.url')}</span>
            <span className="w-28 shrink-0">{t('content.col.kind')}</span>
            {edit && <span className="w-14 shrink-0" />}
          </div>
          {b.accounts.length === 0 && <p className="px-3 py-2.5 text-xs text-faint">{t('content.noAccounts')}</p>}
          {b.accounts.map((a) => (
            <div key={a.id}>
              <AccountRow account={a} edit={edit} onPatch={(body) => patch.mutate({ id: a.id, body })} />
              {canConnect(a) && <ChannelConnect account={a} edit={edit} onChanged={refresh} />}
            </div>
          ))}
          {edit && (
            <form
              className={cn(ACCOUNT_ROW, 'bg-muted/30')}
              aria-label={t('content.addAccountHint')}
              onSubmit={(e) => { e.preventDefault(); if (chosen && handle.trim()) add.mutate(); }}
            >
              <SearchSelect
                className="w-28 shrink-0 max-sm:flex-1"
                triggerClassName="h-7 text-xs"
                width={180}
                value={chosen}
                onChange={setNetworkId}
                ariaLabel={t('content.network')}
                options={live.map((n) => ({ value: n.id, label: n.name, icon: <NetworkIcon kind={n.kind} size={14} /> }))}
              />
              {/* On a phone both text fields take lines of their own, under the pickers. */}
              <Input value={handle} onChange={(e) => setHandle(e.target.value)} placeholder={t('content.handle')} aria-label={t('content.handle')} className="order-last h-7 w-full sm:order-none sm:w-40" maxLength={200} />
              <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder={t('content.url')} aria-label={t('content.url')} type="url" className={cn(URL_FIELD, 'h-7 text-xs')} />
              <SearchSelect
                className="w-24 shrink-0 sm:w-28"
                triggerClassName="h-7 text-xs"
                width={140}
                value={kind}
                onChange={(v) => setKind(v as 'page' | 'personal')}
                ariaLabel={t('content.accountKind')}
                options={[{ value: 'page', label: t('content.kind.page') }, { value: 'personal', label: t('content.kind.personal') }]}
              />
              <Button type="submit" size="xs" variant="outline" className="w-14 shrink-0 justify-center" aria-label={t('content.addAccount')} disabled={!chosen || !handle.trim() || add.isPending}>
                <Plus size={12} /> {t('content.add')}
              </Button>
            </form>
          )}
        </div>
      )}
    </Section>
  );
}

/*
 * An account row: one line from sm up, under the column names; on a phone the
 * network and the handle share the first line and the link takes the second.
 */
const ACCOUNT_ROW = 'flex flex-wrap items-center gap-2 px-3 py-2 sm:flex-nowrap';
const HANDLE_FIELD = 'min-w-0 flex-1 sm:w-40 sm:flex-none';
const URL_FIELD = 'order-last w-full sm:order-none sm:w-auto sm:min-w-0 sm:flex-1';

function AccountRow({ account: a, edit, onPatch }: { account: ContentAccount; edit: boolean; onPatch: (body: Record<string, unknown>) => void }) {
  const t = useT();
  const [handle, setHandle] = useState(a.handle);
  const [url, setUrl] = useState(a.url ?? '');
  useEffect(() => { setHandle(a.handle); setUrl(a.url ?? ''); }, [a.handle, a.url]);
  return (
    <div className={cn(ACCOUNT_ROW, a.archived && 'opacity-60')}>
      <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground sm:w-28" title={a.network.name}>
        <NetworkIcon kind={a.network.kind} size={14} />
        <span className="hidden truncate sm:inline">{a.network.name}</span>
      </span>
      {edit ? (
        <>
          <Input value={handle} onChange={(e) => setHandle(e.target.value)} onBlur={() => handle.trim() && handle !== a.handle && onPatch({ handle: handle.trim() })} aria-label={t('content.handle')} className={cn(HANDLE_FIELD, 'h-7')} />
          <Input value={url} onChange={(e) => setUrl(e.target.value)} onBlur={() => url !== (a.url ?? '') && onPatch({ url: url.trim() || null })} placeholder={t('content.url')} aria-label={t('content.url')} type="url" className={cn(URL_FIELD, 'h-7 text-xs')} />
          <SearchSelect
            className="w-24 shrink-0 sm:w-28"
            triggerClassName="h-7 text-xs"
            width={140}
            value={a.kind}
            onChange={(v) => onPatch({ kind: v })}
            ariaLabel={t('content.accountKind')}
            options={[{ value: 'page', label: t('content.kind.page') }, { value: 'personal', label: t('content.kind.personal') }]}
          />
          <span className="flex shrink-0 justify-end sm:w-14">
            <IconButton size="sm" aria-label={a.archived ? t('content.restore') : t('content.archive')} title={a.archived ? t('content.restore') : t('content.archive')} onClick={() => onPatch({ archived: !a.archived })}>
              {a.archived ? <ArchiveRestore size={13} /> : <Archive size={13} />}
            </IconButton>
          </span>
        </>
      ) : (
        <>
          <span className="min-w-0 flex-1 truncate text-[13px] font-medium sm:w-40 sm:flex-none">{a.handle}</span>
          <span className="order-last w-full min-w-0 truncate text-xs sm:order-none sm:w-auto sm:flex-1">
            {a.url
              ? <a href={a.url} target="_blank" rel="noreferrer" className="inline-flex max-w-full items-center gap-1 text-primary hover:underline"><ExternalLink size={11} className="shrink-0" /><span className="truncate">{a.url}</span></a>
              : <span className="text-faint">–</span>}
          </span>
          <span className="flex w-28 shrink-0 items-center gap-1.5">
            <Badge className="bg-muted text-muted-foreground">{t(`content.kind.${a.kind}`, a.kind)}</Badge>
            {a.archived && <Badge className="bg-muted text-faint">{t('content.archived')}</Badge>}
          </span>
        </>
      )}
    </div>
  );
}

function RubricsSection({ brand: b, rubrics }: { brand: ContentBrand; rubrics: ContentRubric[] }) {
  const t = useT();
  const refresh = useRefreshBrand(b.id);
  const edit = b.access.edit;
  const [name, setName] = useState('');
  const [target, setTarget] = useState('');
  const onError = (e: unknown) => toast.error(e instanceof ApiError ? e.message : t('content.saveFailed'));
  const sum = rubrics.filter((r) => !r.archived).reduce((s, r) => s + (r.targetShare ?? 0), 0);

  const add = useMutation({
    mutationFn: () => api.post(`/content/brands/${b.id}/rubrics`, { name: name.trim(), targetShare: target === '' ? null : Number(target) }),
    onSuccess: () => { setName(''); setTarget(''); refresh(); },
    onError,
  });
  const patch = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Record<string, unknown> }) => api.patch(`/content/rubrics/${id}`, body),
    onSuccess: refresh,
    onError: (e) => { onError(e); refresh(); },
  });

  return (
    <Section
      title={t('content.rubrics')}
      hint={t('content.rubricsHint')}
      actions={rubrics.length > 0 && (
        <span className={cn('shrink-0 text-xs tabular-nums', sum === 100 ? 'text-muted-foreground' : 'text-warning')}>
          {fill(t('content.targetSum'), { n: sum })}
        </span>
      )}
    >
      {rubrics.length === 0 && !edit ? (
        <p className="text-xs text-faint">{t('content.noRubrics')}</p>
      ) : (
        <div className="divide-y divide-border rounded-lg border border-border">
          <div className={cn(RUBRIC_ROW, 'py-1.5 text-[11px] font-medium text-faint')} aria-hidden>
            <span className="w-7 shrink-0" />
            <span className="min-w-0 flex-1">{t('content.rubricName')}</span>
            <span className="w-20 shrink-0 sm:w-24">{t('content.col.target')}</span>
            {edit && <span className="w-6 shrink-0 sm:w-14" />}
          </div>
          {rubrics.length === 0 && <p className="px-3 py-2.5 text-xs text-faint">{t('content.noRubrics')}</p>}
          {rubrics.map((r) => <RubricRow key={r.id} rubric={r} edit={edit} onPatch={(body) => patch.mutate({ id: r.id, body })} />)}
          {edit && (
            <form
              className={cn(RUBRIC_ROW, 'bg-muted/30')}
              aria-label={t('content.newRubric')}
              onSubmit={(e) => { e.preventDefault(); if (name.trim()) add.mutate(); }}
            >
              <span className="grid w-7 shrink-0 place-items-center text-faint" aria-hidden><Plus size={14} /></span>
              <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={t('content.rubricName')} aria-label={t('content.rubricName')} className="h-7 min-w-0 flex-1" maxLength={120} />
              <span className="flex w-20 shrink-0 items-center gap-1.5 sm:w-24">
                <Input value={target} onChange={(e) => setTarget(e.target.value)} placeholder="–" aria-label={t('content.targetShare')} type="number" min={0} max={100} className="h-7 w-14 text-right tabular-nums sm:w-16" />
                <span className="text-xs text-faint">%</span>
              </span>
              <Button type="submit" size="xs" variant="outline" className="w-14 shrink-0 justify-center" aria-label={t('content.addRubric')} disabled={!name.trim() || add.isPending}>
                <Plus size={12} /> {t('content.add')}
              </Button>
            </form>
          )}
        </div>
      )}
    </Section>
  );
}

const RUBRIC_ROW = 'flex items-center gap-2 px-3 py-2';

function RubricRow({ rubric: r, edit, onPatch }: { rubric: ContentRubric; edit: boolean; onPatch: (body: Record<string, unknown>) => void }) {
  const t = useT();
  const [name, setName] = useState(r.name);
  const [target, setTarget] = useState(r.targetShare == null ? '' : String(r.targetShare));
  useEffect(() => { setName(r.name); setTarget(r.targetShare == null ? '' : String(r.targetShare)); }, [r.name, r.targetShare]);
  const commitTarget = () => {
    const next = target === '' ? null : Math.max(0, Math.min(100, Math.round(Number(target))));
    if (next !== r.targetShare && (next === null || Number.isFinite(next))) onPatch({ targetShare: next });
  };
  return (
    <div className={cn(RUBRIC_ROW, r.archived && 'opacity-60')}>
      {edit ? (
        <>
          <input type="color" value={r.color} onChange={(e) => onPatch({ color: e.target.value })} aria-label={t('content.color')} className="h-6 w-7 shrink-0 cursor-pointer rounded border border-input bg-transparent p-0.5" />
          <Input value={name} onChange={(e) => setName(e.target.value)} onBlur={() => name.trim() && name !== r.name && onPatch({ name: name.trim() })} aria-label={t('content.rubricName')} className="h-7 min-w-0 flex-1" />
          <span className="flex w-20 shrink-0 items-center gap-1.5 sm:w-24">
            <Input value={target} onChange={(e) => setTarget(e.target.value)} onBlur={commitTarget} placeholder="–" aria-label={t('content.targetShare')} type="number" min={0} max={100} className="h-7 w-14 text-right tabular-nums sm:w-16" />
            <span className="text-xs text-faint">%</span>
          </span>
          <span className="flex shrink-0 justify-end sm:w-14">
            <IconButton size="sm" aria-label={r.archived ? t('content.restore') : t('content.archive')} title={r.archived ? t('content.restore') : t('content.archive')} onClick={() => onPatch({ archived: !r.archived })}>
              {r.archived ? <ArchiveRestore size={13} /> : <Archive size={13} />}
            </IconButton>
          </span>
        </>
      ) : (
        <>
          <span className="grid w-7 shrink-0 place-items-center"><BrandDot color={r.color} size={8} /></span>
          <span className="min-w-0 flex-1 truncate text-[13px]">{r.name}</span>
          {r.archived && <Badge className="bg-muted text-faint">{t('content.archived')}</Badge>}
          <span className="w-20 shrink-0 text-xs tabular-nums text-muted-foreground sm:w-24">{r.targetShare == null ? '–' : `${r.targetShare}%`}</span>
        </>
      )}
    </div>
  );
}

function DeleteSection({ brand: b, onDeleted }: { brand: ContentBrand; onDeleted: () => void }) {
  const t = useT();
  const qc = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const del = useMutation({
    mutationFn: () => api.del(`/content/brands/${b.id}`),
    onSuccess: () => {
      setConfirming(false);
      qc.invalidateQueries({ queryKey: ['content-brands'] });
      qc.removeQueries({ queryKey: ['content-brand', b.id] });
      toast(t('content.deleted'));
      onDeleted();
    },
    onError: (e) => { setConfirming(false); toast.error(e instanceof ApiError ? e.message : t('content.saveFailed')); },
  });
  return (
    // As a project's danger zone: last, apart, and saying what goes before the button does it.
    <section>
      <h3 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-destructive">{t('content.dangerZone')}</h3>
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/30 px-4 py-3">
        <div className="min-w-0 flex-1 basis-56">
          <p className="text-[13px] font-medium">{t('content.deleteBrand')}</p>
          <p className="mt-0.5 text-xs text-muted-foreground">{t('content.deleteBrandHint')}</p>
        </div>
        <Button size="sm" variant="destructive" onClick={() => setConfirming(true)}><Trash2 size={13} /> {t('content.deleteBrand')}</Button>
      </div>
      <ConfirmDialog
        open={confirming}
        onClose={() => setConfirming(false)}
        onConfirm={() => del.mutate()}
        title={t('content.deleteBrand')}
        body={t('content.deleteConfirm')}
        confirmLabel={t('common.delete')}
        danger
        pending={del.isPending}
      />
    </section>
  );
}
