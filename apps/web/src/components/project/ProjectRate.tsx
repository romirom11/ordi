/**
 * The hourly rates of a project: its default, and people whose own rate wins
 * over it. A rate is copied onto each entry when time is logged, so a change
 * applies from then on; hours logged before there was a rate have none, and
 * are priced only when someone says so here.
 */
import { useEffect, useRef, useState } from 'react';
import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Trash2 } from 'lucide-react';
import { api, ApiError, qs } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { currencyOptions, WORKSPACE_CURRENCIES } from '../../lib/currency';
import { useT, extendDict } from '../../lib/i18n';
import { activeUsers, byName, useUsersLookup } from '../../lib/queries';
import { useHasTeammates } from '../../lib/solo';
import { fmtBillableHours } from '../finance/hours';
import { QueryFeedback } from '../QueryFeedback';
import { Avatar, Button, IconButton, Input, Select, Skeleton, fmtMoney } from '../ui';
import { DropdownMenu, MenuItem, toast } from '../overlays';

extendDict({
  en: {
    'projects.hourlyRates': 'Hourly rates',
    'projects.hourlyRatesHint': 'What an hour here is billed at. A change applies to time logged from now on: hours already logged keep their rate.',
    'projects.hourlyRateDefault': 'Project rate',
    'projects.hourlyRateDefaultHint': 'For everyone without a rate of their own',
    'projects.hourlyRateNone': 'Not set',
    'projects.hourlyRateOf': 'Hourly rate: {name}',
    'projects.hourlyRateAdd': 'Rate for a person',
    'projects.hourlyRateRemove': 'Remove the rate: {name}',
    'projects.unratedHours': '{h} not billed yet have no rate.',
    'projects.unratedPart': 'The rates here cover {h} of them.',
    'projects.unratedUseOne': 'Use {rate} for {h}',
    'projects.unratedUseAll': 'Use these rates for {h}',
    'projects.unratedSetFirst': 'Set a rate, and you can use it for them.',
    'projects.unratedDone': 'Rate set for {h}',
  },
  uk: {
    'projects.hourlyRates': 'Погодинні ставки',
    'projects.hourlyRatesHint': 'За скільки виставляється година в цьому проєкті. Зміна діє для часу, записаного відтепер: уже записані години зберігають свою ставку.',
    'projects.hourlyRateDefault': 'Ставка проєкту',
    'projects.hourlyRateDefaultHint': 'Для всіх, хто не має власної ставки',
    'projects.hourlyRateNone': 'Немає',
    'projects.hourlyRateOf': 'Погодинна ставка: {name}',
    'projects.hourlyRateAdd': 'Ставка для людини',
    'projects.hourlyRateRemove': 'Прибрати ставку: {name}',
    'projects.unratedHours': 'Без ставки: {h}, ще не виставлені в рахунок.',
    'projects.unratedPart': 'Ставки звідси покривають {h} з них.',
    'projects.unratedUseOne': 'Застосувати {rate} до {h}',
    'projects.unratedUseAll': 'Застосувати ці ставки до {h}',
    'projects.unratedSetFirst': 'Вкажіть ставку, і її можна буде застосувати до них.',
    'projects.unratedDone': 'Ставку застосовано до {h}',
  },
});

export interface ProjectRate { id: string; projectId: string; userId: string | null; userName: string | null; userAvatar: string | null; hourlyRate: string; currency: string }
interface UnratedHours { hours: number; pricedHours: number; rates: { hourlyRate: number; currency: string }[] }
interface ProjectRates { data: ProjectRate[]; unrated: UnratedHours }

const ratesKey = (projectId: string | null | undefined) => ['project-rates', projectId];

export function useProjectRates(projectId: string | null | undefined, enabled = true) {
  return useQuery({
    queryKey: ratesKey(projectId),
    queryFn: () => api.get<ProjectRates>(`/time/rates${qs({ projectId: projectId! })}`),
    enabled: enabled && !!projectId,
    retry: false,
  });
}

/** A change of a rate, or of the hours priced by it: every view that shows either reads again. */
function useRateMutation<V>(projectId: string, mutationFn: (v: V) => Promise<unknown>) {
  const t = useT();
  const qc = useQueryClient();
  return useMutation({
    mutationKey: ratesKey(projectId),
    mutationFn,
    onError: (e) => toast.error(e instanceof ApiError ? e.message : t('common.saveFailed')),
    onSettled: () => {
      for (const queryKey of [ratesKey(projectId), ['project-budget', projectId], ['projects-without-rate'], ['bill-hours'], ['timeReport']]) void qc.invalidateQueries({ queryKey });
    },
  });
}

/** What the rates of this project are offered in: the client's currency, which is what its invoices are in, else the workspace's. */
export function useRateCurrency(companyId?: string | null): { suggested: string; options: (current: string) => string[] } {
  const can = useCan();
  const wsQ = useQuery<{ defaultCurrency?: string }>({
    queryKey: ['workspace-settings'],
    queryFn: () => api.get<{ defaultCurrency?: string }>('/settings/workspace').catch(() => ({})),
    staleTime: 5 * 60_000,
  });
  const clientQ = useQuery<{ defaultCurrency?: string }>({
    queryKey: ['company', companyId],
    queryFn: () => api.get<{ defaultCurrency?: string }>(`/companies/${companyId}`),
    enabled: !!companyId && can('crm.read'),
    retry: false,
  });
  const client = companyId ? clientQ.data?.defaultCurrency : undefined;
  return {
    suggested: client ?? wsQ.data?.defaultCurrency ?? 'USD',
    options: (current) => (client ? [...new Set([current, client])] : currencyOptions(current, WORKSPACE_CURRENCIES)),
  };
}

/** Amount and currency; saved when the field loses focus or the currency changes. Emptied, the rate is removed. */
function RateField({ projectId, companyId, userId, rate, disabled, label, autoFocus, onLeftEmpty }: {
  projectId: string; companyId?: string | null; userId: string | null; rate?: ProjectRate; disabled: boolean; label: string;
  autoFocus?: boolean;
  /** Left without an amount, with no rate to go back to. */
  onLeftEmpty?: () => void;
}) {
  const t = useT();
  const { suggested, options } = useRateCurrency(companyId);
  const inputRef = useRef<HTMLInputElement>(null);
  const savedAmount = rate ? String(Number(rate.hourlyRate)) : '';
  const [amount, setAmount] = useState(savedAmount);
  // Picked before a rate exists: kept here until there is a row to store it in.
  const [picked, setPicked] = useState<string | null>(null);
  const currency = picked ?? rate?.currency ?? suggested;
  useEffect(() => { setAmount(savedAmount); }, [savedAmount]);

  const save = useRateMutation(projectId, async (next: { amount: string; currency: string }) => {
    if (next.amount !== '') return api.post('/time/rates', { projectId, userId, hourlyRate: Number(next.amount), currency: next.currency });
    if (rate) return api.del(`/time/rates/${rate.id}`);
  });
  const submit = (next: { amount: string; currency: string }) => save.mutate(next, {
    onSuccess: () => { setPicked(null); toast(t('common.saved')); },
    onError: () => { setAmount(savedAmount); setPicked(null); },
  });

  const commit = () => {
    // A half-typed number ("1e") reads as empty: it is a slip, not a clear.
    if (inputRef.current?.validity.badInput) { inputRef.current.value = savedAmount; setAmount(savedAmount); return; }
    const next = amount.trim();
    if (next === savedAmount) return;
    if (next !== '' && !(Number(next) >= 0)) { setAmount(savedAmount); return; }
    submit({ amount: next, currency });
  };

  return (
    <div
      className="flex shrink-0 gap-2"
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget) && !rate && !amount.trim() && !save.isPending) onLeftEmpty?.(); }}
    >
      <Input
        ref={inputRef}
        type="number"
        min={0}
        step="0.01"
        inputMode="decimal"
        aria-label={label}
        value={amount}
        autoFocus={autoFocus}
        disabled={disabled || save.isPending}
        placeholder={t('projects.hourlyRateNone')}
        className="w-24 sm:w-28"
        onChange={(e) => setAmount(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); (e.target as HTMLInputElement).blur(); } }}
      />
      <Select
        aria-label={`${t('common.currency')}. ${label}`}
        value={currency}
        disabled={disabled || save.isPending}
        className="w-20 shrink-0"
        onChange={(e) => {
          setPicked(e.target.value);
          if (rate) submit({ amount: savedAmount, currency: e.target.value });
        }}
      >
        {options(currency).map((c) => <option key={c} value={c}>{c}</option>)}
      </Select>
    </div>
  );
}

/** Hours logged before there was a rate: how many, and the step that prices them. */
function UnratedNotice({ projectId, unrated, canEdit }: { projectId: string; unrated: UnratedHours; canEdit: boolean }) {
  const t = useT();
  // A rate being saved changes what the button would apply: it waits.
  const busy = useIsMutating({ mutationKey: ratesKey(projectId) }) > 0;
  const apply = useRateMutation(projectId, () => api.post<{ hours: number }>('/time/rates/apply', { projectId }));
  if (!unrated.hours) return null;
  const priced = fmtBillableHours(unrated.pricedHours);
  const [only] = unrated.rates;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-border bg-warning/10 px-3 py-2.5 text-xs">
      <p className="min-w-0 flex-1 basis-48">
        {t('projects.unratedHours').replace('{h}', fmtBillableHours(unrated.hours))}{' '}
        {!unrated.pricedHours ? canEdit && t('projects.unratedSetFirst')
          : unrated.pricedHours < unrated.hours && t('projects.unratedPart').replace('{h}', priced)}
      </p>
      {canEdit && only && (
        <Button
          type="button" size="xs" variant="outline" disabled={busy}
          onClick={() => apply.mutate(undefined, { onSuccess: (r) => toast(t('projects.unratedDone').replace('{h}', fmtBillableHours((r as { hours: number }).hours))) })}
        >
          {(unrated.rates.length === 1
            ? t('projects.unratedUseOne').replace('{rate}', fmtMoney(only.hourlyRate, only.currency))
            : t('projects.unratedUseAll')).replace('{h}', priced)}
        </Button>
      )}
    </div>
  );
}

/** The rates as a list to edit. For whoever may read them; `isAdmin` is the project role the API asks for on a change. */
export function ProjectRatesList({ projectId, companyId, isAdmin }: { projectId: string; companyId?: string | null; isAdmin: boolean }) {
  const t = useT();
  const can = useCan();
  const canEdit = isAdmin && (can('time.manage') || can('finance.settings'));
  const ratesQ = useProjectRates(projectId);
  const users = useUsersLookup().data;
  const teammates = useHasTeammates();
  const [adding, setAdding] = useState<string | null>(null);
  // Saved: the row is the rate's own now, and removing it later must not bring the empty one back.
  const added = !!adding && !!ratesQ.data?.data.some((r) => r.userId === adding);
  useEffect(() => { if (added) setAdding(null); }, [added]);

  if (ratesQ.isLoading) return <Skeleton className="h-24" />;
  if (!ratesQ.data) return <QueryFeedback pending={ratesQ.isFetching} onRetry={() => void ratesQ.refetch()} />;

  const { data: rates, unrated } = ratesQ.data;
  const personal = byName(rates.filter((r) => r.userId).map((r) => ({ ...r, name: r.userName ?? r.userId! })));
  const rated = new Set(personal.map((r) => r.userId));
  const addable = byName(activeUsers(users).filter((u) => !rated.has(u.id)));
  const draft = addable.find((u) => u.id === adding);
  const people: { id: string; name: string; avatar?: string | null; rate?: ProjectRate }[] = [
    ...personal.map((r) => ({ id: r.userId!, name: r.name, avatar: r.userAvatar, rate: r })),
    ...(draft ? [{ id: draft.id, name: draft.name, avatar: draft.avatar }] : []),
  ];
  const field = { projectId, companyId, disabled: !canEdit };

  return (
    <div className="overflow-hidden rounded-lg border border-border bg-card">
      <div className="flex items-center justify-between gap-3 px-3 py-2.5">
        <div className="min-w-0">
          <p className="text-[13px] font-medium">{t('projects.hourlyRateDefault')}</p>
          {(teammates || people.length > 0) && <p className="text-xs text-muted-foreground">{t('projects.hourlyRateDefaultHint')}</p>}
        </div>
        <RateField {...field} userId={null} rate={rates.find((r) => !r.userId)} label={t('projects.hourlyRateDefault')} />
      </div>
      {people.map((p) => (
        <div key={p.id} className="flex items-center gap-2 border-t border-border px-3 py-2">
          <Avatar name={p.name} src={p.avatar} size={22} className="shrink-0 text-[9px] max-sm:hidden" />
          <span className="min-w-0 flex-1 truncate text-[13px]" title={p.name}>{p.name}</span>
          <RateField
            {...field} userId={p.id} rate={p.rate} label={t('projects.hourlyRateOf').replace('{name}', p.name)}
            autoFocus={!p.rate} onLeftEmpty={() => setAdding(null)}
          />
          {canEdit && p.rate && <RemoveRate projectId={projectId} rate={p.rate} name={p.name} />}
        </div>
      ))}
      {canEdit && (teammates || people.length > 0) && addable.length > 0 && (
        <div className="border-t border-border px-3 py-2">
          <DropdownMenu width={220} trigger={<Button type="button" size="xs" variant="ghost"><Plus size={13} /> {t('projects.hourlyRateAdd')}</Button>}>
            {addable.map((u) => (
              <MenuItem key={u.id} icon={<Avatar name={u.name} src={u.avatar} size={18} />} onSelect={() => setAdding(u.id)}>{u.name}</MenuItem>
            ))}
          </DropdownMenu>
        </div>
      )}
      <UnratedNotice projectId={projectId} unrated={unrated} canEdit={canEdit} />
    </div>
  );
}

function RemoveRate({ projectId, rate, name }: { projectId: string; rate: ProjectRate; name: string }) {
  const t = useT();
  const remove = useRateMutation(projectId, () => api.del(`/time/rates/${rate.id}`));
  const label = t('projects.hourlyRateRemove').replace('{name}', name);
  return (
    <IconButton
      type="button" size="sm" title={label} aria-label={label} disabled={remove.isPending}
      onClick={() => remove.mutate(undefined, { onSuccess: () => toast(t('common.saved')) })}
    >
      <Trash2 size={14} />
    </IconButton>
  );
}
