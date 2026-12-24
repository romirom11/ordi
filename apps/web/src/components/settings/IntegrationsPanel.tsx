import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { EVENT_TYPES, GIT_PROVIDERS, INTERNAL_EVENT_TYPES } from '@ordi/shared';
import {
  Github, Slack, GitBranch, Plus, Trash2, ChevronRight, ExternalLink, Copy, Webhook as WebhookIcon, RefreshCw, KeyRound,
} from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import { BitbucketIcon } from '../BitbucketIcon';
import { isTauri, startExternalFlow } from '../../lib/desktop';
import { MESSENGERS_KEY } from '../../lib/queries';
import { useCan } from '../../lib/auth';
import {
  Button, IconButton, Input, Select, Badge, Skeleton, Spinner, fmtDate, cn,
} from '../ui';
import { Dialog, DialogBody, DialogFooter, ConfirmDialog, SidePanel, toast } from '../overlays';
import { SectionHead, Field, RowList, Disclosure, StatusChip } from './primitives';
import { OAuthCredentials } from './integrationsConfig';
import { githubAppCosts } from './githubAppCosts';
import { DopplerCard, useDopplerConnections } from './DopplerCard';
import { Hint } from '../Hint';
import { useT, extendDict } from '../../lib/i18n';

extendDict({
  en: {
    'settings.integrationsDesc': 'Connect GitHub, Bitbucket, Slack and Doppler, and send outgoing webhooks.',
    // GitHub
    'settings.stateConnected': 'Connected',
    'settings.stateReady': 'OAuth app ready',
    'settings.stateNone': 'Not configured',
    'settings.setupOauth': 'Set up the OAuth app',
    'settings.githubTitle': 'GitHub',
    'settings.githubDesc': 'Link repositories to projects – branches and PRs show up on tasks.',
    'settings.connectGithub': 'Connect GitHub',
    'settings.advancedToken': 'Advanced: connect with a token',
    'settings.connectedGithub': 'GitHub is connected.',
    'settings.repoLinkHint': 'Link repositories to a project in that project’s settings.',
    'settings.connect': 'Connect',
    'settings.tokenPlaceholder': 'ghp_…',
    'settings.instancePlaceholder': 'https://git.company.com',
    'settings.githubConnected': 'GitHub connected',
    'settings.githubConnectError': 'Could not connect GitHub – please try again.',
    'settings.deleteConnection': 'Remove connection',
    'settings.deleteConnectionBody': 'Remove this git connection? Linked repositories will stop syncing.',
    // GitHub App
    'settings.ghAppReady': 'App ready',
    'settings.ghAppCreate': 'Create GitHub App',
    'settings.ghAppCreateHint': 'One click creates a GitHub App for this workspace – webhook and permissions included, no copying secrets.',
    'settings.ghAppOrg': 'Organization (optional)',
    'settings.ghAppOrgPlaceholder': 'my-company',
    'settings.ghAppOrgHint': 'Leave empty to create the app on your personal account.',
    'settings.ghAppInstall': 'Install',
    'settings.ghAppManageRepos': 'Choose repositories',
    'settings.continueInBrowser': 'Continue in your browser – this page updates when you come back.',
    'settings.ghAppInstallHint': 'Install the app on an organization or account and pick repositories – they sync automatically.',
    'settings.ghAppCreated': 'GitHub App created – now install it',
    'settings.ghAppInstalled': 'GitHub App installed, repositories synced',
    'settings.ghAppError': 'GitHub App setup failed – please try again.',
    'settings.ghAppBadgeApp': 'app',
    'settings.ghAppAgentPerms': 'AI agents push branches and open pull requests through this app, so it asks for “Contents: write” and “Pull requests: write”. GitHub asks the owner of each installation to accept the new permissions – until they do, agent pushes fail.',
    'settings.ghAppOpenSettings': 'Open the app on GitHub',
    'settings.ghAccessTitle': 'The GitHub App needs an update',
    'settings.ghAccessUntil': 'Everything else works as before. Until then:',
    'settings.ghCostChecks': 'ordi does not hear of failed builds: nobody explains them, and automations on them do not start.',
    'settings.ghCostActions': 'ordi cannot read the logs of failed jobs, so an agent can explain a failed build only from what the checks say of themselves.',
    'settings.ghCostContents': 'Agents cannot clone a repository or push their branch.',
    'settings.ghCostPullRequests': 'Agents cannot open pull requests.',
    'settings.ghCostPush': 'New branches and commits do not show on tasks.',
    'settings.ghCostPullRequestEvent': 'Pull requests do not show on tasks, and automations on them do not start.',
    'settings.ghAccessApp': 'On the app’s page, under Permissions & events, set these and save:',
    'settings.ghAccessSubscribe': 'Subscribe to: {event}',
    'settings.ghAccessOpenApp': 'Open Permissions & events',
    'settings.ghAccessApprove': 'Approve the new permissions for each account. GitHub shows the request on the installation’s page and emails the owner:',
    'settings.ghAccessCheck': 'Check again',
    'settings.ghAppWebhookUrl': 'Webhook URL',
    'settings.ghAppWebhookHint': 'What this instance expects GitHub to call. If the app’s Webhook URL on GitHub differs (an app created from another host keeps that host), every delivery answers 404 and nothing links to tasks – paste this one there and redeliver.',
    'settings.ghAppWebhookCopied': 'Webhook URL copied',
    // Bitbucket
    'settings.bitbucketTitle': 'Bitbucket',
    'settings.bitbucketDesc': 'Link Bitbucket Cloud repositories to projects – branches and PRs show up on tasks.',
    'settings.bbIntro': 'Connect a Bitbucket Cloud workspace with a token. ordi registers a webhook on each repository you bind to a project – nothing to copy by hand.',
    'settings.bbWorkspace': 'Workspace',
    'settings.bbWorkspacePlaceholder': 'my-team',
    'settings.bbWorkspaceHint': 'The slug from bitbucket.org/<workspace>.',
    'settings.bbEmail': 'Atlassian email',
    'settings.bbEmailHint': 'For an API token. Leave empty for a workspace or repository access token.',
    'settings.bbToken': 'Token',
    'settings.bbConnect': 'Connect Bitbucket',
    'settings.bbConnected': 'Bitbucket workspace connected – {n} repositories found',
    'settings.bbReconnected': 'Token updated – {n} repositories found',
    'settings.bbConnectError': 'Could not connect Bitbucket',
    'settings.bbHowTo': 'Which token, and which permissions?',
    'settings.bbHowApi': 'API token (any plan): create one at',
    'settings.bbHowApi2': '– “Create API token with scopes”, app Bitbucket. Enter it together with your Atlassian email.',
    'settings.bbHowAccess': 'Access token (workspace, project or repository): Bitbucket → settings → Access tokens. Leave the email empty.',
    'settings.bbHowScopes': 'Permissions: repositories read (write too, if AI agents push), pull requests read (write for agents), pipelines read (so an agent can explain a failed build) and webhooks read and write. API token scopes:',
    'settings.bbSync': 'Sync repositories and webhooks',
    'settings.bbSynced': '{n} repositories, {h} webhooks refreshed',
    'settings.bbWebhookFailed': 'Webhook not registered on {repo}: {error}',
    'settings.bbReconnectHint': 'To rotate the token, connect the same workspace again.',
    'settings.bbWebhookUrl': 'Webhook URL',
    'settings.bbWebhookHint': 'ordi registers this URL on bound repositories (Repository settings → Webhooks, description “ordi”).',
    'settings.bbChecksHint': 'Connected before automations on failed checks? Press Sync once: it adds the build status events to the webhooks.',
    // Slack
    'settings.slackTitle': 'Slack',
    'settings.slackDesc': 'Get notified about events (tasks, deals, invoices) in Slack.',
    'settings.connectSlack': 'Connect Slack',
    'settings.slackConnectedTo': 'Connected to {team}',
    'settings.slackChannelHint': 'The notification channel is chosen in each project’s settings. The assistant in direct messages is switched on in Agents.',
    'settings.slackReconnect': 'Connect again',
    'settings.slackDisconnect': 'Disconnect',
    'settings.slackDisconnectTitle': 'Disconnect Slack',
    'settings.slackDisconnectBody': 'Disconnect Slack? Projects will stop sending notifications until you reconnect, and the assistant stops answering in Slack.',
    'settings.slackConnected': 'Slack connected',
    'settings.slackConnectError': 'Could not connect Slack – please try again.',
    'settings.slackDisconnected': 'Slack disconnected',
    'settings.slackCredentials': 'Credentials of the app',
    'settings.slackAdvanced': 'Advanced (legacy webhook)',
    'settings.slackWebhook': 'Default webhook URL',
    'settings.slackPlaceholder': 'https://hooks.slack.com/services/…',
    'settings.slackNeedsManage': 'Requires the “Manage settings” permission to edit.',
    'settings.slackSaved': 'Slack webhook saved',
    'settings.slackRemoved': 'Slack webhook removed',
    // Webhooks
    'settings.webhooksDesc': 'Send a signed POST to your endpoint when events happen.',
    'settings.webhooksActive': '{n} active',
    'settings.addWebhook': 'Add webhook',
    'settings.webhookSecret': 'Signing secret',
    'settings.webhookSecretHint': 'Sent as a signature header; store it to verify payloads.',
    'settings.webhookEvents': 'Events',
    'settings.selectEvents': 'Select at least one event.',
    'settings.deleteWebhook': 'Delete webhook',
    'settings.deleteWebhookBody': 'Delete this webhook? Deliveries will stop immediately.',
  },
  uk: {
    'settings.integrationsDesc': 'Підключіть GitHub, Bitbucket, Slack і Doppler та надсилайте вихідні вебхуки.',
    // GitHub
    'settings.stateConnected': 'Підключено',
    'settings.stateReady': 'OAuth-застосунок готовий',
    'settings.stateNone': 'Не налаштовано',
    'settings.setupOauth': 'Налаштувати OAuth-застосунок',
    'settings.githubTitle': 'GitHub',
    'settings.githubDesc': 'Звʼяжіть репозиторії з проєктами – гілки та PR-и зʼявляться в задачах.',
    'settings.connectGithub': 'Підключити GitHub',
    'settings.advancedToken': 'Розширено: підключення через токен',
    'settings.connectedGithub': 'GitHub підключено.',
    'settings.repoLinkHint': 'Привʼязка репозиторіїв до проєкту – у налаштуваннях конкретного проєкту.',
    'settings.connect': 'Підключити',
    'settings.tokenPlaceholder': 'ghp_…',
    'settings.instancePlaceholder': 'https://git.company.com',
    'settings.githubConnected': 'GitHub підключено',
    'settings.githubConnectError': 'Не вдалося підключити GitHub – спробуйте ще раз.',
    'settings.deleteConnection': 'Видалити підключення',
    'settings.deleteConnectionBody': 'Видалити це git-підключення? Повʼязані репозиторії перестануть синхронізуватися.',
    // GitHub App
    'settings.ghAppReady': 'App готовий',
    'settings.ghAppCreate': 'Створити GitHub App',
    'settings.ghAppCreateHint': 'Один клік створює GitHub App для цього воркспейсу – вебхук і права вже налаштовані, секрети копіювати не треба.',
    'settings.ghAppOrg': 'Організація (необовʼязково)',
    'settings.ghAppOrgPlaceholder': 'my-company',
    'settings.ghAppOrgHint': 'Залиште порожнім, щоб створити застосунок на особистому акаунті.',
    'settings.ghAppInstall': 'Встановити',
    'settings.ghAppManageRepos': 'Обрати репозиторії',
    'settings.continueInBrowser': 'Продовжіть у браузері – сторінка оновиться, коли повернетеся.',
    'settings.ghAppInstallHint': 'Встановіть застосунок на організацію чи акаунт і оберіть репозиторії – вони синхронізуються автоматично.',
    'settings.ghAppCreated': 'GitHub App створено – тепер встановіть його',
    'settings.ghAppInstalled': 'GitHub App встановлено, репозиторії синхронізовано',
    'settings.ghAppError': 'Не вдалося налаштувати GitHub App – спробуйте ще раз.',
    'settings.ghAppBadgeApp': 'app',
    'settings.ghAppAgentPerms': 'AI-агенти пушать гілки та відкривають пулреквести через цей застосунок, тому він просить права «Contents: write» і «Pull requests: write». GitHub попросить власника кожної інсталяції підтвердити нові права – доки цього не зроблять, пуші агентів не проходитимуть.',
    'settings.ghAppOpenSettings': 'Відкрити застосунок на GitHub',
    'settings.ghAccessTitle': 'GitHub App потребує оновлення',
    'settings.ghAccessUntil': 'Решта працює як раніше. Доки цього не зроблено:',
    'settings.ghCostChecks': 'ordi не дізнається про невдалі збірки: їх ніхто не пояснює, а автоматизації на них не запускаються.',
    'settings.ghCostActions': 'ordi не може читати журнали невдалих завдань збірки, тому агент пояснює її лише з того, що кажуть самі перевірки.',
    'settings.ghCostContents': 'Агенти не можуть клонувати репозиторій чи пушити свою гілку.',
    'settings.ghCostPullRequests': 'Агенти не можуть відкривати пулреквести.',
    'settings.ghCostPush': 'Нові гілки й коміти не зʼявляються в задачах.',
    'settings.ghCostPullRequestEvent': 'Пулреквести не зʼявляються в задачах, а автоматизації на них не запускаються.',
    'settings.ghAccessApp': 'На сторінці застосунку, у розділі Permissions & events, задайте це і збережіть:',
    'settings.ghAccessSubscribe': 'Підписатися на: {event}',
    'settings.ghAccessOpenApp': 'Відкрити Permissions & events',
    'settings.ghAccessApprove': 'Підтвердьте нові права для кожного акаунта. GitHub показує запит на сторінці інсталяції та надсилає його власнику поштою:',
    'settings.ghAccessCheck': 'Перевірити ще раз',
    'settings.ghAppWebhookUrl': 'Webhook URL',
    'settings.ghAppWebhookHint': 'Куди цей інстанс чекає доставки від GitHub. Якщо в налаштуваннях застосунку на GitHub інший Webhook URL (застосунок, створений з іншого хоста, зберігає той хост), кожна доставка отримує 404 і нічого не привʼязується до задач – вставте туди цей і зробіть redeliver.',
    'settings.ghAppWebhookCopied': 'Webhook URL скопійовано',
    // Bitbucket
    'settings.bitbucketTitle': 'Bitbucket',
    'settings.bitbucketDesc': 'Привʼяжіть репозиторії Bitbucket Cloud до проєктів – гілки й PR зʼявляться в задачах.',
    'settings.bbIntro': 'Підключіть воркспейс Bitbucket Cloud токеном. ordi сам реєструє вебхук на кожному репозиторії, який ви привʼяжете до проєкту – нічого не треба копіювати вручну.',
    'settings.bbWorkspace': 'Воркспейс',
    'settings.bbWorkspacePlaceholder': 'my-team',
    'settings.bbWorkspaceHint': 'Slug з адреси bitbucket.org/<workspace>.',
    'settings.bbEmail': 'Email Atlassian',
    'settings.bbEmailHint': 'Для API-токена. Для access-токена воркспейсу чи репозиторію залиште порожнім.',
    'settings.bbToken': 'Токен',
    'settings.bbConnect': 'Підключити Bitbucket',
    'settings.bbConnected': 'Воркспейс Bitbucket підключено – знайдено репозиторіїв: {n}',
    'settings.bbReconnected': 'Токен оновлено – знайдено репозиторіїв: {n}',
    'settings.bbConnectError': 'Не вдалося підключити Bitbucket',
    'settings.bbHowTo': 'Який токен і з якими правами?',
    'settings.bbHowApi': 'API-токен (будь-який тариф): створіть на',
    'settings.bbHowApi2': '– «Create API token with scopes», застосунок Bitbucket. Вводьте разом з email Atlassian.',
    'settings.bbHowAccess': 'Access-токен (воркспейсу, проєкту чи репозиторію): Bitbucket → налаштування → Access tokens. Email залиште порожнім.',
    'settings.bbHowScopes': 'Права: репозиторії – читання (і запис, якщо AI-агенти пушать), pull requests – читання (запис для агентів), pipelines – читання (щоб агент міг пояснити невдалу збірку), вебхуки – читання й запис. Скоупи API-токена:',
    'settings.bbSync': 'Синхронізувати репозиторії й вебхуки',
    'settings.bbSynced': 'Репозиторіїв: {n}, оновлено вебхуків: {h}',
    'settings.bbWebhookFailed': 'Вебхук не зареєстровано на {repo}: {error}',
    'settings.bbReconnectHint': 'Щоб змінити токен, підключіть той самий воркспейс ще раз.',
    'settings.bbWebhookUrl': 'Webhook URL',
    'settings.bbWebhookHint': 'ordi реєструє цю адресу на привʼязаних репозиторіях (Repository settings → Webhooks, опис «ordi»).',
    'settings.bbChecksHint': 'Підключили до появи автоматизацій на невдалі перевірки? Натисніть синхронізацію один раз: вона додасть до вебхуків події статусу збірки.',
    // Slack
    'settings.slackTitle': 'Slack',
    'settings.slackDesc': 'Отримуйте сповіщення про події (задачі, угоди, інвойси) у Slack.',
    'settings.connectSlack': 'Підключити Slack',
    'settings.slackConnectedTo': 'Підключено до {team}',
    'settings.slackChannelHint': 'Канал для сповіщень обирається в налаштуваннях кожного проєкту. Асистент в особистих повідомленнях вмикається в «Агентах».',
    'settings.slackReconnect': 'Підключити знову',
    'settings.slackDisconnect': 'Відключити',
    'settings.slackDisconnectTitle': 'Відключити Slack',
    'settings.slackDisconnectBody': 'Відключити Slack? Проєкти перестануть надсилати сповіщення, доки ви не підключите знову, а асистент перестане відповідати в Slack.',
    'settings.slackConnected': 'Slack підключено',
    'settings.slackConnectError': 'Не вдалося підключити Slack – спробуйте ще раз.',
    'settings.slackDisconnected': 'Slack відключено',
    'settings.slackCredentials': 'Облікові дані застосунку',
    'settings.slackAdvanced': 'Розширено (застарілий webhook)',
    'settings.slackWebhook': 'Типовий webhook URL',
    'settings.slackPlaceholder': 'https://hooks.slack.com/services/…',
    'settings.slackNeedsManage': 'Для редагування потрібен дозвіл «Керування налаштуваннями».',
    'settings.slackSaved': 'Slack webhook збережено',
    'settings.slackRemoved': 'Slack webhook видалено',
    // Webhooks
    'settings.webhooksDesc': 'Надсилаємо підписаний POST на ваш ендпоінт, коли стаються події.',
    'settings.webhooksActive': 'Активних: {n}',
    'settings.addWebhook': 'Додати вебхук',
    'settings.webhookSecret': 'Секрет підпису',
    'settings.webhookSecretHint': 'Надсилається як заголовок підпису; збережіть, щоб перевіряти запити.',
    'settings.webhookEvents': 'Події',
    'settings.selectEvents': 'Оберіть щонайменше одну подію.',
    'settings.deleteWebhook': 'Видалити вебхук',
    'settings.deleteWebhookBody': 'Видалити цей вебхук? Доставки зупиняться негайно.',
  },
});

interface GitConnection {
  id: string; provider?: string | null; status?: string | null; instanceUrl?: string | null;
  kind?: 'app' | 'token'; accountLogin?: string | null; createdAt?: string;
}
interface GithubAppStatus { configured: boolean; slug: string | null; htmlUrl: string | null; installUrl: string | null; webhookUrl: string }

interface GithubAppMissing { permissions: { name: string; access: string }[]; events: string[] }
interface GithubAppAccess {
  app: (GithubAppMissing & { settingsUrl: string }) | null;
  installations: (GithubAppMissing & { id: string; account: string; url: string })[];
}

/** As GitHub's own page names them: it is in English whatever the app's language. */
const GH_NAMES: Record<string, string> = {
  contents: 'Contents', metadata: 'Metadata', pull_requests: 'Pull requests', checks: 'Checks', actions: 'Actions',
  push: 'Push', pull_request: 'Pull request', check_suite: 'Check suite',
};
const GH_ACCESS: Record<string, string> = { read: 'Read-only', write: 'Read and write' };

/**
 * An app from before ordi used the results of checks keeps its old
 * permissions until a person changes them on GitHub and each account's owner
 * approves. Shown only while something is missing.
 */
function GithubAppAccessNotice() {
  const t = useT();
  const qc = useQueryClient();
  const access = useQuery({ queryKey: ['githubAppAccess'], queryFn: () => api.get<GithubAppAccess>('/integrations/github-app/access') });
  const check = useMutation({
    mutationFn: () => api.get<GithubAppAccess>('/integrations/github-app/access?refresh=1'),
    onSuccess: (fresh) => qc.setQueryData(['githubAppAccess'], fresh),
    onError: () => toast.error(t('settings.saveFailed')),
  });
  const app = access.data?.app ?? null;
  const installations = access.data?.installations ?? [];
  if (!app && !installations.length) return null;
  const costs = githubAppCosts(app ? [app, ...installations] : installations);
  const link = 'inline-flex items-center gap-1 text-primary hover:underline';
  return (
    <div className="mt-3 rounded-md border border-border bg-surface px-3 py-2.5 text-xs text-muted-foreground">
      <div className="text-[13px] font-medium text-foreground">{t('settings.ghAccessTitle')}</div>
      <p className="mt-1">{t('settings.ghAccessUntil')}</p>
      <ul className="mt-1 list-disc pl-5">{costs.map((k) => <li key={k}>{t(k)}</li>)}</ul>
      <ol className="mt-2 list-decimal space-y-2 pl-5">
        {app && (
          <li>
            {t('settings.ghAccessApp')}
            <ul className="mt-1 list-disc pl-4 text-foreground">
              {app.permissions.map((p) => <li key={p.name}>{GH_NAMES[p.name] ?? p.name}: {GH_ACCESS[p.access] ?? p.access}</li>)}
              {app.events.map((e) => <li key={e}>{t('settings.ghAccessSubscribe').replace('{event}', GH_NAMES[e] ?? e)}</li>)}
            </ul>
            <a href={app.settingsUrl} target="_blank" rel="noreferrer noopener" className={cn(link, 'mt-1')}>{t('settings.ghAccessOpenApp')} <ExternalLink size={11} /></a>
          </li>
        )}
        {installations.length > 0 && (
          <li>
            {t('settings.ghAccessApprove')}{' '}
            {installations.map((i, n) => (
              <span key={i.id}>{n > 0 && ', '}<a href={i.url} target="_blank" rel="noreferrer noopener" className={link}>{i.account || i.id} <ExternalLink size={11} /></a></span>
            ))}
          </li>
        )}
      </ol>
      <Button size="sm" variant="outline" className="mt-2" onClick={() => check.mutate()} disabled={check.isPending}>
        {check.isPending ? <Spinner /> : <RefreshCw size={13} />} {t('settings.ghAccessCheck')}
      </Button>
    </div>
  );
}

/**
 * The GitHub manifest flow requires a real form POST (not fetch): the browser
 * navigates to GitHub carrying the manifest, GitHub creates the app and
 * redirects back to the API's setup callback.
 */
function postManifestToGithub(actionUrl: string, manifest: string): void {
  const form = document.createElement('form');
  form.method = 'post';
  form.action = actionUrl;
  const input = document.createElement('input');
  input.type = 'hidden';
  input.name = 'manifest';
  input.value = manifest;
  form.appendChild(input);
  document.body.appendChild(form);
  form.submit();
}
interface Webhook { id: string; url?: string | null; active?: boolean; eventTypes?: string[] }
interface WorkspaceFull { integrations?: { slackWebhookUrl?: string | null } }

function providerIcon(provider?: string | null) {
  if (provider === 'github') return <Github size={15} />;
  if (provider === 'bitbucket') return <BitbucketIcon size={15} />;
  return <GitBranch size={15} />;
}

/* ─────────────── GitHub ─────────────── */

function GitHubCard() {
  const t = useT();
  const qc = useQueryClient();
  const oauth = useQuery({ queryKey: ['gitOAuthStatus'], queryFn: () => api.get<{ configured: boolean }>('/integrations/git/oauth/status') });
  const ghApp = useQuery({ queryKey: ['githubAppStatus'], queryFn: () => api.get<GithubAppStatus>('/integrations/github-app/status') });
  const connections = useQuery({ queryKey: ['gitConnections'], queryFn: () => api.get<{ data: GitConnection[] }>('/integrations/git/connections') });
  // Bitbucket workspaces have their own card.
  const conns = (connections.data?.data ?? []).filter((c) => c.provider !== 'bitbucket');
  const configured = oauth.data?.configured;
  const appConfigured = ghApp.data?.configured;
  const githubConnected = conns.some((c) => c.provider === 'github');
  // The app is private (manifest `public: false`), so GitHub lets it live on
  // its owner account only: once installed, the same URL opens that
  // installation's repository picker rather than installing anything anew.
  const appInstalled = conns.some((c) => c.kind === 'app');

  const [connecting, setConnecting] = useState(false);
  const [tokenOpen, setTokenOpen] = useState(false);
  const refreshGithub = () => {
    for (const key of ['gitOAuthStatus', 'githubAppStatus', 'gitConnections']) qc.invalidateQueries({ queryKey: [key] });
  };
  const [conn, setConn] = useState({ provider: 'github', instanceUrl: '', token: '' });
  const [toDelete, setToDelete] = useState<GitConnection | null>(null);
  const [appOrg, setAppOrg] = useState('');
  const [creatingApp, setCreatingApp] = useState(false);

  const connect = async () => {
    setConnecting(true);
    try {
      const { url } = await api.get<{ url: string }>('/integrations/git/oauth/start');
      if (startExternalFlow(url, refreshGithub)) { setConnecting(false); toast(t('settings.continueInBrowser')); }
    } catch {
      setConnecting(false);
      toast.error(t('settings.githubConnectError'));
    }
  };

  const createApp = async () => {
    setCreatingApp(true);
    try {
      const { actionUrl, manifest, launchUrl } = await api.post<{ actionUrl: string; manifest: string; launchUrl: string }>(
        '/integrations/github-app/manifest',
        { organization: appOrg.trim() || undefined },
      );
      // GitHub takes the manifest as a form POST, which the system browser
      // cannot be handed – on desktop it opens an API page that posts it.
      if (isTauri) {
        startExternalFlow(launchUrl, refreshGithub);
        setCreatingApp(false);
        toast(t('settings.continueInBrowser'));
        return;
      }
      postManifestToGithub(actionUrl, manifest);
    } catch {
      setCreatingApp(false);
      toast.error(t('settings.ghAppError'));
    }
  };

  const addConn = useMutation({
    mutationFn: () => api.post('/integrations/git/connections', {
      provider: conn.provider,
      instanceUrl: conn.instanceUrl || undefined,
      credentials: { token: conn.token },
    }),
    onSuccess: () => {
      setConn({ provider: 'github', instanceUrl: '', token: '' });
      setTokenOpen(false);
      qc.invalidateQueries({ queryKey: ['gitConnections'] });
      toast(t('common.saved'));
    },
    onError: () => toast.error(t('settings.saveFailed')),
  });

  const del = useMutation({
    mutationFn: (id: string) => api.del(`/integrations/git/connections/${id}`),
    onSuccess: () => { setToDelete(null); qc.invalidateQueries({ queryKey: ['gitConnections'] }); toast(t('settings.remove')); },
    onError: () => { setToDelete(null); toast.error(t('settings.saveFailed')); },
  });

  return (
    <div>
      <div className="flex flex-wrap items-center gap-3">
        {oauth.isSuccess && ghApp.isSuccess && (
          <StatusChip tone={githubConnected ? 'ok' : (appConfigured || configured) ? 'muted' : 'off'}>
            {githubConnected ? t('settings.stateConnected')
              : appConfigured ? t('settings.ghAppReady')
                : configured ? t('settings.stateReady') : t('settings.stateNone')}
          </StatusChip>
        )}
        {appConfigured && ghApp.data?.installUrl && (
          <Button
            size="sm"
            variant={appInstalled ? 'outline' : undefined}
            onClick={() => {
              if (startExternalFlow(ghApp.data!.installUrl!, refreshGithub)) toast(t('settings.continueInBrowser'));
            }}
          >
            <Github size={14} /> {t(appInstalled ? 'settings.ghAppManageRepos' : 'settings.ghAppInstall')}
          </Button>
        )}
      </div>

      {/* The GitHub App is the primary path: created from here via the
          manifest flow, so the webhook URL, secret and permissions are all
          registered by GitHub itself – nothing to copy by hand. */}
      {ghApp.isSuccess && !appConfigured && (
        <div className="mt-3 border-t border-border pt-3">
          <p className="text-xs text-muted-foreground">{t('settings.ghAppCreateHint')}</p>
          <form
            className="mt-2 flex flex-wrap items-end gap-2"
            onSubmit={(e) => { e.preventDefault(); void createApp(); }}
          >
            <Field label={t('settings.ghAppOrg')} className="w-44">
              <Input value={appOrg} onChange={(e) => setAppOrg(e.target.value)} placeholder={t('settings.ghAppOrgPlaceholder')} />
            </Field>
            <Button type="submit" size="sm" disabled={creatingApp}>
              {creatingApp ? <Spinner /> : <Github size={14} />} {t('settings.ghAppCreate')}
            </Button>
          </form>
          <p className="mt-1 text-[11px] text-faint">{t('settings.ghAppOrgHint')}</p>
        </div>
      )}
      {appConfigured && conns.length === 0 && (
        <p className="mt-3 border-t border-border pt-3 text-xs text-muted-foreground">{t('settings.ghAppInstallHint')}</p>
      )}
      {appConfigured && <GithubAppAccessNotice />}
      {/* The agent slice raised the app's permissions; an existing installation
          keeps the old ones until its owner accepts (plan 2026-09-05-001 R37). */}
      {appConfigured && (
        <p className="mt-3 border-t border-border pt-3 text-xs text-muted-foreground">
          {t('settings.ghAppAgentPerms')}
          {ghApp.data?.htmlUrl && (
            <>
              {' '}
              <a href={ghApp.data.htmlUrl} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-1 text-primary hover:underline">
                {t('settings.ghAppOpenSettings')} <ExternalLink size={11} />
              </a>
            </>
          )}
        </p>
      )}
      {/* The manifest registered the webhook URL from this instance's API_URL;
          GitHub shows its own copy under the app's settings. When the two
          differ, deliveries 404 silently – so the expected one is shown here. */}
      {appConfigured && ghApp.data?.webhookUrl && (
        <div className="mt-3 border-t border-border pt-3">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-faint">{t('settings.ghAppWebhookUrl')}</div>
          <div className="mt-1.5 flex items-center gap-2">
            <code className="min-w-0 flex-1 truncate rounded-md border border-border bg-surface px-2.5 py-1.5 font-mono text-[12px]">{ghApp.data.webhookUrl}</code>
            <Button size="sm" variant="outline" onClick={() => { void navigator.clipboard?.writeText(ghApp.data!.webhookUrl); toast(t('settings.ghAppWebhookCopied')); }}>
              <Copy size={13} />
            </Button>
          </div>
          <p className="mt-1 text-[11px] text-faint">{t('settings.ghAppWebhookHint')}</p>
        </div>
      )}

      {/* Legacy: the per-user OAuth app. Still works, no longer promoted. */}
      {oauth.isSuccess && configured && !githubConnected && (
        <div className="mt-3 border-t border-border pt-3">
          <Button size="sm" variant="outline" onClick={connect} disabled={connecting}>
            {connecting ? <Spinner /> : <Github size={14} />} {t('settings.connectGithub')}
          </Button>
        </div>
      )}
      {oauth.isSuccess && !configured && (
        <Disclosure label={t('settings.setupOauth')} className="mt-3 border-t border-border pt-3">
          <OAuthCredentials provider="github" callbackPath="/api/v1/integrations/git/oauth/callback" />
        </Disclosure>
      )}

      {/* Existing connections */}
      {conns.length > 0 && (
        <RowList className="mt-3">
          {conns.map((c) => (
            <div key={c.id} className="flex items-center gap-3 border-b border-border px-3 py-2.5 last:border-0">
              <span className="text-muted-foreground">{providerIcon(c.provider)}</span>
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13px]">
                  {c.kind === 'app' && c.accountLogin
                    ? <>{c.accountLogin} <Badge>{t('settings.ghAppBadgeApp')}</Badge></>
                    : <>{c.provider ?? 'git'} · <span className="text-muted-foreground">{c.instanceUrl ?? 'github.com'}</span></>}
                </div>
                {c.createdAt && <div className="text-[11px] text-faint">{fmtDate(c.createdAt)}</div>}
              </div>
              <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                <span className={cn('h-1.5 w-1.5 rounded-full', c.status === 'connected' ? 'bg-success' : 'bg-faint')} />
                {c.status ?? 'connected'}
              </span>
              <IconButton size="sm" onClick={() => setToDelete(c)} title={t('settings.deleteConnection')}>
                <Trash2 size={14} />
              </IconButton>
            </div>
          ))}
        </RowList>
      )}
      {conns.length > 0 && (
        <p className="mt-2 text-[11px] text-faint">{t('settings.repoLinkHint')}</p>
      )}

      {/* Advanced: token accordion */}
      <div className="mt-3 border-t border-border pt-3">
        <button
          type="button"
          onClick={() => setTokenOpen((o) => !o)}
          aria-expanded={tokenOpen}
          className="flex items-center gap-1 text-[13px] text-muted-foreground transition-colors hover:text-foreground"
        >
          <ChevronRight size={14} className={cn('transition-transform duration-[250ms] ease-smooth-out', tokenOpen && 'rotate-90')} />
          {t('settings.advancedToken')}
        </button>
        <div className={cn('grid transition-[grid-template-rows] duration-[250ms] ease-smooth-out', tokenOpen ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]')}>
          <div className="overflow-hidden">
            <form
              className="flex flex-wrap items-end gap-2 pt-3"
              onSubmit={(e) => { e.preventDefault(); if (conn.token) addConn.mutate(); }}
            >
              <Field label={t('settings.provider')} className="w-28">
                <Select value={conn.provider} onChange={(e) => setConn((c) => ({ ...c, provider: e.target.value }))} className="w-full">
                  {GIT_PROVIDERS.map((p) => <option key={p} value={p}>{p}</option>)}
                </Select>
              </Field>
              <Field label={t('settings.instanceUrl')} className="w-44">
                <Input value={conn.instanceUrl} onChange={(e) => setConn((c) => ({ ...c, instanceUrl: e.target.value }))} placeholder={t('settings.instancePlaceholder')} />
              </Field>
              <Field label={t('settings.token')} className="w-40">
                <Input value={conn.token} onChange={(e) => setConn((c) => ({ ...c, token: e.target.value }))} type="password" placeholder={t('settings.tokenPlaceholder')} />
              </Field>
              <Button type="submit" size="sm" disabled={!conn.token || addConn.isPending}>
                {addConn.isPending ? <Spinner /> : <Plus size={14} />} {t('settings.connect')}
              </Button>
            </form>
          </div>
        </div>
      </div>

      <ConfirmDialog
        open={!!toDelete}
        onClose={() => setToDelete(null)}
        onConfirm={() => toDelete && del.mutate(toDelete.id)}
        title={t('settings.deleteConnection')}
        body={t('settings.deleteConnectionBody')}
        confirmLabel={t('common.delete')}
        danger
        pending={del.isPending}
      />
    </div>
  );
}

/* ─────────────── Bitbucket ─────────────── */

interface BitbucketConnectResult {
  id: string; created: boolean; repos: number;
  webhookFailures?: { repository: string; error: string }[];
}
interface BitbucketSyncResult {
  repos: number; added: number; webhooks: number;
  webhookFailures?: { repository: string; error: string }[];
}

const BB_API_TOKEN_SCOPES = [
  'read:repository:bitbucket', 'write:repository:bitbucket',
  'read:pullrequest:bitbucket', 'write:pullrequest:bitbucket',
  'read:pipeline:bitbucket',
  'read:webhook:bitbucket', 'write:webhook:bitbucket',
];

/**
 * Bitbucket Cloud: one connection per workspace, made with a pasted token.
 * There is no app to install, so webhooks are registered per repository by
 * the server when a repository is bound to a project (and refreshed by Sync).
 */
function BitbucketCard() {
  const t = useT();
  const qc = useQueryClient();
  const connections = useQuery({ queryKey: ['gitConnections'], queryFn: () => api.get<{ data: GitConnection[] }>('/integrations/git/connections') });
  const status = useQuery({ queryKey: ['bitbucketStatus'], queryFn: () => api.get<{ webhookUrl: string }>('/integrations/bitbucket/status') });
  const conns = (connections.data?.data ?? []).filter((c) => c.provider === 'bitbucket');
  const [form, setForm] = useState({ workspace: '', email: '', token: '' });
  const [toDelete, setToDelete] = useState<GitConnection | null>(null);

  const reportHookFailures = (failures?: { repository: string; error: string }[]) => {
    for (const f of failures ?? []) {
      toast.error(t('settings.bbWebhookFailed').replace('{repo}', f.repository).replace('{error}', f.error));
    }
  };

  const connect = useMutation({
    mutationFn: () => api.post<BitbucketConnectResult>('/integrations/bitbucket/connections', {
      workspace: form.workspace.trim(),
      email: form.email.trim() || undefined,
      token: form.token.trim(),
    }),
    onSuccess: (r) => {
      setForm({ workspace: '', email: '', token: '' });
      qc.invalidateQueries({ queryKey: ['gitConnections'] });
      qc.invalidateQueries({ queryKey: ['git-connections'] });
      toast((r.created ? t('settings.bbConnected') : t('settings.bbReconnected')).replace('{n}', String(r.repos)));
      reportHookFailures(r.webhookFailures);
    },
    onError: (e: unknown) => toast.error(e instanceof ApiError ? e.message : t('settings.bbConnectError')),
  });

  const sync = useMutation({
    mutationFn: (id: string) => api.post<BitbucketSyncResult>(`/integrations/bitbucket/connections/${id}/sync`, {}),
    onSuccess: (r) => {
      toast(t('settings.bbSynced').replace('{n}', String(r.repos)).replace('{h}', String(r.webhooks)));
      reportHookFailures(r.webhookFailures);
    },
    onError: (e: unknown) => toast.error(e instanceof ApiError ? e.message : t('settings.saveFailed')),
  });

  const del = useMutation({
    mutationFn: (id: string) => api.del(`/integrations/git/connections/${id}`),
    onSuccess: () => {
      setToDelete(null);
      qc.invalidateQueries({ queryKey: ['gitConnections'] });
      qc.invalidateQueries({ queryKey: ['git-connections'] });
      toast(t('settings.remove'));
    },
    onError: () => { setToDelete(null); toast.error(t('settings.saveFailed')); },
  });

  const canSubmit = form.workspace.trim() && form.token.trim() && !connect.isPending;

  return (
    <div>
      {connections.isSuccess && (
        <StatusChip tone={conns.length > 0 ? 'ok' : 'off'}>
          {conns.length > 0 ? t('settings.stateConnected') : t('settings.stateNone')}
        </StatusChip>
      )}

      {conns.length > 0 && (
        <>
          <RowList className="mt-3">
            {conns.map((c) => (
              <div key={c.id} className="flex items-center gap-3 border-b border-border px-3 py-2.5 last:border-0">
                <span className="text-muted-foreground"><BitbucketIcon size={15} /></span>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px]">
                    {c.accountLogin ?? 'bitbucket'} <span className="text-muted-foreground">· bitbucket.org</span>
                  </div>
                  {c.createdAt && <div className="text-[11px] text-faint">{fmtDate(c.createdAt)}</div>}
                </div>
                <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                  <span className={cn('h-1.5 w-1.5 rounded-full', c.status === 'connected' ? 'bg-success' : 'bg-faint')} />
                  {c.status ?? 'connected'}
                </span>
                <IconButton size="sm" onClick={() => sync.mutate(c.id)} disabled={sync.isPending} title={t('settings.bbSync')}>
                  {sync.isPending && sync.variables === c.id ? <Spinner /> : <RefreshCw size={14} />}
                </IconButton>
                <IconButton size="sm" onClick={() => setToDelete(c)} title={t('settings.deleteConnection')}>
                  <Trash2 size={14} />
                </IconButton>
              </div>
            ))}
          </RowList>
          <p className="mt-2 text-[11px] text-faint">{t('settings.repoLinkHint')} {t('settings.bbReconnectHint')} {t('settings.bbChecksHint')}</p>
        </>
      )}

      <div className="mt-3 border-t border-border pt-3">
        <p className="text-xs text-muted-foreground">{t('settings.bbIntro')}</p>
        <form
          className="mt-3 grid gap-3 sm:grid-cols-2"
          onSubmit={(e) => { e.preventDefault(); if (canSubmit) connect.mutate(); }}
        >
          <Field label={t('settings.bbWorkspace')}>
            <Input value={form.workspace} onChange={(e) => setForm((f) => ({ ...f, workspace: e.target.value }))} placeholder={t('settings.bbWorkspacePlaceholder')} />
            <span className="mt-1 block text-[11px] text-faint">{t('settings.bbWorkspaceHint')}</span>
          </Field>
          <Field label={t('settings.bbEmail')}>
            <Input type="email" value={form.email} onChange={(e) => setForm((f) => ({ ...f, email: e.target.value }))} placeholder="you@company.com" />
            <span className="mt-1 block text-[11px] text-faint">{t('settings.bbEmailHint')}</span>
          </Field>
          <Field label={t('settings.bbToken')} className="sm:col-span-2">
            <Input type="password" value={form.token} onChange={(e) => setForm((f) => ({ ...f, token: e.target.value }))} placeholder="ATATT…" autoComplete="off" />
          </Field>
          <div className="sm:col-span-2">
            <Button type="submit" size="sm" disabled={!canSubmit}>
              {connect.isPending ? <Spinner /> : <BitbucketIcon size={14} />} {t('settings.bbConnect')}
            </Button>
          </div>
        </form>

        <Disclosure label={t('settings.bbHowTo')} className="mt-3">
          <ul className="mt-2 list-disc space-y-1.5 pl-5 text-xs text-muted-foreground">
            <li>
              {t('settings.bbHowApi')}{' '}
              <a href="https://id.atlassian.com/manage-profile/security/api-tokens" target="_blank" rel="noreferrer noopener" className="text-primary hover:underline">id.atlassian.com</a>
              {' '}{t('settings.bbHowApi2')}
            </li>
            <li>{t('settings.bbHowAccess')}</li>
            <li>
              {t('settings.bbHowScopes')}{' '}
              <span className="font-mono text-[11px] text-foreground">{BB_API_TOKEN_SCOPES.join(', ')}</span>
            </li>
          </ul>
        </Disclosure>
      </div>

      {status.data?.webhookUrl && (
        <div className="mt-3 border-t border-border pt-3">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-faint">{t('settings.bbWebhookUrl')}</div>
          <div className="mt-1.5 flex items-center gap-2">
            <code className="min-w-0 flex-1 truncate rounded-md border border-border bg-surface px-2.5 py-1.5 font-mono text-[12px]">{status.data.webhookUrl}</code>
            <Button size="sm" variant="outline" onClick={() => { void navigator.clipboard?.writeText(status.data!.webhookUrl); toast(t('settings.ghAppWebhookCopied')); }}>
              <Copy size={13} />
            </Button>
          </div>
          <p className="mt-1 text-[11px] text-faint">{t('settings.bbWebhookHint')}</p>
        </div>
      )}

      <ConfirmDialog
        open={!!toDelete}
        onClose={() => setToDelete(null)}
        onConfirm={() => toDelete && del.mutate(toDelete.id)}
        title={t('settings.deleteConnection')}
        body={t('settings.deleteConnectionBody')}
        confirmLabel={t('common.delete')}
        danger
        pending={del.isPending}
      />
    </div>
  );
}

/* ─────────────── Slack ─────────────── */

interface SlackStatus { configured: boolean; connected: boolean; teamName?: string | null }

/** `credentials`: come for the app's credentials, so they are open. */
function SlackCard({ credentials }: { credentials: boolean }) {
  const t = useT();
  const can = useCan();
  const qc = useQueryClient();
  const canManage = can('integrations.manage') || can('settings.manage');

  const status = useQuery({ queryKey: ['slackStatus'], queryFn: () => api.get<SlackStatus>('/integrations/slack/status') });
  const configured = status.data?.configured;
  const connected = status.data?.connected;
  const teamName = status.data?.teamName;

  const [connecting, setConnecting] = useState(false);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const connect = async () => {
    setConnecting(true);
    try {
      const { url } = await api.get<{ url: string }>('/integrations/slack/oauth/start');
      if (startExternalFlow(url, () => qc.invalidateQueries({ queryKey: ['slackStatus'] }))) {
        setConnecting(false);
        toast(t('settings.continueInBrowser'));
      }
    } catch {
      setConnecting(false);
      toast.error(t('settings.slackConnectError'));
    }
  };

  const disconnect = useMutation({
    mutationFn: () => api.del('/integrations/slack'),
    onSuccess: () => {
      setConfirmDisconnect(false);
      qc.invalidateQueries({ queryKey: ['slackStatus'] });
      qc.invalidateQueries({ queryKey: MESSENGERS_KEY });
      toast(t('settings.slackDisconnected'));
    },
    onError: () => { setConfirmDisconnect(false); toast.error(t('settings.saveFailed')); },
  });

  // Legacy webhook (advanced accordion)
  const ws = useQuery({
    queryKey: ['workspace-settings-full'],
    queryFn: () => api.get<WorkspaceFull>('/settings/workspace?full=1'),
  });
  const stored = ws.data?.integrations?.slackWebhookUrl ?? '';
  const [value, setValue] = useState('');
  useEffect(() => { setValue(stored); }, [stored]);
  const saveWebhook = useMutation({
    mutationFn: (url: string | null) => api.patch('/settings/workspace', { integrations: { slackWebhookUrl: url } }),
    onSuccess: (_r, url) => {
      qc.invalidateQueries({ queryKey: ['workspace-settings-full'] });
      qc.invalidateQueries({ queryKey: ['workspace-settings'] });
      toast(url ? t('settings.slackSaved') : t('settings.slackRemoved'));
    },
    onError: () => toast.error(t('settings.saveFailed')),
  });
  const webhookDirty = value.trim() !== (stored ?? '');

  return (
    <div>
      <div className="flex flex-wrap items-center gap-3">
        {status.isSuccess && (
          <StatusChip tone={connected ? 'ok' : configured ? 'muted' : 'off'}>
            {connected ? t('settings.stateConnected') : configured ? t('settings.stateReady') : t('settings.stateNone')}
          </StatusChip>
        )}
        {canManage && configured && !connected && (
          <Button size="sm" onClick={connect} disabled={connecting}>
            {connecting ? <Spinner /> : <Slack size={14} />} {t('settings.connectSlack')}
          </Button>
        )}
      </div>

      {status.isSuccess && !configured && (
        <Disclosure label={t('settings.setupOauth')} className="mt-3 border-t border-border pt-3">
          <OAuthCredentials provider="slack" callbackPath="/api/v1/integrations/slack/oauth/callback" />
        </Disclosure>
      )}
      {/* Connected state */}
      {connected && (
        <div className="mt-3">
          <div className="flex items-center gap-3 rounded-md border border-border bg-muted/30 px-3 py-2.5">
            <span className="flex items-center gap-2 text-[13px] font-medium">
              <span className="h-1.5 w-1.5 rounded-full bg-success" />
              {t('settings.slackConnectedTo').replace('{team}', teamName || 'Slack')}
            </span>
            {canManage && (
              <span className="ml-auto flex flex-wrap justify-end gap-1">
                <Button size="sm" variant="ghost" onClick={connect} disabled={connecting}>{connecting ? <Spinner /> : <RefreshCw size={14} />} {t('settings.slackReconnect')}</Button>
                <Button size="sm" variant="ghost" onClick={() => setConfirmDisconnect(true)}><Trash2 size={14} /> {t('settings.slackDisconnect')}</Button>
              </span>
            )}
          </div>
          <p className="mt-2 text-[11px] text-faint">{t('settings.slackChannelHint')}</p>
        </div>
      )}

      {configured && can('settings.manage') && (
        <Disclosure label={t('settings.slackCredentials')} className="mt-3 border-t border-border pt-3" defaultOpen={credentials}>
          <OAuthCredentials provider="slack" callbackPath="/api/v1/integrations/slack/oauth/callback" edit />
        </Disclosure>
      )}

      {/* Advanced: legacy webhook accordion */}
      <div className="mt-3 border-t border-border pt-3">
        <button
          type="button"
          onClick={() => setAdvancedOpen((o) => !o)}
          aria-expanded={advancedOpen}
          className="flex items-center gap-1 text-[13px] text-muted-foreground transition-colors hover:text-foreground"
        >
          <ChevronRight size={14} className={cn('transition-transform duration-[250ms] ease-smooth-out', advancedOpen && 'rotate-90')} />
          {t('settings.slackAdvanced')}
        </button>
        <div className={cn('grid transition-[grid-template-rows] duration-[250ms] ease-smooth-out', advancedOpen ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]')}>
          <div className="overflow-hidden">
            <div className="pt-3">
              <Field label={t('settings.slackWebhook')}>
                <div className="flex items-center gap-2">
                  <Input
                    value={value}
                    onChange={(e) => setValue(e.target.value)}
                    placeholder={t('settings.slackPlaceholder')}
                    disabled={!canManage || ws.isLoading}
                    className="flex-1 font-mono text-[11px]"
                  />
                  {canManage && webhookDirty && (
                    <Button size="sm" onClick={() => saveWebhook.mutate(value.trim() || null)} disabled={saveWebhook.isPending}>
                      {saveWebhook.isPending ? <Spinner /> : null} {t('common.save')}
                    </Button>
                  )}
                  {canManage && !webhookDirty && stored && (
                    <Button size="sm" variant="ghost" onClick={() => saveWebhook.mutate(null)} disabled={saveWebhook.isPending}>
                      <Trash2 size={14} /> {t('settings.remove')}
                    </Button>
                  )}
                </div>
              </Field>
              {!canManage && <p className="mt-1.5 text-[11px] text-faint">{t('settings.slackNeedsManage')}</p>}
            </div>
          </div>
        </div>
      </div>

      <ConfirmDialog
        open={confirmDisconnect}
        onClose={() => setConfirmDisconnect(false)}
        onConfirm={() => disconnect.mutate()}
        title={t('settings.slackDisconnectTitle')}
        body={t('settings.slackDisconnectBody')}
        confirmLabel={t('settings.slackDisconnect')}
        danger
        pending={disconnect.isPending}
      />
    </div>
  );
}

/* ─────────────── Outgoing webhooks ─────────────── */

function WebhooksSection() {
  const t = useT();
  const qc = useQueryClient();
  const webhooks = useQuery({ queryKey: ['webhooks'], queryFn: () => api.get<{ data: Webhook[] }>('/webhooks') });
  const hooks = webhooks.data?.data ?? [];
  const [addOpen, setAddOpen] = useState(false);
  const [toDelete, setToDelete] = useState<Webhook | null>(null);

  const del = useMutation({
    mutationFn: (id: string) => api.del(`/webhooks/${id}`),
    onSuccess: () => { setToDelete(null); qc.invalidateQueries({ queryKey: ['webhooks'] }); toast(t('settings.remove')); },
    onError: () => { setToDelete(null); toast.error(t('settings.saveFailed')); },
  });

  return (
    <div>
      <div className="mb-3 flex justify-end">
        <Button size="sm" variant="outline" onClick={() => setAddOpen(true)}><Plus size={14} /> {t('settings.addWebhook')}</Button>
      </div>

      {webhooks.isLoading ? (
        <Skeleton className="h-14 w-full" />
      ) : hooks.length === 0 ? (
        <p className="text-[13px] text-muted-foreground">{t('settings.noWebhooks')}</p>
      ) : (
        <RowList>
          {hooks.map((h) => (
            <div key={h.id} className="flex items-center gap-3 border-b border-border px-3 py-2.5 last:border-0">
              <span className="min-w-0 flex-1 truncate font-mono text-[11px]">{h.url}</span>
              {h.eventTypes && h.eventTypes.length > 0 && (
                <Badge>{h.eventTypes.length}</Badge>
              )}
              <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                <span className={cn('h-1.5 w-1.5 rounded-full', h.active === false ? 'bg-faint' : 'bg-success')} />
                {h.active === false ? t('settings.off') : t('settings.active')}
              </span>
              <IconButton size="sm" onClick={() => setToDelete(h)} title={t('settings.deleteWebhook')}><Trash2 size={14} /></IconButton>
            </div>
          ))}
        </RowList>
      )}

      <AddWebhookDialog open={addOpen} onClose={() => setAddOpen(false)} />
      <ConfirmDialog
        open={!!toDelete}
        onClose={() => setToDelete(null)}
        onConfirm={() => toDelete && del.mutate(toDelete.id)}
        title={t('settings.deleteWebhook')}
        body={t('settings.deleteWebhookBody')}
        confirmLabel={t('common.delete')}
        danger
        pending={del.isPending}
      />
    </div>
  );
}

function AddWebhookDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useT();
  const qc = useQueryClient();
  const [url, setUrl] = useState('');
  const [secret, setSecret] = useState('');
  const [events, setEvents] = useState<Set<string>>(new Set());
  const firstRun = useRef(true);

  useEffect(() => {
    if (open) { setUrl(''); setSecret(''); setEvents(new Set()); firstRun.current = false; }
  }, [open]);

  const add = useMutation({
    mutationFn: () => api.post('/webhooks', { url: url.trim(), secret: secret.trim(), eventTypes: Array.from(events), active: true }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['webhooks'] }); toast(t('common.saved')); onClose(); },
    onError: () => toast.error(t('settings.saveFailed')),
  });

  const toggle = (e: string) => setEvents((prev) => { const n = new Set(prev); n.has(e) ? n.delete(e) : n.add(e); return n; });
  const valid = url.trim() && secret.trim() && events.size > 0;

  return (
    <Dialog open={open} onClose={onClose} title={t('settings.addWebhook')} width={520}>
      <DialogBody>
        <Field label="URL"><Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://example.com/hooks/ordi" autoFocus /></Field>
        <Field label={t('settings.webhookSecret')}>
          <Input value={secret} onChange={(e) => setSecret(e.target.value)} placeholder="whsec_…" />
          <span className="mt-1 block text-[11px] text-faint">{t('settings.webhookSecretHint')}</span>
        </Field>
        <div>
          <div className="mb-1 flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">{t('settings.webhookEvents')}</span>
            {events.size === 0 && <span className="text-[11px] text-faint">{t('settings.selectEvents')}</span>}
          </div>
          <div className="grid max-h-52 grid-cols-2 gap-x-3 gap-y-1 overflow-y-auto rounded-md border border-border bg-card p-2">
            {EVENT_TYPES.filter((e) => !INTERNAL_EVENT_TYPES.includes(e)).map((e) => (
              <label key={e} className="flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-xs transition-colors hover:bg-muted/60">
                <input type="checkbox" checked={events.has(e)} onChange={() => toggle(e)} className="accent-[hsl(var(--primary))]" />
                <span className="truncate font-mono text-[11px]">{e}</span>
              </label>
            ))}
          </div>
        </div>
        <DialogFooter>
          <Button variant="ghost" size="sm" onClick={onClose}>{t('common.cancel')}</Button>
          <Button size="sm" onClick={() => add.mutate()} disabled={!valid || add.isPending}>
            {add.isPending ? <Spinner /> : <Plus size={14} />} {t('common.add')}
          </Button>
        </DialogFooter>
      </DialogBody>
    </Dialog>
  );
}

/* ─────────────── Panel ─────────────── */

type IntegrationKey = 'github' | 'bitbucket' | 'slack' | 'doppler' | 'webhooks';

/**
 * Integrations as a short list – one row per service with its state – and
 * each one's setup in a side panel, so the page stays scannable however much
 * configuration a single integration carries.
 */
export function IntegrationsPanel() {
  const t = useT();
  const [open, setOpen] = useState<IntegrationKey | null>(null);
  const [toCredentials, setToCredentials] = useState(false);

  // Handle the OAuth return redirect (?git=connected|error). Read from the raw
  // URL on mount, toast, then strip the param via history.replaceState. The
  // integration it came back from opens, so its new state is in view.
  // ?credentials=slack is a link to the app's credentials (SlackMessenger.tsx).
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const git = params.get('git');
    const slack = params.get('slack');
    const ghApp = params.get('githubApp');
    const credentials = params.get('credentials') === 'slack';
    if (git === 'connected') toast(t('settings.githubConnected'));
    else if (git === 'error') toast.error(t('settings.githubConnectError'));
    if (slack === 'connected') toast(t('settings.slackConnected'));
    else if (slack === 'error') toast.error(t('settings.slackConnectError'));
    if (ghApp === 'created') toast(t('settings.ghAppCreated'));
    else if (ghApp === 'installed') toast(t('settings.ghAppInstalled'));
    else if (ghApp === 'error') toast.error(t('settings.ghAppError'));
    if (git || ghApp) setOpen('github');
    else if (slack || credentials) setOpen('slack');
    if (credentials) setToCredentials(true);
    if (git || slack || ghApp || credentials) {
      params.delete('credentials');
      params.delete('git');
      params.delete('slack');
      params.delete('githubApp');
      const q = params.toString();
      window.history.replaceState(null, '', window.location.pathname + (q ? `?${q}` : '') + window.location.hash);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The same queries the panels use (react-query shares them), for the row states.
  const oauth = useQuery({ queryKey: ['gitOAuthStatus'], queryFn: () => api.get<{ configured: boolean }>('/integrations/git/oauth/status') });
  const ghApp = useQuery({ queryKey: ['githubAppStatus'], queryFn: () => api.get<GithubAppStatus>('/integrations/github-app/status') });
  const gitConns = useQuery({ queryKey: ['gitConnections'], queryFn: () => api.get<{ data: GitConnection[] }>('/integrations/git/connections') });
  const slack = useQuery({ queryKey: ['slackStatus'], queryFn: () => api.get<SlackStatus>('/integrations/slack/status') });
  const webhooks = useQuery({ queryKey: ['webhooks'], queryFn: () => api.get<{ data: Webhook[] }>('/webhooks') });
  const doppler = useDopplerConnections();

  const githubConnected = (gitConns.data?.data ?? []).some((c) => c.provider === 'github');
  const bitbucketConnected = (gitConns.data?.data ?? []).some((c) => c.provider === 'bitbucket');
  const hookCount = (webhooks.data?.data ?? []).filter((h) => h.active !== false).length;

  const rows: { key: IntegrationKey; icon: ReactNode; title: string; desc: string; state: ReactNode }[] = [
    {
      key: 'github', icon: <Github size={18} />, title: t('settings.githubTitle'), desc: t('settings.githubDesc'),
      state: oauth.isSuccess && ghApp.isSuccess && gitConns.isSuccess ? (
        <StatusChip tone={githubConnected ? 'ok' : (ghApp.data?.configured || oauth.data?.configured) ? 'muted' : 'off'}>
          {githubConnected ? t('settings.stateConnected') : ghApp.data?.configured ? t('settings.ghAppReady')
            : oauth.data?.configured ? t('settings.stateReady') : t('settings.stateNone')}
        </StatusChip>
      ) : null,
    },
    {
      key: 'bitbucket', icon: <BitbucketIcon size={18} />, title: t('settings.bitbucketTitle'), desc: t('settings.bitbucketDesc'),
      state: gitConns.isSuccess ? (
        <StatusChip tone={bitbucketConnected ? 'ok' : 'off'}>
          {bitbucketConnected ? t('settings.stateConnected') : t('settings.stateNone')}
        </StatusChip>
      ) : null,
    },
    {
      key: 'slack', icon: <Slack size={18} />, title: t('settings.slackTitle'), desc: t('settings.slackDesc'),
      state: slack.isSuccess ? (
        <StatusChip tone={slack.data.connected ? 'ok' : slack.data.configured ? 'muted' : 'off'}>
          {slack.data.connected ? t('settings.stateConnected') : slack.data.configured ? t('settings.stateReady') : t('settings.stateNone')}
        </StatusChip>
      ) : null,
    },
    {
      key: 'doppler', icon: <KeyRound size={18} />, title: t('doppler.title'), desc: t('doppler.desc'),
      state: doppler.isSuccess ? (
        <StatusChip tone={doppler.data.some((c) => c.status === 'error') ? 'muted' : doppler.data.length ? 'ok' : 'off'}>
          {doppler.data.some((c) => c.status === 'error') ? t('doppler.stateError') : doppler.data.length ? t('settings.stateConnected') : t('settings.stateNone')}
        </StatusChip>
      ) : null,
    },
    {
      key: 'webhooks', icon: <WebhookIcon size={18} />, title: t('settings.webhooks'), desc: t('settings.webhooksDesc'),
      state: webhooks.isSuccess ? (
        <StatusChip tone={hookCount > 0 ? 'ok' : 'off'}>
          {hookCount > 0 ? t('settings.webhooksActive').replace('{n}', String(hookCount)) : t('settings.stateNone')}
        </StatusChip>
      ) : null,
    },
  ];
  const current = rows.find((r) => r.key === open);

  return (
    <div>
      <SectionHead title={t('settings.integrations')} desc={t('settings.integrationsDesc')} />
      <RowList>
        {rows.map((r) => (
          <button
            key={r.key}
            type="button"
            onClick={() => setOpen(r.key)}
            className="flex w-full items-center gap-3 border-b border-border px-4 py-3 text-left transition-colors duration-150 last:border-0 hover:bg-muted"
          >
            <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-muted text-foreground">{r.icon}</span>
            <span className="min-w-0 flex-1">
              <span className="block text-[13px] font-semibold">{r.title}</span>
              <span className="mt-0.5 block truncate text-xs text-muted-foreground">{r.desc}</span>
            </span>
            {r.state}
            <ChevronRight size={15} className="shrink-0 text-faint" />
          </button>
        ))}
      </RowList>

      <SidePanel open={!!current} onClose={() => { setOpen(null); setToCredentials(false); }} title={current?.title ?? ''} subtitle={current?.desc} icon={current?.icon}>
        {open === 'github' && <GitHubCard />}
        {open === 'bitbucket' && <BitbucketCard />}
        {open === 'slack' && <SlackCard credentials={toCredentials} />}
        {open === 'doppler' && <DopplerCard />}
        {open === 'webhooks' && <WebhooksSection />}
      </SidePanel>
    </div>
  );
}
