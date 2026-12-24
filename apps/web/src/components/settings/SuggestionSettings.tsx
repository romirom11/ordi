/**
 * Suggestions on or off, as a whole and by kind (plan 2026-12-24-003, R12,
 * R13, R15): the workspace's in Settings → Workspace, the person's own in
 * their profile, with how many a day and in which hours. The kinds and their
 * words come from the API, so a new check needs nothing here.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { SUGGESTION_DAILY_LIMIT_MAX, type SuggestionKindView } from '@ordi/shared';
import { ApiError, api } from '../../lib/api';
import { extendDict, useT } from '../../lib/i18n';
import { useSuggestionKinds, useSuggestionSettings } from '../../lib/queries';
import { Card, Select, Skeleton, Switch } from '../ui';
import { toast } from '../overlays';
import { RowList, SettingRow, SubHead } from './primitives';

extendDict({
  en: {
    'suggestions.title': 'Suggestions',
    'suggestions.workspaceDesc': 'ordi notices what was missed and offers the next step in Inbox. Each person sees only what their own access covers.',
    'suggestions.mineDesc': 'ordi notices what was missed and offers the next step in Inbox.',
    'suggestions.toggle': 'Suggest next steps',
    'suggestions.workspaceOff': 'Switched off for the whole workspace.',
    'suggestions.kindOff': 'Switched off for the workspace.',
    'suggestions.limit': 'At most a day',
    'suggestions.hours': 'New ones appear between',
    'suggestions.hoursHint': 'On working days, in your time zone.',
    'suggestions.from': 'From',
    'suggestions.to': 'Until',
    'suggestions.saveFailed': 'Could not save the setting',
  },
  uk: {
    'suggestions.title': 'Підказки',
    'suggestions.workspaceDesc': 'ordi помічає, що пропустили, і пропонує наступний крок у Вхідних. Кожен бачить лише те, до чого має доступ.',
    'suggestions.mineDesc': 'ordi помічає, що пропустили, і пропонує наступний крок у Вхідних.',
    'suggestions.toggle': 'Пропонувати наступні кроки',
    'suggestions.workspaceOff': 'Вимкнено для всього робочого простору.',
    'suggestions.kindOff': 'Вимкнено для робочого простору.',
    'suggestions.limit': 'Не більше на день',
    'suggestions.hours': 'Нові з’являються між',
    'suggestions.hoursHint': 'У робочі дні, за вашим часовим поясом.',
    'suggestions.from': 'Від',
    'suggestions.to': 'До',
    'suggestions.saveFailed': 'Не вдалося зберегти налаштування',
  },
});

type Patch = { enabled?: boolean; kinds?: Record<string, boolean>; dailyLimit?: number; fromHour?: number; toHour?: number };

function useSave(path: string) {
  const t = useT();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: Patch) => api.patch(path, patch),
    onError: (e) => toast.error(e instanceof ApiError ? e.message : t('suggestions.saveFailed')),
    onSettled: () => { void qc.invalidateQueries({ queryKey: ['suggestions'] }); void qc.invalidateQueries({ queryKey: ['inbox'] }); },
  });
}

function KindRows({ kinds, on, disabled, onChange }: {
  kinds: SuggestionKindView[]; on: (k: SuggestionKindView) => boolean; disabled: (k: SuggestionKindView) => boolean; onChange: (kind: string, on: boolean) => void;
}) {
  const t = useT();
  return kinds.map((k) => (
    <SettingRow key={k.kind} label={k.label} hint={<>{k.hint}{disabled(k) && !k.workspaceEnabled && <span className="block text-foreground">{t('suggestions.kindOff')}</span>}</>}>
      <Switch checked={on(k)} disabled={disabled(k)} onChange={(v) => onChange(k.kind, v)} label={k.label} />
    </SettingRow>
  ));
}

/** Settings → Workspace. */
export function SuggestionSection() {
  const t = useT();
  const settings = useSuggestionSettings().data;
  const kinds = useSuggestionKinds('workspace').data;
  const save = useSave('/suggestions/settings/workspace');
  return (
    <div className="mt-10">
      <SubHead title={t('suggestions.title')} desc={t('suggestions.workspaceDesc')} />
      {!settings || !kinds ? <Skeleton className="h-20 w-full" /> : (
        <RowList className="px-4">
          <SettingRow label={t('suggestions.toggle')}>
            <Switch checked={settings.workspace.enabled} disabled={save.isPending} onChange={(enabled) => save.mutate({ enabled })} label={t('suggestions.toggle')} />
          </SettingRow>
          {settings.workspace.enabled && (
            <KindRows kinds={kinds} on={(k) => k.workspaceEnabled} disabled={() => save.isPending} onChange={(kind, v) => save.mutate({ kinds: { [kind]: v } })} />
          )}
        </RowList>
      )}
    </div>
  );
}

const hourLabel = (h: number) => `${String(h).padStart(2, '0')}:00`;

/** Profile → Notifications: the person's own. Absent for someone no check could ever suggest anything to. */
export function MySuggestionsCard() {
  const t = useT();
  const settings = useSuggestionSettings().data;
  const kinds = useSuggestionKinds('mine').data;
  const save = useSave('/suggestions/settings');
  if (!settings || !kinds?.length) return null;
  const { mine, workspace } = settings;
  const on = workspace.enabled && mine.enabled;
  return (
    <Card className="p-4">
      <div className="text-sm font-medium">{t('suggestions.title')}</div>
      <p className="mt-0.5 text-xs text-muted-foreground">{t('suggestions.mineDesc')}</p>
      <SettingRow label={t('suggestions.toggle')} hint={workspace.enabled ? undefined : t('suggestions.workspaceOff')}>
        <Switch checked={on} disabled={!workspace.enabled || save.isPending} onChange={(enabled) => save.mutate({ enabled })} label={t('suggestions.toggle')} />
      </SettingRow>
      {on && (
        <>
          <SettingRow label={t('suggestions.limit')}>
            <Select value={mine.dailyLimit} disabled={save.isPending} onChange={(e) => save.mutate({ dailyLimit: Number(e.target.value) })} aria-label={t('suggestions.limit')}>
              {Array.from({ length: SUGGESTION_DAILY_LIMIT_MAX }, (_, i) => i + 1).map((n) => <option key={n} value={n}>{n}</option>)}
            </Select>
          </SettingRow>
          <SettingRow label={t('suggestions.hours')} hint={t('suggestions.hoursHint')} className="flex-wrap">
            <Select value={mine.fromHour} disabled={save.isPending} onChange={(e) => save.mutate({ fromHour: Number(e.target.value) })} aria-label={t('suggestions.from')}>
              {Array.from({ length: 24 }, (_, h) => h).filter((h) => h < mine.toHour).map((h) => <option key={h} value={h}>{hourLabel(h)}</option>)}
            </Select>
            <span aria-hidden>–</span>
            <Select value={mine.toHour} disabled={save.isPending} onChange={(e) => save.mutate({ toHour: Number(e.target.value) })} aria-label={t('suggestions.to')}>
              {Array.from({ length: 24 }, (_, h) => h + 1).filter((h) => h > mine.fromHour).map((h) => <option key={h} value={h}>{hourLabel(h)}</option>)}
            </Select>
          </SettingRow>
          <KindRows
            kinds={kinds}
            on={(k) => k.workspaceEnabled && k.enabled}
            disabled={(k) => !k.workspaceEnabled || save.isPending}
            onChange={(kind, v) => save.mutate({ kinds: { [kind]: v } })}
          />
        </>
      )}
    </Card>
  );
}
