/**
 * Settings → Agents → Assistant (plan 2026-11-28-001, R24, R25, AE11): on or
 * off, the monthly limit per person, and this month's usage by person, next
 * to the credential whose plan the assistant spends. Turns are what a
 * subscription is limited by, cost what an API key is.
 */
import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Sparkles } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import { useT, extendDict } from '../../lib/i18n';
import { Button, Input, Skeleton, Switch } from '../ui';
import { toast } from '../overlays';
import { Field, RowList, SubHead } from './primitives';

extendDict({
  en: {
    'assistantCard.title': 'Assistant',
    'assistantCard.desc': 'People ask the ordi assistant to do their work in ordi, with their own access. Every turn spends the Claude access above.',
    'assistantCard.enabled': 'The assistant is on',
    'assistantCard.disabled': 'The assistant is off',
    'assistantCard.turnLimit': 'Turns per person a month',
    'assistantCard.costLimit': 'Spend per person a month (USD)',
    'assistantCard.noLimit': 'No limit',
    'assistantCard.limitForSubscription': 'Your Claude access is a subscription: limit the turns.',
    'assistantCard.limitForApiKey': 'Your Claude access is an API key: limit the spend.',
    'assistantCard.noCredential': 'Connect Claude access above first: the assistant uses it.',
    'assistantCard.save': 'Save limits',
    'assistantCard.saved': 'Assistant settings saved',
    'assistantCard.usage': 'This month',
    'assistantCard.noUsage': 'Nobody has used the assistant this month.',
    'assistantCard.turns': '{n} turns',
    'assistantCard.saveFailed': 'Could not save the assistant settings',
    'assistantCard.roleHint': 'Who may use it is the "Use the ordi assistant" permission of each role.',
  },
  uk: {
    'assistantCard.title': 'Асистент',
    'assistantCard.desc': 'Люди просять асистента ordi виконати їхню роботу в ordi, з їхнім власним доступом. Кожне звернення витрачає доступ до Claude, указаний вище.',
    'assistantCard.enabled': 'Асистента ввімкнено',
    'assistantCard.disabled': 'Асистента вимкнено',
    'assistantCard.turnLimit': 'Звернень на людину за місяць',
    'assistantCard.costLimit': 'Витрат на людину за місяць (USD)',
    'assistantCard.noLimit': 'Без обмеження',
    'assistantCard.limitForSubscription': 'Ваш доступ до Claude – підписка: обмежуйте кількість звернень.',
    'assistantCard.limitForApiKey': 'Ваш доступ до Claude – API-ключ: обмежуйте витрати.',
    'assistantCard.noCredential': 'Спершу підключіть доступ до Claude вище: асистент використовує його.',
    'assistantCard.save': 'Зберегти обмеження',
    'assistantCard.saved': 'Налаштування асистента збережено',
    'assistantCard.usage': 'Цього місяця',
    'assistantCard.noUsage': 'Цього місяця асистентом ніхто не користувався.',
    'assistantCard.turns': 'звернень: {n}',
    'assistantCard.saveFailed': 'Не вдалося зберегти налаштування асистента',
    'assistantCard.roleHint': 'Хто може ним користуватися, визначає дозвіл ролі «Користуватися асистентом ordi».',
  },
});

interface AssistantSettingsResponse {
  settings: { enabled: boolean; monthlyTurnLimit: number | null; monthlyCostLimitUsd: number | null; version: number };
  usage: { userId: string; name: string; turns: number; costUsd: number }[];
  credentialKind: 'api_key' | 'subscription' | null;
}

const asLimit = (value: string): number | null => {
  const n = Number(value.trim());
  return value.trim() && Number.isFinite(n) && n > 0 ? n : null;
};

export function AssistantCard() {
  const t = useT();
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ['assistant', 'settings'],
    queryFn: () => api.get<AssistantSettingsResponse>('/assistant/settings'),
  });
  const [turns, setTurns] = useState('');
  const [cost, setCost] = useState('');
  const settings = q.data?.settings;
  useEffect(() => {
    if (!settings) return;
    setTurns(settings.monthlyTurnLimit != null ? String(settings.monthlyTurnLimit) : '');
    setCost(settings.monthlyCostLimitUsd != null ? String(settings.monthlyCostLimitUsd) : '');
  }, [settings?.version]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = useMutation({
    mutationFn: (body: Record<string, unknown>) => api.patch('/assistant/settings', { ...body, version: settings?.version }),
    onSuccess: () => { toast(t('assistantCard.saved')); void qc.invalidateQueries({ queryKey: ['assistant'] }); },
    onError: (e) => { void qc.invalidateQueries({ queryKey: ['assistant'] }); toast.error(e instanceof ApiError ? e.message : t('assistantCard.saveFailed')); },
  });

  const kind = q.data?.credentialKind ?? null;
  const usage = q.data?.usage ?? [];
  return (
    <section className="mt-10" aria-labelledby="agents-assistant">
      <SubHead title={<span id="agents-assistant">{t('assistantCard.title')}</span>} desc={t('assistantCard.desc')} />
      {q.isLoading || !settings ? <Skeleton className="h-24 w-full" /> : (
        <RowList className="space-y-4 px-3 py-3">
          <div className="flex items-center gap-3">
            <Sparkles size={15} className="shrink-0 text-primary" aria-hidden />
            <span className="flex-1 text-[13px] font-medium">{settings.enabled ? t('assistantCard.enabled') : t('assistantCard.disabled')}</span>
            <Switch checked={settings.enabled} disabled={save.isPending} onChange={(v) => save.mutate({ enabled: v })} label={t('assistantCard.title')} />
          </div>
          <p className="text-xs text-muted-foreground">
            {kind === 'subscription' ? t('assistantCard.limitForSubscription') : kind === 'api_key' ? t('assistantCard.limitForApiKey') : t('assistantCard.noCredential')}
            {' '}{t('assistantCard.roleHint')}
          </p>
          <form
            className="flex flex-wrap items-end gap-3"
            onSubmit={(e) => { e.preventDefault(); save.mutate({ monthlyTurnLimit: asLimit(turns), monthlyCostLimitUsd: asLimit(cost) }); }}
          >
            <Field label={t('assistantCard.turnLimit')} className="w-48">
              <Input type="number" min={1} step={1} value={turns} placeholder={t('assistantCard.noLimit')} onChange={(e) => setTurns(e.target.value)} />
            </Field>
            <Field label={t('assistantCard.costLimit')} className="w-48">
              <Input type="number" min={0.01} step={0.01} value={cost} placeholder={t('assistantCard.noLimit')} onChange={(e) => setCost(e.target.value)} />
            </Field>
            <Button type="submit" size="sm" variant="outline" disabled={save.isPending}>{t('assistantCard.save')}</Button>
          </form>
          <div>
            <h4 className="mb-1 text-xs font-medium text-muted-foreground">{t('assistantCard.usage')}</h4>
            {usage.length === 0 ? <p className="text-xs text-faint">{t('assistantCard.noUsage')}</p> : (
              <ul className="divide-y divide-border text-[13px]">
                {usage.map((u) => (
                  <li key={u.userId} className="flex items-center gap-3 py-1.5">
                    <span className="min-w-0 flex-1 truncate">{u.name}</span>
                    <span className="tabular-nums text-muted-foreground">{t('assistantCard.turns').replace('{n}', String(u.turns))}</span>
                    {kind !== 'subscription' && <span className="w-16 text-right tabular-nums text-muted-foreground">${u.costUsd.toFixed(2)}</span>}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </RowList>
      )}
    </section>
  );
}
