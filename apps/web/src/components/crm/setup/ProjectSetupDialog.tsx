/**
 * "Set up the project" of a won deal (plan 2026-12-24-005, U1): everything the
 * deal and its accepted quote already say, filled in and editable, created in
 * one step. A field follows the draft until the person changes it, so another
 * quote chosen here refills the rest and never touches what they wrote.
 */
import { useId, useRef, useState, type ReactNode } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { markdownToDoc, projectPath, type MeResponse } from '@ordi/shared';
import { api, ApiError } from '../../../lib/api';
import { useCan } from '../../../lib/auth';
import { currencyOptions } from '../../../lib/currency';
import { refreshFinance } from '../../../lib/financeCache';
import { useT } from '../../../lib/i18n';
import { activeUsers, byName, useUsersLookup } from '../../../lib/queries';
import { useNavigate } from '../../../lib/router';
import { useHasTeammates, useSolo } from '../../../lib/solo';
import { DateField } from '../../DatePicker';
import { Dialog, DialogBody, DialogFooter, toast } from '../../overlays';
import { QueryFeedback } from '../../QueryFeedback';
import { docIsEmpty } from '../../richtext/RichText';
import { SearchSelect } from '../../SearchSelect';
import { Avatar, Button, Checkbox, Input, SegmentedControl, Select, Skeleton, Spinner, cn, fmtMoney } from '../../ui';
import { Brief } from './Brief';
import './i18n';

interface DraftQuote {
  id: string; number: string; currency: string; amount: number; forDeal: boolean;
  lines: { title: string; description: string; quantity: number }[];
}
interface Draft {
  existing: null;
  companyId: string; companyName: string | null;
  name: string; key: string; projectTypeId: string | null; templates: { id: string; name: string }[];
  leadId: string | null; startDate: string | null; targetDate: string | null;
  budget: { amount: number; currency: string } | null;
  /** Both only for someone who may see money. */
  quoteId?: string | null; quotes?: DraftQuote[];
  brief: string;
  /** The quote asked for was taken meanwhile; this is the draft without one. */
  quoteGone?: boolean;
}
type DraftView = Draft | { existing: { project: { id: string; name: string } | null } };
interface ProjectType { id: string; name: string }

/** What the person changed; everything else is the draft's. */
interface Edits {
  name?: string; key?: string; hours?: string; period?: 'total' | 'month';
  /** One edit, so another quote never puts its currency on a number they wrote. */
  money?: { amount: string; currency: string };
  leadId?: string | null; startDate?: string | null; targetDate?: string | null;
  typeId?: string; templateId?: string; visibility?: 'private' | 'workspace';
  linesAs?: 'milestones' | 'tasks' | 'none';
  /** Lines left out, by quote and place. */
  skipped?: ReadonlySet<string>;
  brief?: unknown;
}

export function ProjectSetupDialog({ dealId, open, onClose }: { dealId: string; open: boolean; onClose: () => void }) {
  const t = useT();
  return (
    <Dialog open={open} onClose={onClose} title={t('dealProject.title')} width={640} initialFocus="close">
      {open && <Setup dealId={dealId} onClose={onClose} />}
    </Dialog>
  );
}

function Setup({ dealId, onClose }: { dealId: string; onClose: () => void }) {
  const t = useT();
  const navigate = useNavigate();
  /** undefined: the draft's own choice. */
  const [quoteChoice, setQuoteChoice] = useState<string | undefined>();
  const draft = useQuery({
    queryKey: ['project-draft', dealId, quoteChoice ?? ''],
    queryFn: async (): Promise<DraftView> => {
      const read = (choice?: string) => api.get<DraftView>(`/deals/${dealId}/project-draft${choice ? `?quoteId=${choice}` : ''}`);
      try { return await read(quoteChoice); } catch (e) {
        if (codeOf(e) !== 'quote_taken') throw e;
        const without = await read('none');
        return without.existing ? without : { ...without, quoteGone: true };
      }
    },
    placeholderData: keepPreviousData,
    // What it opened with stays put while the person fills it in; a refused creation reads it again.
    staleTime: Infinity, gcTime: 0, refetchOnWindowFocus: false,
  });
  // A failed read of another choice leaves the form, and what was typed into it, as it is.
  const last = useRef<DraftView | undefined>(undefined);
  if (draft.data) last.current = draft.data;
  const d = last.current;
  if (!d && draft.isPending) {
    return <DialogBody space="loose">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-9" />)}<Skeleton className="h-32" /></DialogBody>;
  }
  if (!d) return <DialogBody><QueryFeedback pending={draft.isFetching} onRetry={() => void draft.refetch()} /></DialogBody>;
  const choose = (choice: string) => { if (choice === quoteChoice) void draft.refetch(); else setQuoteChoice(choice); };
  if (d.existing) {
    const { project } = d.existing;
    return (
      <DialogBody>
        <p className="text-[13px]">{t(project ? 'dealProject.exists' : 'dealProject.existsClosed')}</p>
        <DialogFooter>
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>{t('common.close')}</Button>
          {project && <Button type="button" size="sm" onClick={() => { onClose(); navigate(projectPath(project.id)); }}>{t('dealProject.open')}</Button>}
        </DialogFooter>
      </DialogBody>
    );
  }
  return (
    <Form
      dealId={dealId} draft={d} onClose={onClose} filling={draft.isFetching} unread={draft.isError}
      onQuote={choose} onStale={() => void draft.refetch()}
    />
  );
}

const codeOf = (e: unknown) => (e instanceof ApiError ? (e.details as { code?: string } | undefined)?.code : undefined);

function Form({ dealId, draft, filling, unread, onQuote, onStale, onClose }: {
  dealId: string; draft: Draft; filling: boolean; unread: boolean;
  onQuote: (choice: string) => void; onStale: () => void; onClose: () => void;
}) {
  const t = useT();
  const uid = useId();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const teammates = useHasTeammates();
  const solo = useSolo();
  const users = useUsersLookup().data ?? [];
  const types = useQuery<ProjectType[]>({ queryKey: ['project-types'], queryFn: () => api.get<{ data: ProjectType[] }>('/project-types').then((r) => r.data) }).data ?? [];
  const [edits, setEdits] = useState<Edits>({});
  const [error, setError] = useState<string | null>(null);
  // Without it the budget is the deal's own amount, to read and not to change.
  const mayPrice = useCan()('finance.read');
  const set = (patch: Edits) => setEdits((e) => ({ ...e, ...patch }));

  const quotes = draft.quotes ?? [];
  const quote = quotes.find((q) => q.id === draft.quoteId);
  const lines = quote?.lines ?? [];
  const f = {
    name: edits.name ?? draft.name,
    key: edits.key ?? draft.key,
    ...(edits.money ?? { amount: draft.budget ? String(draft.budget.amount) : '', currency: draft.budget?.currency ?? quote?.currency ?? 'USD' }),
    hours: edits.hours ?? '',
    period: edits.period ?? 'total',
    leadId: edits.leadId !== undefined ? edits.leadId : draft.leadId,
    startDate: edits.startDate !== undefined ? edits.startDate : draft.startDate,
    targetDate: edits.targetDate !== undefined ? edits.targetDate : draft.targetDate,
    typeId: edits.typeId ?? draft.projectTypeId ?? types[0]?.id ?? '',
    templateId: edits.templateId ?? '',
    visibility: edits.visibility ?? 'private',
    linesAs: edits.linesAs ?? 'milestones',
  };
  const lineKey = (i: number) => `${quote?.id}:${i}`;
  const picked = lines.filter((_, i) => !edits.skipped?.has(lineKey(i)));
  const lead = f.leadId ? users.find((u) => u.id === f.leadId) : undefined;
  const amount = Number(f.amount) > 0 ? Number(f.amount) : null;
  const hours = Number(f.hours) > 0 ? Number(f.hours) : null;

  const done = (projectId: string) => {
    for (const key of ['deal', 'deals', 'projects', 'suggestions', 'inbox']) qc.invalidateQueries({ queryKey: [key] });
    refreshFinance(qc);
    onClose();
    navigate(projectPath(projectId));
  };

  const create = useMutation({
    mutationFn: async () => {
      const doc = edits.brief ?? (draft.brief ? markdownToDoc(draft.brief) : null);
      return api.post<{ id: string }>('/projects', {
        dealId, name: f.name.trim(), key: f.key, projectTypeId: f.typeId, visibility: f.visibility,
        leadId: f.leadId, startDate: f.startDate, targetDate: f.targetDate,
        ...(f.templateId ? { templateSourceId: f.templateId } : {}),
        ...(doc && !docIsEmpty(doc) ? { description: JSON.stringify(doc) } : {}),
        ...(quote ? { quoteId: quote.id } : {}),
        ...(amount || hours ? { budget: { period: f.period, ...(amount ? { amount, currency: f.currency } : {}), ...(hours ? { hours } : {}) } } : {}),
        ...(f.linesAs === 'milestones' ? { milestones: picked.map((l) => ({ name: l.title })) } : {}),
        ...(f.linesAs === 'tasks' ? { tasks: picked.map((l) => ({ title: l.title })) } : {}),
      });
    },
    onSuccess: ({ id }) => {
      // The project page reads what one may edit from /me, which predates the project.
      qc.setQueryData<MeResponse>(['me'], (m) => (m ? {
        ...m, projectMemberships: [...m.projectMemberships.filter((x) => x.projectId !== id), { projectId: id, role: 'admin', canWriteTasks: true }],
      } : m));
      qc.invalidateQueries({ queryKey: ['me'] });
      done(id);
    },
    onError: (e) => {
      const why = e instanceof ApiError ? e.details as { code?: string; projectId?: string | null } | undefined : undefined;
      if (why?.code === 'deal_has_project') {
        if (why.projectId) { toast.info(t('dealProject.someoneFirst')); done(why.projectId); } else onStale();
        return;
      }
      if (why?.code?.startsWith('quote_')) { setError(t('dealProject.quoteTaken')); onQuote('none'); return; }
      if (why?.code === 'budget_not_of_deal') { setError(t('dealProject.amountChanged')); onStale(); return; }
      setError(e instanceof ApiError ? e.message : t('dealProject.failed'));
    },
  });

  const problem = error ?? (unread ? t('dealProject.loadFailed') : draft.quoteGone ? t('dealProject.quoteTaken') : null);

  const submit = () => {
    setError(null);
    if (!f.name.trim()) { setError(t('dealProject.nameMissing')); return; }
    if (!/^[A-Z]{2,5}$/.test(f.key)) { setError(t('dealProject.keyInvalid')); return; }
    if (!create.isPending) create.mutate();
  };

  return (
    <>
      <DialogBody scroll space="loose" onSubmit={(e) => { e.preventDefault(); submit(); }}>
        {draft.companyName && <p className="-mt-1 text-[13px] text-muted-foreground">{draft.companyName}</p>}
        <div className="flex gap-3">
          <Field label={t('dealProject.name')} htmlFor={`${uid}-name`} className="min-w-0 flex-1">
            <Input id={`${uid}-name`} value={f.name} onChange={(e) => set({ name: e.target.value })} />
          </Field>
          <Field label={t('dealProject.key')} htmlFor={`${uid}-key`} className="w-20 shrink-0">
            <Input id={`${uid}-key`} value={f.key} className="font-mono" onChange={(e) => set({ key: e.target.value.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 5) })} />
          </Field>
        </div>

        {quotes.length > 0 && (
          <Field label={t('dealProject.quote')} htmlFor={`${uid}-quote`}>
            <Select id={`${uid}-quote`} className="w-full" value={quote?.id ?? 'none'} onChange={(e) => { setError(null); onQuote(e.target.value); }}>
              {quotes.map((q) => <option key={q.id} value={q.id}>{q.number} · {fmtMoney(q.amount, q.currency)}</option>)}
              <option value="none">{t('dealProject.noQuote')}</option>
            </Select>
            {!quote && quotes.length > 1 && <p className="mt-1 text-xs text-warning">{t('dealProject.pickQuote')}</p>}
            {quote && !quote.forDeal && <p className="mt-1 text-xs text-muted-foreground">{t('dealProject.quoteOfClient')}</p>}
          </Field>
        )}

        <div className="grid grid-cols-[minmax(0,1fr)_5.5rem] gap-3 sm:grid-cols-[minmax(0,1fr)_5.5rem_11rem]">
          {!mayPrice ? draft.budget && (
            <Field label={t('dealProject.dealAmount')}>
              <p className="flex h-8 items-center text-[13px] tabular-nums">{fmtMoney(draft.budget.amount, draft.budget.currency)}</p>
            </Field>
          ) : <Field label={t('dealProject.budget')} htmlFor={`${uid}-amount`}>
            <div className="flex gap-1.5">
              <Input id={`${uid}-amount`} type="number" inputMode="decimal" min="0" step="0.01" value={f.amount} onChange={(e) => set({ money: { amount: e.target.value, currency: f.currency } })} className="min-w-0 flex-1 tabular-nums" />
              <Select aria-label={t('common.currency')} value={f.currency} onChange={(e) => set({ money: { amount: f.amount, currency: e.target.value } })}>
                {currencyOptions(f.currency).map((c) => <option key={c} value={c}>{c}</option>)}
              </Select>
            </div>
          </Field>}
          <Field label={t('dealProject.hours')} htmlFor={`${uid}-hours`}>
            <Input id={`${uid}-hours`} type="number" inputMode="decimal" min="0" step="0.5" value={f.hours} onChange={(e) => set({ hours: e.target.value })} className="tabular-nums" />
          </Field>
          <Field label={t('dealProject.period')} htmlFor={`${uid}-period`} className="col-span-2 sm:col-span-1">
            <Select id={`${uid}-period`} className="w-full" value={f.period} onChange={(e) => set({ period: e.target.value as 'total' | 'month' })}>
              <option value="total">{t('dealProject.period.total')}</option>
              <option value="month">{t('dealProject.period.month')}</option>
            </Select>
          </Field>
        </div>

        <div className={cn('grid grid-cols-2 gap-3', teammates && 'sm:grid-cols-3')}>
          {teammates && (
            <Field label={t('dealProject.lead')} className="col-span-2 sm:col-span-1">
              <SearchSelect
                className="w-full" triggerClassName="w-full" width={240} value={f.leadId ?? ''} ariaLabel={t('dealProject.lead')} placeholder={lead?.name ?? t('dealProject.noLead')}
                onChange={(id) => set({ leadId: id || null })}
                options={[{ value: '', label: t('dealProject.noLead') }, ...byName(activeUsers(users)).map((u) => ({ value: u.id, label: u.name, icon: <Avatar name={u.name} src={u.avatar} size={18} /> }))]}
              />
            </Field>
          )}
          <Field label={t('dealProject.start')} htmlFor={`${uid}-start`}><DateField id={`${uid}-start`} value={f.startDate} onChange={(v) => set({ startDate: v })} /></Field>
          <Field label={t('dealProject.end')} htmlFor={`${uid}-end`}><DateField id={`${uid}-end`} value={f.targetDate} min={f.startDate} onChange={(v) => set({ targetDate: v })} /></Field>
        </div>

        {lines.length > 0 && (
          <section className={cn(filling && 'opacity-60')}>
            <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-medium text-muted-foreground">{t('dealProject.lines')}</h3>
              <SegmentedControl
                fit value={f.linesAs} onChange={(linesAs) => set({ linesAs })}
                options={(['milestones', 'tasks', 'none'] as const).map((k) => ({ key: k, label: t(`dealProject.lines.${k}`) }))}
              />
            </div>
            {f.linesAs !== 'none' && (
              <ul className="divide-y divide-border rounded-md border border-border">
                {lines.map((l, i) => {
                  const off = !!edits.skipped?.has(lineKey(i));
                  const toggle = () => {
                    const next = new Set(edits.skipped);
                    if (off) next.delete(lineKey(i)); else next.add(lineKey(i));
                    set({ skipped: next });
                  };
                  return (
                    <li key={i} className="flex cursor-pointer items-start gap-2.5 px-3 py-2 text-[13px]" onClick={toggle}>
                      <span className="mt-0.5"><Checkbox checked={!off} onChange={toggle} ariaLabel={l.title} /></span>
                      <span className={cn('min-w-0 flex-1 break-words', off && 'text-faint')}>{l.title}</span>
                      {l.quantity !== 1 && <span className="shrink-0 tabular-nums text-faint">× {l.quantity}</span>}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        )}

        <Brief dealId={dealId} quoteId={draft.quoteId ?? null} assembled={draft.brief} edited={edits.brief ?? null} onChange={(doc) => set({ brief: doc ?? undefined })} />

        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          <Field label={t('dealProject.type')} htmlFor={`${uid}-type`}>
            <Select id={`${uid}-type`} className="w-full" value={f.typeId} onChange={(e) => set({ typeId: e.target.value })}>
              {types.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
            </Select>
          </Field>
          {draft.templates.length > 0 && (
            <Field label={t('dealProject.template')} htmlFor={`${uid}-template`}>
              <Select id={`${uid}-template`} className="w-full" value={f.templateId} onChange={(e) => set({ templateId: e.target.value })}>
                <option value="">{t('dealProject.noTemplate')}</option>
                {draft.templates.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
              </Select>
            </Field>
          )}
          {!solo && (
            <Field label={t('dealProject.access')} htmlFor={`${uid}-access`}>
              <Select id={`${uid}-access`} className="w-full" value={f.visibility} onChange={(e) => set({ visibility: e.target.value as 'private' | 'workspace' })}>
                <option value="private">{t('dealProject.access.private')}</option>
                <option value="workspace">{t('dealProject.access.workspace')}</option>
              </Select>
            </Field>
          )}
        </div>
      </DialogBody>
      <DialogFooter divided start={problem && <p role="alert" className="text-xs text-destructive">{problem}</p>}>
        <Button type="button" variant="ghost" size="sm" onClick={onClose}>{t('common.cancel')}</Button>
        <Button type="button" size="sm" onClick={submit} disabled={create.isPending || filling}>{create.isPending && <Spinner className="h-3.5 w-3.5" />} {t('dealProject.create')}</Button>
      </DialogFooter>
    </>
  );
}

function Field({ label, htmlFor, className, children }: { label: string; htmlFor?: string; className?: string; children: ReactNode }) {
  return (
    <div className={className}>
      <label htmlFor={htmlFor} className="mb-1 block text-xs font-medium text-muted-foreground">{label}</label>
      {children}
    </div>
  );
}
