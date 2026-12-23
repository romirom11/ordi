/**
 * The project's default hourly rate: what an hour logged here is billed at.
 * It is copied onto each entry when time is logged, so a change applies from
 * then on. A rate set for one person (over the API) wins over it.
 */
import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, qs } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { currencyOptions, WORKSPACE_CURRENCIES } from '../../lib/currency';
import { useT, extendDict } from '../../lib/i18n';
import { Input, Select } from '../ui';
import { toast } from '../overlays';

extendDict({
  en: {
    'projects.hourlyRate': 'Hourly rate',
    'projects.hourlyRateHint': 'What an hour here is billed at. Applies to time logged from now on: hours already logged keep their rate.',
    'projects.hourlyRateNone': 'Not set',
  },
  uk: {
    'projects.hourlyRate': 'Погодинна ставка',
    'projects.hourlyRateHint': 'За скільки виставляється година в цьому проєкті. Діє для часу, записаного відтепер: уже записані години зберігають свою ставку.',
    'projects.hourlyRateNone': 'Не вказано',
  },
});

export interface ProjectRate { id: string; projectId: string; userId: string | null; hourlyRate: string; currency: string }

export function useProjectRates(projectId: string | null | undefined, enabled = true) {
  return useQuery({
    queryKey: ['project-rates', projectId],
    queryFn: () => api.get<{ data: ProjectRate[] }>(`/time/rates${qs({ projectId: projectId! })}`).then((r) => r.data),
    enabled: enabled && !!projectId,
    retry: false,
  });
}

/**
 * Amount and currency; saved when the field loses focus or the currency
 * changes. A client project offers the client's currency, which is what its
 * invoices are in.
 */
export function ProjectRateField({ projectId, companyId, isAdmin, label }: {
  projectId: string; companyId?: string | null; isAdmin: boolean; label: string;
}) {
  const t = useT();
  const can = useCan();
  const qc = useQueryClient();
  const canEdit = isAdmin && (can('time.manage') || can('finance.settings'));
  const ratesQ = useProjectRates(projectId);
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
  const clientCurrency = companyId ? clientQ.data?.defaultCurrency : undefined;
  const inputRef = useRef<HTMLInputElement>(null);
  const rate = ratesQ.data?.find((r) => !r.userId);
  const savedAmount = rate ? String(Number(rate.hourlyRate)) : '';
  const [amount, setAmount] = useState('');
  // Picked before a rate exists: kept here until there is a row to store it in.
  const [picked, setPicked] = useState<string | null>(null);
  const currency = picked ?? rate?.currency ?? clientCurrency ?? wsQ.data?.defaultCurrency ?? 'USD';
  useEffect(() => { setAmount(savedAmount); }, [savedAmount]);

  const save = useMutation({
    mutationFn: async (next: { amount: string; currency: string }) => {
      if (next.amount === '') {
        if (rate) await api.del(`/time/rates/${rate.id}`);
        return;
      }
      await api.post('/time/rates', { projectId, hourlyRate: Number(next.amount), currency: next.currency });
    },
    onSuccess: () => { setPicked(null); toast(t('common.saved')); },
    onError: (e) => {
      setAmount(savedAmount);
      setPicked(null);
      toast.error(e instanceof ApiError ? e.message : t('common.saveFailed'));
    },
    onSettled: () => qc.invalidateQueries({ queryKey: ['project-rates', projectId] }),
  });

  const commit = () => {
    // A half-typed number ("1e") reads as empty: it is a slip, not a clear.
    if (inputRef.current?.validity.badInput) { inputRef.current.value = savedAmount; setAmount(savedAmount); return; }
    const next = amount.trim();
    if (next === savedAmount) return;
    if (next !== '' && !(Number(next) >= 0)) { setAmount(savedAmount); return; }
    save.mutate({ amount: next, currency });
  };

  return (
    <div className="flex gap-2">
      <Input
        ref={inputRef}
        type="number"
        min={0}
        step="0.01"
        inputMode="decimal"
        aria-label={label}
        value={amount}
        disabled={!canEdit || ratesQ.isLoading || save.isPending}
        placeholder={t('projects.hourlyRateNone')}
        onChange={(e) => setAmount(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
      />
      <Select
        aria-label={t('common.currency')}
        value={currency}
        disabled={!canEdit || ratesQ.isLoading || save.isPending}
        className="w-24 shrink-0"
        onChange={(e) => {
          setPicked(e.target.value);
          if (rate) save.mutate({ amount: savedAmount, currency: e.target.value });
        }}
      >
        {(clientCurrency ? [...new Set([currency, clientCurrency])] : currencyOptions(currency, WORKSPACE_CURRENCIES)).map((c) => <option key={c} value={c}>{c}</option>)}
      </Select>
    </div>
  );
}
