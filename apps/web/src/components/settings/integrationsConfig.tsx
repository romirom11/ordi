/**
 * SMTP and OAuth app credentials, editable in the UI instead of the server
 * .env. Secrets are write-only: the API returns only whether one is stored, so
 * leaving a password field blank keeps the existing value.
 */
import { useEffect, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { CircleAlert, Mail, KeyRound } from 'lucide-react';
import { appOrigin, api, ApiError } from '../../lib/api';
import { Button, Input, Card, Switch, Spinner, cn } from '../ui';
import { toast } from '../overlays';
import { Field, Disclosure, StatusChip } from './primitives';
import { useT, extendDict } from '../../lib/i18n';
import { MESSENGERS_KEY } from '../../lib/queries';

extendDict({
  en: {
    'settings.emailTitle': 'Email',
    'settings.emailDesc': 'Invites, invoices and reminders are sent from here.',
    'settings.emailCheck': 'Test connection',
    'settings.emailSendTest': 'Send test email',
    'settings.emailOk': 'Connected – outgoing email works.',
    'settings.emailFailed': 'Could not reach the SMTP server. Many hosting providers block outbound SMTP ports.',
    'settings.emailNotConfigured': 'Not configured yet.',
    'settings.emailTestSent': 'Test email sent to {to}',
    'settings.emailTestFailed': 'Could not send: {error}',
    'settings.emailConfigured': 'Configured',
    'settings.emailViaEnv': 'From server .env',
    'settings.emailNone': 'Not configured',
    'settings.emailEdit': 'SMTP settings',
    'settings.smtpHost': 'SMTP host',
    'settings.smtpPort': 'Port',
    'settings.smtpSecure': 'Implicit TLS (port 465)',
    'settings.smtpUser': 'Username',
    'settings.smtpPass': 'Password',
    'settings.smtpPassKeep': 'Leave blank to keep the current password',
    'settings.smtpFrom': 'From address',
    'settings.fromEnv': 'Currently taken from the server environment. Saving here overrides it.',
    'settings.oauthClientId': 'Client ID',
    'settings.oauthClientSecret': 'Client secret',
    'settings.oauthSecretKeep': 'Leave blank to keep the current secret',
    'settings.oauthCallback': 'Redirect URL to register with the provider:',
    'settings.credentials': 'Credentials',
    'settings.slackSigningSecret': 'Signing secret',
    'settings.slackSigningSecretHint': 'Verifies inbound Slack events and slash commands (Slack app → Basic Information).',
    'settings.slackAutoTitle': 'Create the Slack app in one click',
    'settings.slackAutoHint1': 'Open',
    'settings.slackAutoHint2': ', scroll down to "Your App Configuration Tokens", press Generate for your workspace and paste the token below. ordi creates the app and fills in all credentials by itself.',
    'settings.slackAutoCreate': 'Create Slack app',
    'settings.slackAutoCreated': 'Slack app created and credentials saved. Now press "Connect Slack".',
    'settings.slackAutoCreatedBasic': 'Slack app created for notifications and /ordi. Slack could not reach this ordi over https, so the assistant is not part of it. Now press "Connect Slack".',
    'settings.slackAutoFailed': 'Could not create the Slack app',
    'settings.slackNeedsHttps': 'Slack makes an app only for an https address, and API_URL of this ordi is not one. Put ordi behind https and set API_URL to that address first.',
    'settings.slackAutoNote': 'The token is used once to create the app and is not stored.',
    'settings.slackGuide': 'Manual setup: create the Slack app yourself',
    'settings.slackGuide1': 'Open',
    'settings.slackGuide1b': 'and press "Create new app" – choose "From a manifest" and your workspace.',
    'settings.slackGuide2': 'Pick JSON and paste the manifest below – it already carries this instance\'s URLs.',
    'settings.slackGuide3': 'Create the app, then open Basic Information → App Credentials and copy Client ID, Client secret and Signing secret into the fields above; press Save.',
    'settings.slackGuide4': 'Press "Connect Slack" on this card and authorize the workspace.',
    'settings.slackGuide5': 'In each project: Settings → Integrations → pick the Slack channel (invite the bot to private channels with /invite @ordi). Notifications post there, and /ordi in that channel files a request into the project.',
    'settings.slackManifest': 'App manifest',
    'settings.slackManifestCopy': 'Copy',
    'settings.slackManifestCopied': 'Manifest copied',
    'settings.slackManifestCopyFailed': 'Could not copy – select and copy the text manually',
  },
  uk: {
    'settings.emailTitle': 'Пошта',
    'settings.emailDesc': 'Звідси надсилаються запрошення, рахунки й нагадування.',
    'settings.emailCheck': 'Перевірити зʼєднання',
    'settings.emailSendTest': 'Надіслати тестовий лист',
    'settings.emailOk': 'Підключено – вихідна пошта працює.',
    'settings.emailFailed': 'Не вдалося досягти SMTP-сервера. Багато хостингів блокують вихідні SMTP-порти.',
    'settings.emailNotConfigured': 'Ще не налаштовано.',
    'settings.emailTestSent': 'Тестовий лист надіслано на {to}',
    'settings.emailTestFailed': 'Не вдалося надіслати: {error}',
    'settings.emailConfigured': 'Налаштовано',
    'settings.emailViaEnv': 'Із серверного .env',
    'settings.emailNone': 'Не налаштовано',
    'settings.emailEdit': 'Налаштування SMTP',
    'settings.smtpHost': 'SMTP-хост',
    'settings.smtpPort': 'Порт',
    'settings.smtpSecure': 'Неявний TLS (порт 465)',
    'settings.smtpUser': 'Логін',
    'settings.smtpPass': 'Пароль',
    'settings.smtpPassKeep': 'Залиште порожнім, щоб не змінювати пароль',
    'settings.smtpFrom': 'Адреса відправника',
    'settings.fromEnv': 'Зараз береться зі змінних середовища сервера. Збереження тут перекриє їх.',
    'settings.oauthClientId': 'Client ID',
    'settings.oauthClientSecret': 'Client secret',
    'settings.oauthSecretKeep': 'Залиште порожнім, щоб не змінювати секрет',
    'settings.oauthCallback': 'Redirect URL, який треба вказати у провайдера:',
    'settings.credentials': 'Облікові дані',
    'settings.slackSigningSecret': 'Signing secret',
    'settings.slackSigningSecretHint': 'Перевіряє підпис вхідних подій та slash-команд Slack (Slack app → Basic Information).',
    'settings.slackAutoTitle': 'Створити Slack-застосунок одним кліком',
    'settings.slackAutoHint1': 'Відкрийте',
    'settings.slackAutoHint2': ', прокрутіть до "Your App Configuration Tokens", натисніть Generate для свого воркспейсу і вставте токен нижче. ordi сам створить застосунок і заповнить усі облікові дані.',
    'settings.slackAutoCreate': 'Створити застосунок',
    'settings.slackAutoCreated': 'Slack-застосунок створено, облікові дані збережено. Тепер натисніть "Підключити Slack".',
    'settings.slackAutoCreatedBasic': 'Slack-застосунок створено для сповіщень і /ordi. Slack не може звернутися до цього ordi через https, тож асистента в ньому немає. Тепер натисніть "Підключити Slack".',
    'settings.slackAutoFailed': 'Не вдалося створити Slack-застосунок',
    'settings.slackNeedsHttps': 'Slack створює застосунок лише для https-адреси, а API_URL цього ordi такою не є. Спершу відкрийте ordi через https і вкажіть цю адресу в API_URL.',
    'settings.slackAutoNote': 'Токен використовується один раз для створення застосунку і не зберігається.',
    'settings.slackGuide': 'Ручне налаштування: створити Slack-застосунок самостійно',
    'settings.slackGuide1': 'Відкрийте',
    'settings.slackGuide1b': 'і натисніть "Create new app" – виберіть "From a manifest" та свій воркспейс.',
    'settings.slackGuide2': 'Виберіть JSON і вставте маніфест нижче – у ньому вже прописані адреси цього інстансу.',
    'settings.slackGuide3': 'Створіть застосунок, відкрийте Basic Information → App Credentials і скопіюйте Client ID, Client secret та Signing secret у поля вище; натисніть "Зберегти".',
    'settings.slackGuide4': 'Натисніть "Підключити Slack" у цій картці й підтвердіть авторизацію.',
    'settings.slackGuide5': 'У кожному проекті: Налаштування → Інтеграції → виберіть Slack-канал (у приватний канал запросіть бота командою /invite @ordi). Туди підуть сповіщення, а /ordi у цьому каналі створює запит у проект.',
    'settings.slackManifest': 'Маніфест застосунку',
    'settings.slackManifestCopy': 'Копіювати',
    'settings.slackManifestCopied': 'Маніфест скопійовано',
    'settings.slackManifestCopyFailed': 'Не вдалося скопіювати – виділіть і скопіюйте текст вручну',
  },
});

type Source = 'db' | 'env' | 'none';

interface ConfigResponse {
  smtp: { host: string; port: number; secure: boolean; user: string; from: string; hasPassword: boolean } | null;
  smtpSource: Source;
  github: { clientId: string; hasSecret: boolean } | null;
  githubSource: Source;
  slack: { clientId: string; hasSecret: boolean; hasSigningSecret?: boolean } | null;
  slackSource: Source;
  /** The Slack app this ordi would make, to paste at Slack. */
  slackManifest: string;
  /** API_URL is no https address: Slack would refuse the app. */
  slackNeedsHttps: boolean;
}

export function useIntegrationsConfig() {
  return useQuery<ConfigResponse>({
    queryKey: ['integrations-config'],
    queryFn: () => api.get<ConfigResponse>('/settings/integrations-config'),
  });
}

/** Shown when the effective value still comes from the server environment. */
function EnvNote({ source }: { source: Source }) {
  const t = useT();
  if (source !== 'env') return null;
  return <p className="mb-3 rounded-md bg-muted/60 px-2.5 py-1.5 text-xs text-muted-foreground">{t('settings.fromEnv')}</p>;
}

/** Client id/secret for a provider's OAuth app, folded under its own card. `edit`: there is an app already, so nothing about making one. */
export function OAuthCredentials({ provider, callbackPath, edit = false }: { provider: 'github' | 'slack'; callbackPath: string; edit?: boolean }) {
  const t = useT();
  const qc = useQueryClient();
  const cfg = useIntegrationsConfig();
  const stored = provider === 'github' ? cfg.data?.github : cfg.data?.slack;
  const source = (provider === 'github' ? cfg.data?.githubSource : cfg.data?.slackSource) ?? 'none';
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [signingSecret, setSigningSecret] = useState('');
  const makes = provider === 'slack' && !edit;
  const slackStored = provider === 'slack' ? cfg.data?.slack : null;

  useEffect(() => { setClientId(stored?.clientId ?? ''); }, [stored?.clientId]);

  const save = useMutation({
    mutationFn: () => api.patch('/settings/integrations-config', {
      [provider]: {
        clientId,
        clientSecret: clientSecret || undefined,
        ...(provider === 'slack' ? { signingSecret: signingSecret || undefined } : {}),
      },
    }),
    onSuccess: () => {
      setClientSecret('');
      setSigningSecret('');
      qc.invalidateQueries({ queryKey: ['integrations-config'] });
      qc.invalidateQueries({ queryKey: provider === 'github' ? ['gitOAuthStatus'] : ['slackStatus'] });
      // Whether the assistant in Slack can be switched on (Settings → Agents).
      if (provider === 'slack') qc.invalidateQueries({ queryKey: MESSENGERS_KEY });
      toast(t('common.saved'));
    },
    onError: () => toast.error(t('settings.saveFailed')),
  });

  return (
    <div className="mt-3 rounded-md border border-border bg-muted/30 p-3">
      {!edit && (
        <div className="mb-2.5 flex items-center gap-1.5 text-xs font-semibold text-muted-foreground">
          <KeyRound size={12} /> {t('settings.credentials')}
        </div>
      )}
      <EnvNote source={source} />
      {makes && cfg.data && (cfg.data.slackNeedsHttps
        ? <p className="mb-4 flex items-start gap-1.5 rounded-md border border-border bg-card p-3 text-xs"><CircleAlert size={13} aria-hidden className="mt-px shrink-0 text-warning" /> {t('settings.slackNeedsHttps')}</p>
        : <SlackAppAutoCreate />)}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={t('settings.oauthClientId')}>
          <Input value={clientId} onChange={(e) => setClientId(e.target.value)} />
        </Field>
        <Field label={t('settings.oauthClientSecret')}>
          <Input type="password" value={clientSecret}
            placeholder={stored?.hasSecret ? '••••••••' : ''}
            onChange={(e) => setClientSecret(e.target.value)} />
        </Field>
      </div>
      {stored?.hasSecret && !clientSecret && (
        <p className="mt-1.5 text-xs text-faint">{t('settings.oauthSecretKeep')}</p>
      )}
      {provider === 'slack' && (
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <Field label={t('settings.slackSigningSecret')}>
            <Input type="password" value={signingSecret}
              placeholder={slackStored?.hasSigningSecret ? '••••••••' : ''}
              onChange={(e) => setSigningSecret(e.target.value)} />
          </Field>
          <p className="self-end pb-2 text-xs text-muted-foreground">{t('settings.slackSigningSecretHint')}</p>
        </div>
      )}
      <p className="mt-2.5 text-xs text-muted-foreground">
        {t('settings.oauthCallback')}{' '}
        <code className="break-all font-mono text-[11px] text-foreground">{appOrigin()}{callbackPath}</code>
      </p>
      <Button className="mt-3" size="sm" disabled={!clientId || save.isPending} onClick={() => save.mutate()}>
        {save.isPending ? <Spinner /> : t('common.save')}
      </Button>
      {makes && !cfg.data?.slackNeedsHttps && <SlackAppGuide />}
    </div>
  );
}

/**
 * The actual one-click path: paste an app configuration token, the server
 * creates the Slack app via the Manifest API and stores every credential in
 * one go. The manual guide below stays as the fallback.
 */
function SlackAppAutoCreate() {
  const t = useT();
  const qc = useQueryClient();
  const [token, setToken] = useState('');
  const create = useMutation({
    mutationFn: () => api.post<{ ok: boolean; appId: string; assistant: boolean }>('/settings/integrations-config/slack-app', { configToken: token.trim() }),
    onSuccess: ({ assistant }) => {
      setToken('');
      qc.invalidateQueries({ queryKey: ['integrations-config'] });
      qc.invalidateQueries({ queryKey: ['slackStatus'] });
      toast(t(assistant ? 'settings.slackAutoCreated' : 'settings.slackAutoCreatedBasic'));
    },
    onError: (e: unknown) => toast.error(e instanceof ApiError ? e.message : t('settings.slackAutoFailed')),
  });
  return (
    <div className="mb-4 rounded-md border border-primary/30 bg-primary/5 p-3">
      <div className="text-xs font-semibold">{t('settings.slackAutoTitle')}</div>
      <p className="mt-1 text-xs text-muted-foreground">
        {t('settings.slackAutoHint1')}{' '}
        <a href="https://api.slack.com/apps" target="_blank" rel="noreferrer" className="text-primary hover:underline">api.slack.com/apps</a>
        {t('settings.slackAutoHint2')}
      </p>
      <div className="mt-2 flex gap-2">
        <Input
          className="flex-1 font-mono"
          type="password"
          placeholder="xoxe.xoxp-..."
          value={token}
          onChange={(e) => setToken(e.target.value)}
        />
        <Button size="sm" disabled={!token.trim() || create.isPending} onClick={() => create.mutate()}>
          {create.isPending ? <Spinner /> : t('settings.slackAutoCreate')}
        </Button>
      </div>
      <p className="mt-1.5 text-xs text-faint">{t('settings.slackAutoNote')}</p>
    </div>
  );
}

/**
 * The manual fallback: how to mint the Slack app this card asks credentials
 * for. Ships a ready manifest with this instance's URLs baked in, so the
 * whole Slack side is "From a manifest → paste → create".
 */
function SlackAppGuide() {
  const t = useT();
  const manifest = useIntegrationsConfig().data?.slackManifest ?? '';

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(manifest);
      toast(t('settings.slackManifestCopied'));
    } catch {
      toast.error(t('settings.slackManifestCopyFailed'));
    }
  };

  return (
    <div className="mt-4">
      <Disclosure label={t('settings.slackGuide')}>
        <ol className="mt-3 list-decimal space-y-1.5 pl-5 text-xs text-muted-foreground">
          <li>
            {t('settings.slackGuide1')}{' '}
            <a href="https://api.slack.com/apps" target="_blank" rel="noreferrer" className="text-primary hover:underline">api.slack.com/apps</a>
            {' '}{t('settings.slackGuide1b')}
          </li>
          <li>{t('settings.slackGuide2')}</li>
          <li>{t('settings.slackGuide3')}</li>
          <li>{t('settings.slackGuide4')}</li>
          <li>{t('settings.slackGuide5')}</li>
        </ol>
        <div className="mt-3">
          <div className="mb-1 flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">{t('settings.slackManifest')}</span>
            <Button size="xs" variant="outline" onClick={copy}>{t('settings.slackManifestCopy')}</Button>
          </div>
          <pre className="max-h-56 overflow-auto rounded-md border border-border bg-muted/40 p-2.5 font-mono text-[11px] leading-relaxed text-muted-foreground">{manifest}</pre>
        </div>
      </Disclosure>
    </div>
  );
}
