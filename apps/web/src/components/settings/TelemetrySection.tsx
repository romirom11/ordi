import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ExternalLink } from 'lucide-react';
import { api } from '../../lib/api';
import { Skeleton, Switch } from '../ui';
import { toast } from '../overlays';
import { useT, extendDict } from '../../lib/i18n';
import { Disclosure, RowList, SettingRow, SubHead } from './primitives';

extendDict({
  en: {
    'settings.telemetry': 'Usage statistics',
    'settings.telemetryDesc': 'Helps the ordi maintainers see how many installs are in use and which modules matter.',
    'settings.telemetryToggle': 'Send anonymous usage statistics',
    'settings.telemetryHint': 'Once a day: how many people are active, how much happens in each module, the version and which modules are on. Never names, emails, the workspace name, anything anyone wrote or IP addresses.',
    'settings.telemetryEnvOff': 'Switched off on the server (ORDI_TELEMETRY=off or DO_NOT_TRACK=1), whatever this switch says.',
    'settings.telemetryInactive': 'Nothing is sent from this server: it runs in development, or no statistics project is configured.',
    'settings.telemetryDocs': 'What is sent and why',
    'settings.telemetryShow': 'Show what is sent',
    'settings.telemetryUpdated': 'Usage statistics updated',
  },
  uk: {
    'settings.telemetry': 'Статистика використання',
    'settings.telemetryDesc': 'Допомагає розробникам ordi бачити, скільки інсталяцій працює і які модулі важливі.',
    'settings.telemetryToggle': 'Надсилати анонімну статистику використання',
    'settings.telemetryHint': 'Раз на добу: скільки людей активні, скільки дій у кожному модулі, версія і які модулі ввімкнено. Ніколи – імена, email, назву робочого простору, будь-який написаний текст чи IP-адреси.',
    'settings.telemetryEnvOff': 'Вимкнено на сервері (ORDI_TELEMETRY=off або DO_NOT_TRACK=1), незалежно від цього перемикача.',
    'settings.telemetryInactive': 'Цей сервер нічого не надсилає: він працює в режимі розробки або проєкт статистики не налаштовано.',
    'settings.telemetryDocs': 'Що надсилається і навіщо',
    'settings.telemetryShow': 'Показати, що надсилається',
    'settings.telemetryUpdated': 'Статистику використання оновлено',
  },
});

const DOCS_URL = 'https://github.com/romirom11/ordi/blob/master/docs/telemetry.md';

interface TelemetryStatus {
  enabled: boolean;
  envDisabled: boolean;
  keyConfigured: boolean;
  sends: boolean;
  host: string;
  payload: unknown;
}

/** Settings → Workspace: the anonymous usage statistics switch and the exact event it sends. */
export function TelemetrySection() {
  const t = useT();
  const qc = useQueryClient();
  const status = useQuery({ queryKey: ['settings-telemetry'], queryFn: () => api.get<TelemetryStatus>('/settings/telemetry') });

  const patch = useMutation({
    mutationFn: (telemetryEnabled: boolean) => api.patch('/settings/workspace', { telemetryEnabled }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['settings-telemetry'] });
      qc.invalidateQueries({ queryKey: ['workspace-settings'] });
      toast(t('settings.telemetryUpdated'));
    },
    onError: () => toast.error(t('settings.saveFailed')),
  });

  const data = status.data;
  const envDisabled = !!data?.envDisabled;

  return (
    <div className="mt-10">
      <SubHead title={t('settings.telemetry')} desc={t('settings.telemetryDesc')} />
      {status.isLoading || !data ? (
        <Skeleton className="h-20 w-full" />
      ) : (
        <>
          <RowList className="px-4">
            <SettingRow
              label={t('settings.telemetryToggle')}
              hint={(
                <>
                  <span>{t('settings.telemetryHint')}</span>{' '}
                  <a href={DOCS_URL} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 text-primary hover:underline">
                    {t('settings.telemetryDocs')} <ExternalLink size={11} aria-hidden />
                  </a>
                  {envDisabled && <span className="mt-1 block text-foreground">{t('settings.telemetryEnvOff')}</span>}
                  {!envDisabled && data.enabled && !data.sends && <span className="mt-1 block">{t('settings.telemetryInactive')}</span>}
                </>
              )}
            >
              <Switch
                checked={data.enabled && !envDisabled}
                disabled={envDisabled || patch.isPending}
                onChange={(v) => patch.mutate(v)}
                label={t('settings.telemetryToggle')}
              />
            </SettingRow>
          </RowList>
          <Disclosure label={t('settings.telemetryShow')} className="mt-3">
            <pre className="mt-2 max-h-96 overflow-auto rounded-lg border border-border bg-muted/40 p-3 font-mono text-xs leading-relaxed">
              {JSON.stringify(data.payload, null, 2)}
            </pre>
          </Disclosure>
        </>
      )}
    </div>
  );
}
