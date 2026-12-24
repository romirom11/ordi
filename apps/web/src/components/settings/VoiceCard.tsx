/**
 * Settings → Agents → Voice (plan 2026-12-24-006, R5, R7): the workspace's
 * own transcription for dictating to the assistant. Off by default; what it
 * is saved with has just been checked against the provider, and the key is
 * never shown again.
 */
import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Mic } from 'lucide-react';
import { VOICE_DEFAULT_MODEL, type AssistantVoiceInput, type VoiceProvider } from '@ordi/shared';
import { api, ApiError } from '../../lib/api';
import { useT, extendDict } from '../../lib/i18n';
import { Button, Input, Select, Skeleton, Spinner, Switch } from '../ui';
import { toast } from '../overlays';
import { Field, RowList, SubHead } from './primitives';

extendDict({
  en: {
    'voiceCard.title': 'Voice',
    'voiceCard.desc': 'People can dictate to the assistant. Without this, the browser’s own speech recognition is used where there is one.',
    'voiceCard.enabled': 'Recordings go to {name}',
    'voiceCard.disabled': 'Transcription is off',
    'voiceCard.goes': 'With it on, every recording is sent to this service together with the names and keys of the projects its speaker can open, so that they are spelled right. It takes Ukrainian and English in one sentence, and it also works in the desktop app. ordi keeps neither the recording nor a log of what was said.',
    'voiceCard.provider': 'Service',
    'voiceCard.openai': 'OpenAI',
    'voiceCard.custom': 'Your own server (OpenAI-compatible)',
    'voiceCard.baseUrl': 'Address, with /v1',
    'voiceCard.baseUrlHint': 'https, or http for a container next to ordi',
    'voiceCard.model': 'Model',
    'voiceCard.key': 'API key',
    'voiceCard.keyOptional': 'API key, if the server asks for one',
    'voiceCard.keyStored': 'Stored. Leave empty to keep it',
    'voiceCard.save': 'Check and save',
    'voiceCard.checking': 'Checking…',
    'voiceCard.saved': 'The service answered. Voice settings saved',
    'voiceCard.savedPlain': 'Voice settings saved',
    'voiceCard.removeKey': 'Remove the key',
    'voiceCard.saveFailed': 'Could not save the voice settings',
    'voiceCard.connectFirst': 'Check and save a service first, then switch it on.',
    'voiceCard.error.provider_key': 'The service refused the key.',
    'voiceCard.error.provider_limit': 'The key works, but it has no quota left or the service takes no more requests right now.',
    'voiceCard.error.provider_model': 'There is no such model or address.',
    'voiceCard.error.provider_refused': 'The service did not accept a test recording. Check the model.',
    'voiceCard.error.provider_unreachable': 'Nothing at this address answers like a transcription service.',
    'voiceCard.error.provider_timeout': 'The service did not answer within a minute.',
  },
  uk: {
    'voiceCard.title': 'Голос',
    'voiceCard.desc': 'Люди можуть диктувати асистентові. Без цього працює розпізнавання самого браузера, якщо воно в ньому є.',
    'voiceCard.enabled': 'Записи йдуть до {name}',
    'voiceCard.disabled': 'Розпізнавання вимкнено',
    'voiceCard.goes': 'Коли ввімкнено, кожен запис надсилається цьому сервісу разом із назвами й ключами проєктів, які відкриті тому, хто диктує, щоб вони писалися правильно. Він розуміє українську й англійську в одному реченні та працює і в застосунку для комп’ютера. ordi не зберігає ні запису, ні того, що було сказано.',
    'voiceCard.provider': 'Сервіс',
    'voiceCard.custom': 'Власний сервер (сумісний з OpenAI)',
    'voiceCard.baseUrl': 'Адреса, разом із /v1',
    'voiceCard.baseUrlHint': 'https або http для контейнера поруч з ordi',
    'voiceCard.model': 'Модель',
    'voiceCard.key': 'API-ключ',
    'voiceCard.keyOptional': 'API-ключ, якщо сервер його вимагає',
    'voiceCard.keyStored': 'Збережено. Лишіть порожнім, щоб не змінювати',
    'voiceCard.save': 'Перевірити й зберегти',
    'voiceCard.checking': 'Перевіряю…',
    'voiceCard.saved': 'Сервіс відповів. Налаштування голосу збережено',
    'voiceCard.savedPlain': 'Налаштування голосу збережено',
    'voiceCard.removeKey': 'Видалити ключ',
    'voiceCard.saveFailed': 'Не вдалося зберегти налаштування голосу',
    'voiceCard.connectFirst': 'Спершу перевірте й збережіть сервіс, потім увімкніть.',
    'voiceCard.error.provider_key': 'Сервіс не прийняв ключ.',
    'voiceCard.error.provider_limit': 'Ключ правильний, але його квоту вичерпано або сервіс зараз не приймає запитів.',
    'voiceCard.error.provider_model': 'Такої моделі або адреси немає.',
    'voiceCard.error.provider_refused': 'Сервіс не прийняв пробний запис. Перевірте модель.',
    'voiceCard.error.provider_unreachable': 'За цією адресою ніщо не відповідає як сервіс розпізнавання.',
    'voiceCard.error.provider_timeout': 'Сервіс не відповів за хвилину.',
  },
});

interface VoiceSettings {
  enabled: boolean; provider: VoiceProvider; baseUrl: string | null; model: string;
  hasKey: boolean; connected: boolean; checkedAt: string | null; version: number;
}

export function VoiceCard() {
  const t = useT();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['assistant', 'voice'], queryFn: () => api.get<VoiceSettings>('/assistant/voice') });
  const settings = q.data;
  const [provider, setProvider] = useState<VoiceProvider>('openai');
  const [baseUrl, setBaseUrl] = useState('');
  const [model, setModel] = useState('');
  const [key, setKey] = useState('');
  useEffect(() => {
    if (!settings) return;
    setProvider(settings.provider); setBaseUrl(settings.baseUrl ?? ''); setModel(settings.model); setKey('');
  }, [settings?.version]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = useMutation({
    mutationFn: (body: Omit<AssistantVoiceInput, 'version'>) => api.patch<VoiceSettings>('/assistant/voice', { ...body, version: settings?.version ?? 0 }),
    onSuccess: (_, body) => toast(t(body.model !== undefined ? 'voiceCard.saved' : 'voiceCard.savedPlain')),
    onError: (e) => {
      const reason = e instanceof ApiError ? (e.details as { reason?: string } | undefined)?.reason : undefined;
      const said = e instanceof ApiError ? e.message : t('voiceCard.saveFailed');
      toast.error(reason ? t(`voiceCard.error.${reason}`, said) : said);
    },
    onSettled: () => qc.invalidateQueries({ queryKey: ['assistant'] }),
  });

  // A stored key stays with the address it was given for (the API drops it otherwise).
  const sameAddress = !!settings && provider === settings.provider && (provider === 'openai' || baseUrl.trim() === (settings.baseUrl ?? ''));
  const keyKept = sameAddress && !!settings?.hasKey;
  const complete = !!model.trim() && (provider === 'custom' ? !!baseUrl.trim() : keyKept || !!key.trim());
  const checking = save.isPending && save.variables?.model !== undefined;
  const name = settings?.provider === 'custom' ? hostOf(settings.baseUrl) : t('voiceCard.openai');
  return (
    <section className="mt-10" aria-labelledby="agents-voice">
      <SubHead title={<span id="agents-voice">{t('voiceCard.title')}</span>} desc={t('voiceCard.desc')} />
      {!settings ? <Skeleton className="h-24 w-full" /> : (
        <RowList className="space-y-4 px-3 py-3">
          <div className="flex items-center gap-3">
            <Mic size={16} aria-hidden className="shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{settings.enabled ? t('voiceCard.enabled').replace('{name}', name) : t('voiceCard.disabled')}</span>
            <Switch checked={settings.enabled} disabled={save.isPending || !settings.connected} onChange={(enabled) => save.mutate({ enabled })} label={t('voiceCard.title')} />
          </div>
          <p className="text-xs text-muted-foreground">{t('voiceCard.goes')}{!settings.connected && ` ${t('voiceCard.connectFirst')}`}</p>
          <form
            className="flex flex-wrap items-end gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (complete) save.mutate({ provider, baseUrl: provider === 'custom' ? baseUrl.trim() : null, model: model.trim(), ...(key.trim() ? { secret: key.trim() } : {}) });
            }}
          >
            <Field label={t('voiceCard.provider')} className="w-64 max-w-full">
              <Select
                className="w-full" value={provider}
                onChange={(e) => {
                  const next = e.target.value as VoiceProvider;
                  setProvider(next);
                  // Typed for the other address: it must not go to this one.
                  setKey('');
                  // Each has its own models: the default belongs to OpenAI.
                  setModel(next === settings.provider ? settings.model : next === 'openai' ? VOICE_DEFAULT_MODEL : '');
                }}
              >
                <option value="openai">{t('voiceCard.openai')}</option>
                <option value="custom">{t('voiceCard.custom')}</option>
              </Select>
            </Field>
            {provider === 'custom' && (
              <Field label={t('voiceCard.baseUrl')} className="w-64 max-w-full">
                <Input type="url" required value={baseUrl} maxLength={500} placeholder="http://whisper:8000/v1" title={t('voiceCard.baseUrlHint')} onChange={(e) => { setBaseUrl(e.target.value); setKey(''); }} />
              </Field>
            )}
            <Field label={t('voiceCard.model')} className="w-48">
              <Input required value={model} maxLength={100} spellCheck={false} placeholder={provider === 'openai' ? VOICE_DEFAULT_MODEL : 'whisper-1'} onChange={(e) => setModel(e.target.value)} />
            </Field>
            <Field label={t(provider === 'custom' ? 'voiceCard.keyOptional' : 'voiceCard.key')} className="w-64 max-w-full">
              <Input type="password" autoComplete="off" value={key} maxLength={4096} placeholder={keyKept ? t('voiceCard.keyStored') : ''} onChange={(e) => setKey(e.target.value)} />
            </Field>
            <Button type="submit" size="sm" variant="outline" disabled={save.isPending || !complete}>
              {checking ? <><Spinner className="h-3 w-3" /> {t('voiceCard.checking')}</> : t('voiceCard.save')}
            </Button>
            {settings.hasKey && <Button type="button" size="sm" variant="ghost" disabled={save.isPending} onClick={() => save.mutate({ secret: null })}>{t('voiceCard.removeKey')}</Button>}
          </form>
        </RowList>
      )}
    </section>
  );
}

function hostOf(url: string | null): string {
  try { return new URL(url ?? '').host; } catch { return url ?? ''; }
}
