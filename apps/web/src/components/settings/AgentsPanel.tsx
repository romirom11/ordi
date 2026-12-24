/**
 * Settings → Agents (plan 2026-09-05-001, R1-R2, R7, R10, R21, R49, R52).
 *
 * In the order an admin needs them: the workspace Claude and Codex access (without
 * a credential no agent in ordi can start), then every agent in one list –
 * those ordi runs and those that connect from outside under their own name –
 * and, collapsed, the technical details of the workers that run them.
 * Everything here needs `agents.manage`.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AGENT_ASSIGN_POLICIES, AGENT_CREDENTIAL_KINDS, AGENT_CREDENTIAL_PROVIDERS, AGENT_CREDENTIAL_SLOTS, AGENT_RUNTIMES,
  EXECUTABLE_AGENT_RUNTIMES,
} from '@ordi/shared';
import {
  Bot, ChevronRight, Cpu, KeyRound, MoreHorizontal, Plug, Plus, RotateCcw, ShieldCheck, Trash2, Server, TriangleAlert,
} from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { useAgents, useMcpConnectors, useUsersLookup, type AgentLookup } from '../../lib/queries';
import {
  Avatar, Badge, Button, Card, Checkbox, Input, SegmentedControl, Select, Skeleton,
  Spinner, Switch, Textarea, cn, fmtDate, fmtRelative,
} from '../ui';
import { DateField } from '../DatePicker';
import { Dialog, DialogBody, DialogFooter, ConfirmDialog, DropdownMenu, MenuItem, toast } from '../overlays';
import { SectionHead, SubHead, Field, RowList, StatusChip, Disclosure } from './primitives';
import { CreateTeamBotDialog, TeamBotDialog, TeamBotSummary, useTeamBots } from './ExternalAgentsSection';
import { AssistantCard } from './AssistantCard';
import { MessengersCard } from './MessengersCard';
import { VoiceCard } from './VoiceCard';
import { agentStatus, listView, mergeAgents, noWorkerOnline, type AgentKind } from './agentList';
import { Link } from '../../lib/router';
import { useT, extendDict } from '../../lib/i18n';
import { useSolo } from '../../lib/solo';

extendDict({
  en: {
    'agents.desc': 'Set up and manage the agents in your workspace.',
    // Claude and Codex access
    'agents.connection': 'Claude and Codex access',
    'agents.connectionDesc': 'Agents that run in ordi use this access.',
    'agents.addCredential': 'Add access',
    'agents.noCredentials': 'No access set up yet',
    'agents.noCredentialsHint': 'Add a subscription or an API key.',
    'agents.credActions': 'Actions for {label}',
    'agents.kind.subscription': 'Subscription',
    'agents.kind.api_key': 'API key',
    'agents.slot.primary': 'Primary',
    'agents.slot.fallback': 'Fallback',
    'agents.credStatus.active': 'Active',
    'agents.credStatus.expired': 'Expired',
    'agents.credStatus.revoked': 'Revoked',
    'agents.connectedBy': 'Connected by {name} on {date}',
    'agents.connectedOn': 'Connected on {date}',
    'agents.expires': 'Expires {date}',
    'agents.lastVerified': 'Verified {when}',
    'agents.neverVerified': 'Never verified',
    'agents.fromEnv': 'Provided by the ANTHROPIC_API_KEY variable of this deployment – change it there, not here.',
    'agents.verify': 'Verify',
    'agents.verifyOk': 'This access works',
    'agents.verifyFailed': 'This access was refused',
    'agents.rotate': 'Rotate secret',
    'agents.rotateTitle': 'Rotate the secret',
    'agents.rotateHint': 'The new secret replaces the old one immediately. Running agents pick it up on their next run.',
    'agents.rotated': 'Secret rotated',
    'agents.setPrimary': 'Use as primary',
    'agents.setFallback': 'Use as fallback',
    'agents.clearSlot': 'Remove from rotation',
    'agents.revoke': 'Revoke',
    'agents.revokeTitle': 'Revoke this access',
    'agents.revokeBody': 'Agents using it stop running until other access takes its place. The secret is deleted.',
    'agents.revoked': 'Access revoked',
    'agents.credLabel': 'Label',
    'agents.credLabelPlaceholder': 'e.g. Company Max plan',
    'agents.secret': 'Secret',
    'agents.newSecret': 'New secret',
    'agents.expiresAt': 'Expires (optional)',
    'agents.slotLabel': 'Role in rotation',
    'agents.slotNone': 'Not in rotation',
    'agents.slotTaken.primary': 'Replaces the current primary access.',
    'agents.slotTaken.fallback': 'Replaces the current fallback access.',
    'agents.subscriptionHelp': 'Run “claude setup-token” on your own machine and paste the token it prints here. It is valid for a year.',
    'agents.apiKeyHelp': 'An Anthropic API key from the console. Usage is billed to that account.',
    'agents.credentialAdded': 'Access added',
    'agents.provider': 'Provider',
    'agents.provider.anthropic': 'Anthropic (Claude)',
    'agents.provider.openai': 'OpenAI (Codex)',
    'agents.baseUrl': 'Base URL (optional)',
    'agents.baseUrlPlaceholder': 'https://proxy.example.com/v1',
    'agents.baseUrlHint': 'Leave empty for native OpenAI. Set for a custom OpenAI-compatible gateway (LiteLLM, Ollama, corp proxy).',
    'agents.baseUrlHelp': 'Custom base URL is only for OpenAI API keys, not for subscriptions.',
    'agents.codexAuthHint': 'Run “codex login” locally, then paste the content of ~/.codex/auth.json here.',
    'agents.openaiApiKeyHelp': 'An OpenAI API key from platform.openai.com. For a custom gateway, add its Base URL below.',
    // Agents
    'agents.list': 'Agents',
    'agents.listDesc': 'Each can be assigned tasks in the projects it belongs to.',
    'agents.ownAgentPrefix': 'Your own agent for Claude Code or Codex is in',
    'agents.ownAgentLink': 'Profile → Connections',
    'agents.kind.ordi': 'Runs in ordi',
    'agents.kind.outside': 'Connects from outside',
    'agents.kindHint.ordi': 'Uses Claude or Codex to work on tasks and opens pull requests for review.',
    'agents.waitingForWorker': 'Waiting to start',
    'agents.listLoadFailed': 'Some agents could not be loaded.',
    'agents.kindHint.outside': 'Works elsewhere – Claude Code, Codex, a bot on a server – and connects over MCP under its own name.',
    'agents.newKindTitle': 'Which kind of agent?',
    'agents.manageNamed': 'Manage {name}',
    'agents.botOn': 'Switched on',
    'agents.manage': 'Manage',
    'agents.technical': 'Technical details',
    'agents.noWorkerShort': 'Agents in ordi can\'t start right now.',
    'agents.new': 'New agent',
    'agents.none': 'No agents yet',
    'agents.noneHint': 'Create one with New agent, then add it to a project to assign it work.',
    'agents.ready': 'Ready',
    'agents.needsCredential': 'Needs access',
    'agents.stateDisabled': 'Disabled',
    'agents.projectsCount': '{n} projects',
    'agents.projectsCount.one': '{n} project',
    'agents.connectorsCount': '{n} connectors',
    'agents.connectorsCount.one': '{n} connector',
    'agents.newTitle': 'New agent',
    'agents.created': 'Agent created',
    'agents.updated': 'Agent updated',
    'agents.saveFailed': 'Could not save the agent',
    'agents.saveConflict': 'Someone else changed this agent – the latest version was loaded, save again to apply your edits.',
    'agents.runtime': 'Runtime',
    'agents.runtime.claude_code': 'Claude Code',
    'agents.runtime.codex': 'Codex',
    'agents.comingSoon': 'coming soon',
    'agents.model': 'Model',
    'agents.modelHint': 'Leave empty for the runtime default.',
    'agents.instructions': 'Instructions',
    'agents.instructionsPlaceholder': 'How this agent should work: conventions, what to check before opening a PR, what to leave alone.',
    'agents.assignPolicy': 'Who may assign work',
    'agents.policy.project_members': 'Project members',
    'agents.policy.project_admins': 'Project admins',
    'agents.policy.agents_managers': 'Agent managers only',
    'agents.policyHint.project_members': 'Anyone who can write tasks in the project may hand work to this agent.',
    'agents.policyHint.project_admins': 'Only project admins may hand work to this agent.',
    'agents.policyHint.agents_managers': 'Only people with the “Manage agents” permission may hand work to this agent.',
    'agents.maxRunMinutes': 'Max minutes per run',
    'agents.maxTurns': 'Max turns',
    'agents.maxTurnsHint': 'One turn is one model reply, including the tool calls it makes; a typical task takes 20–60.',
    'agents.maxBudget': 'Max budget, USD',
    'agents.maxBudgetHint': 'Applies to API keys only; subscription runs are capped by the plan.',
    'agents.concurrency': 'Parallel runs',
    'agents.credential': 'Access',
    'agents.fallbackCredential': 'Fallback access',
    'agents.workspaceDefault': 'Workspace default',
    'agents.connectors': 'Connectors',
    'agents.connectorsHint': 'The MCP servers this agent may call during a run.',
    'agents.connectorsEmpty': 'No connectors in the workspace yet.',
    'agents.builtinConnector': 'ordi (built in)',
    'agents.builtinConnectorHint': 'Always available – it is how the agent reads the task and writes back.',
    'agents.connectorsNoAccess': 'Managing connectors needs the “Manage integrations” permission.',
    'agents.agentEnabled': 'Enabled',
    'agents.agentEnabledHint': 'A disabled agent keeps its settings but is never dispatched.',
    'agents.confirmIrreversible': 'Ask before irreversible actions',
    'agents.confirmIrreversibleHint': 'A guardrail against mistakes in ordi\'s own actions, not connector tools: sending an invoice, deleting a status or rewriting a task, page, note or project waits for a person to approve it in their Inbox.',
    // Workers
    'agents.workers': 'Workers',
    'agents.workersDesc': 'The processes that execute runs, and whether the runtime is installed next to them.',
    'agents.workerDisabled': 'No agent worker is running: the API\'s own worker is off (AGENT_WORKER_ENABLED) and no separate agent-worker container has reported in. Start the agent-worker service, or set AGENT_WORKER_ENABLED=true on the API.',
    'agents.noWorkers': 'No worker has reported in yet.',
    'agents.runtimeInstalled': 'Installed',
    'agents.runtimeMissing': 'Not installed',
    'agents.workerOnline': 'Online',
    'agents.workerOffline': 'Offline',
    'agents.workerRunning': '{running} of {concurrency} running',
    'agents.workerSeen': 'Last seen {when}',
    'agents.callbackUrl': 'Connector callback URL',
  },
  uk: {
    'agents.desc': 'Налаштовуйте агентів свого воркспейсу та керуйте ними.',
    // Claude and Codex access
    'agents.connection': 'Доступ до Claude і Codex',
    'agents.connectionDesc': 'Цим доступом користуються агенти, що працюють в ordi.',
    'agents.addCredential': 'Додати доступ',
    'agents.noCredentials': 'Доступ ще не налаштовано',
    'agents.noCredentialsHint': 'Додайте підписку або API-ключ.',
    'agents.credActions': 'Дії для «{label}»',
    'agents.kind.subscription': 'Підписка',
    'agents.kind.api_key': 'API-ключ',
    'agents.slot.primary': 'Основний',
    'agents.slot.fallback': 'Резервний',
    'agents.credStatus.active': 'Активний',
    'agents.credStatus.expired': 'Протермінований',
    'agents.credStatus.revoked': 'Відкликаний',
    'agents.connectedBy': 'Підключив(ла) {name}, {date}',
    'agents.connectedOn': 'Підключено {date}',
    'agents.expires': 'Діє до {date}',
    'agents.lastVerified': 'Перевірено {when}',
    'agents.neverVerified': 'Ще не перевірявся',
    'agents.fromEnv': 'Береться зі змінної ANTHROPIC_API_KEY цього розгортання – змінюйте її там, а не тут.',
    'agents.verify': 'Перевірити',
    'agents.verifyOk': 'Доступ працює',
    'agents.verifyFailed': 'Доступ відхилено',
    'agents.rotate': 'Замінити секрет',
    'agents.rotateTitle': 'Заміна секрету',
    'agents.rotateHint': 'Новий секрет одразу замінює старий. Агенти підхоплять його на наступному запуску.',
    'agents.rotated': 'Секрет замінено',
    'agents.setPrimary': 'Зробити основним',
    'agents.setFallback': 'Зробити резервним',
    'agents.clearSlot': 'Прибрати з ротації',
    'agents.revoke': 'Відкликати',
    'agents.revokeTitle': 'Відкликати цей доступ',
    'agents.revokeBody': 'Агенти, що ним користуються, зупиняться, доки не з’явиться інший доступ. Секрет буде видалено.',
    'agents.revoked': 'Доступ відкликано',
    'agents.credLabel': 'Назва',
    'agents.credLabelPlaceholder': 'напр. Компанійський план Max',
    'agents.secret': 'Секрет',
    'agents.newSecret': 'Новий секрет',
    'agents.expiresAt': 'Діє до (необов’язково)',
    'agents.slotLabel': 'Роль у ротації',
    'agents.slotNone': 'Не в ротації',
    'agents.slotTaken.primary': 'Замінить поточний основний доступ.',
    'agents.slotTaken.fallback': 'Замінить поточний резервний доступ.',
    'agents.subscriptionHelp': 'Виконайте «claude setup-token» на своєму комп’ютері та вставте сюди токен, який він виведе. Він дійсний рік.',
    'agents.apiKeyHelp': 'API-ключ Anthropic із консолі. Використання оплачує той акаунт.',
    'agents.credentialAdded': 'Доступ додано',
    'agents.provider': 'Провайдер',
    'agents.provider.anthropic': 'Anthropic (Claude)',
    'agents.provider.openai': 'OpenAI (Codex)',
    'agents.baseUrl': 'Базова URL (необовʼязково)',
    'agents.baseUrlPlaceholder': 'https://proxy.example.com/v1',
    'agents.baseUrlHint': 'Порожньо — нативний OpenAI. Вкажіть для кастомного OpenAI-сумісного гейтвею (LiteLLM, Ollama, corp proxy).',
    'agents.baseUrlHelp': 'Кастомна базова URL лише для API-ключів OpenAI, не для підписки.',
    'agents.codexAuthHint': 'Виконайте «codex login» локально та вставте сюди вміст ~/.codex/auth.json.',
    'agents.openaiApiKeyHelp': 'API-ключ OpenAI з platform.openai.com. Для кастомного гейтвею додайте Base URL нижче.',
    // Agents
    'agents.list': 'Агенти',
    'agents.listDesc': 'Кожному можна призначати задачі в проєктах, до яких його додано.',
    'agents.ownAgentPrefix': 'Ваш власний агент для Claude Code чи Codex – у',
    'agents.ownAgentLink': 'Профіль → Підключення',
    'agents.kind.ordi': 'Працює в ordi',
    'agents.kind.outside': 'Підключається ззовні',
    'agents.kindHint.ordi': 'Береться за задачі через Claude або Codex і відкриває пулреквести на рев’ю.',
    'agents.waitingForWorker': 'Чекає на запуск',
    'agents.listLoadFailed': 'Не вдалося завантажити частину агентів.',
    'agents.kindHint.outside': 'Працює деінде – Claude Code, Codex, бот на сервері – і підключається через MCP під власним іменем.',
    'agents.newKindTitle': 'Який агент створити?',
    'agents.manageNamed': 'Керувати: {name}',
    'agents.botOn': 'Увімкнений',
    'agents.manage': 'Керувати',
    'agents.technical': 'Технічні подробиці',
    'agents.noWorkerShort': 'Агенти в ordi зараз не можуть стартувати.',
    'agents.new': 'Новий агент',
    'agents.none': 'Агентів ще немає',
    'agents.noneHint': 'Створіть його кнопкою «Новий агент», потім додайте до проєкту, щоб призначати йому роботу.',
    'agents.ready': 'Готовий',
    'agents.needsCredential': 'Потрібен доступ',
    'agents.stateDisabled': 'Вимкнений',
    'agents.projectsCount': 'проєктів: {n}',
    'agents.projectsCount.one': 'проєктів: {n}',
    'agents.connectorsCount': 'конекторів: {n}',
    'agents.connectorsCount.one': 'конекторів: {n}',
    'agents.newTitle': 'Новий агент',
    'agents.created': 'Агента створено',
    'agents.updated': 'Агента оновлено',
    'agents.saveFailed': 'Не вдалося зберегти агента',
    'agents.saveConflict': 'Агента змінив хтось інший – завантажено свіжу версію, збережіть ще раз, щоб застосувати ваші правки.',
    'agents.runtime': 'Середовище',
    'agents.runtime.claude_code': 'Claude Code',
    'agents.runtime.codex': 'Codex',
    'agents.comingSoon': 'скоро',
    'agents.model': 'Модель',
    'agents.modelHint': 'Залиште порожнім, щоб узяти типову модель середовища.',
    'agents.instructions': 'Інструкції',
    'agents.instructionsPlaceholder': 'Як цей агент має працювати: домовленості, що перевірити перед пулреквестом, чого не чіпати.',
    'agents.assignPolicy': 'Хто може призначати роботу',
    'agents.policy.project_members': 'Учасники проєкту',
    'agents.policy.project_admins': 'Адміни проєкту',
    'agents.policy.agents_managers': 'Лише керівники агентів',
    'agents.policyHint.project_members': 'Будь-хто, хто може редагувати задачі проєкту, може дати роботу цьому агентові.',
    'agents.policyHint.project_admins': 'Лише адміни проєкту можуть дати роботу цьому агентові.',
    'agents.policyHint.agents_managers': 'Лише люди з дозволом «Керування агентами» можуть дати роботу цьому агентові.',
    'agents.maxRunMinutes': 'Максимум хвилин на запуск',
    'agents.maxTurns': 'Максимум кроків',
    'agents.maxTurnsHint': 'Крок – це одна відповідь моделі разом із викликами інструментів у ній; типова задача займає 20–60.',
    'agents.maxBudget': 'Максимальний бюджет, USD',
    'agents.maxBudgetHint': 'Діє лише для доступу за API-ключем; запуски на підписці обмежені її планом.',
    'agents.concurrency': 'Паралельних запусків',
    'agents.credential': 'Доступ',
    'agents.fallbackCredential': 'Резервний доступ',
    'agents.workspaceDefault': 'Як у воркспейсі',
    'agents.connectors': 'Конектори',
    'agents.connectorsHint': 'MCP-сервери, до яких агент може звертатися під час запуску.',
    'agents.connectorsEmpty': 'У воркспейсі ще немає конекторів.',
    'agents.builtinConnector': 'ordi (вбудований)',
    'agents.builtinConnectorHint': 'Доступний завжди – саме через нього агент читає задачу й пише відповідь.',
    'agents.connectorsNoAccess': 'Керування конекторами потребує дозволу «Керування інтеграціями».',
    'agents.agentEnabled': 'Увімкнений',
    'agents.agentEnabledHint': 'Вимкнений агент зберігає налаштування, але задачі йому не надсилаються.',
    'agents.confirmIrreversible': 'Питати перед незворотними діями',
    'agents.confirmIrreversibleHint': 'Запобіжник від помилок у власних діях ordi, а не в інструментах конекторів: надсилання рахунку, видалення статусу чи переписування задачі, сторінки, нотатки або проєкту чекає, поки людина погодить це у своїх Вхідних.',
    // Workers
    'agents.workers': 'Виконавці',
    'agents.workersDesc': 'Процеси, які виконують запуски, та наявність середовища поруч із ними.',
    'agents.workerDisabled': 'Жоден воркер агентів не працює: вбудований воркер API вимкнений (AGENT_WORKER_ENABLED), а окремий контейнер agent-worker не виходив на звʼязок. Запустіть сервіс agent-worker або поставте AGENT_WORKER_ENABLED=true на API.',
    'agents.noWorkers': 'Жоден виконавець ще не звітував.',
    'agents.runtimeInstalled': 'Встановлено',
    'agents.runtimeMissing': 'Не встановлено',
    'agents.workerOnline': 'Онлайн',
    'agents.workerOffline': 'Офлайн',
    'agents.workerRunning': 'виконує {running} із {concurrency}',
    'agents.workerSeen': 'Востаннє на звʼязку {when}',
    'agents.callbackUrl': 'URL зворотного виклику для конекторів',
  },
});

interface CredentialView {
  id: string;
  provider: string;
  kind: string;
  label: string;
  slot: string | null;
  status: string;
  expiresAt: string | null;
  lastVerifiedAt: string | null;
  lastVerifyError: string | null;
  connectedBy: string | null;
  connectedAt: string;
  revokedAt: string | null;
  version: number;
  baseUrl: string | null;
  fromEnv?: boolean;
}

interface WorkerRow {
  id: string;
  startedAt: string;
  lastSeenAt: string;
  concurrency: number;
  running: number;
  runtimeAvailable: boolean;
  version: string | null;
  online: boolean;
}

interface OverviewResponse {
  runtimes: { key: string; available: boolean; installed: boolean }[];
  workers: WorkerRow[];
  workerEnabled: boolean;
  connectorCallbackUrl: string;
}

interface RoleRow { id: string; key?: string; name: string }

function fill(template: string, values: Record<string, string | number>): string {
  return Object.entries(values).reduce((acc, [k, v]) => acc.replace(`{${k}}`, String(v)), template);
}

/** A date input carries a day; the API stores an instant. */
function dayToIso(day: string): string | null {
  if (!day) return null;
  const d = new Date(`${day}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function isoToDay(iso: string | null): string {
  return iso ? iso.slice(0, 10) : '';
}

function errMessage(e: unknown, fallback: string): string {
  return e instanceof ApiError ? e.message : fallback;
}

/* ────────────────────────────── Claude and Codex access ────────────────────────────── */

function CredentialCard({ cred, users }: { cred: CredentialView; users: { id: string; name: string }[] }) {
  const t = useT();
  const qc = useQueryClient();
  const [rotateOpen, setRotateOpen] = useState(false);
  const [revokeOpen, setRevokeOpen] = useState(false);

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ['agent-credentials'] });
    qc.invalidateQueries({ queryKey: ['agents'] });
    // What the assistant runs on: the launcher and the panel follow.
    qc.invalidateQueries({ queryKey: ['assistant'] });
  };

  const verify = useMutation({
    mutationFn: () => api.post<{ ok: boolean; error?: string | null; model?: string | null }>(`/agent-credentials/${cred.id}/verify`, {}),
    onSuccess: (res) => {
      invalidate();
      if (res.ok) toast(t('agents.verifyOk'));
      else toast.error(res.error ? `${t('agents.verifyFailed')} – ${res.error}` : t('agents.verifyFailed'));
    },
    onError: (e) => toast.error(errMessage(e, t('agents.verifyFailed'))),
  });

  const patch = useMutation({
    mutationFn: (body: Record<string, unknown>) => api.patch(`/agent-credentials/${cred.id}`, { ...body, version: cred.version }),
    onSuccess: () => { invalidate(); toast(t('common.saved')); },
    onError: (e) => toast.error(errMessage(e, t('settings.saveFailed'))),
  });

  const revoke = useMutation({
    mutationFn: () => api.del(`/agent-credentials/${cred.id}`),
    onSuccess: () => { setRevokeOpen(false); invalidate(); toast(t('agents.revoked')); },
    onError: (e) => { setRevokeOpen(false); toast.error(errMessage(e, t('settings.saveFailed'))); },
  });

  const dead = cred.status === 'revoked';
  const who = users.find((u) => u.id === cred.connectedBy)?.name;
  const tone = dead ? 'off' : cred.status === 'active' ? 'ok' : 'muted';

  return (
    <Card className="p-4">
      <div className="flex items-start gap-3">
        <div className={cn('grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-muted', dead ? 'text-faint' : 'text-foreground')}>
          <KeyRound size={17} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className={cn('text-[13px] font-semibold', dead && 'text-muted-foreground line-through')}>{cred.label}</span>
            <Badge>{t(`agents.kind.${cred.kind}`)}</Badge>
            <Badge className="bg-muted text-muted-foreground">{t(`agents.provider.${cred.provider}`, cred.provider)}</Badge>
            {cred.baseUrl && <span className="truncate text-[11px] text-faint" title={cred.baseUrl}>{cred.baseUrl}</span>}
            {cred.slot && <Badge className="bg-primary/10 text-primary">{t(`agents.slot.${cred.slot}`)}</Badge>}
          </div>
          <div className="mt-1 space-y-0.5 text-xs text-muted-foreground">
            <p>
              {cred.fromEnv
                ? t('agents.fromEnv')
                : who
                  ? fill(t('agents.connectedBy'), { name: who, date: fmtDate(cred.connectedAt) })
                  : fill(t('agents.connectedOn'), { date: fmtDate(cred.connectedAt) })}
            </p>
            {cred.expiresAt && <p>{fill(t('agents.expires'), { date: fmtDate(cred.expiresAt) })}</p>}
            <p>
              {cred.lastVerifiedAt
                ? fill(t('agents.lastVerified'), { when: fmtRelative(cred.lastVerifiedAt) })
                : t('agents.neverVerified')}
            </p>
            {cred.lastVerifyError && <p className="text-destructive">{cred.lastVerifyError}</p>}
          </div>
        </div>
        <StatusChip tone={tone}>{t(`agents.credStatus.${cred.status}`, cred.status)}</StatusChip>
        {!cred.fromEnv && !dead && (
          <>
            <Button size="sm" variant="outline" onClick={() => verify.mutate()} disabled={verify.isPending}>
              {verify.isPending ? <Spinner /> : <ShieldCheck size={14} />} {t('agents.verify')}
            </Button>
            <DropdownMenu align="end" trigger={<Button variant="ghost" size="sm" className="h-7 w-7 px-0" aria-label={fill(t('agents.credActions'), { label: cred.label })}><MoreHorizontal size={15} aria-hidden /></Button>}>
              <MenuItem icon={<RotateCcw size={14} />} onSelect={() => setRotateOpen(true)}>{t('agents.rotate')}</MenuItem>
              {cred.slot !== 'primary' && (
                <MenuItem icon={<KeyRound size={14} />} onSelect={() => patch.mutate({ slot: 'primary' })}>{t('agents.setPrimary')}</MenuItem>
              )}
              {cred.slot !== 'fallback' && (
                <MenuItem icon={<KeyRound size={14} />} onSelect={() => patch.mutate({ slot: 'fallback' })}>{t('agents.setFallback')}</MenuItem>
              )}
              {cred.slot && <MenuItem onSelect={() => patch.mutate({ slot: null })}>{t('agents.clearSlot')}</MenuItem>}
              <MenuItem icon={<Trash2 size={14} />} danger onSelect={() => setRevokeOpen(true)}>{t('agents.revoke')}</MenuItem>
            </DropdownMenu>
          </>
        )}
      </div>

      <RotateSecretDialog open={rotateOpen} onClose={() => setRotateOpen(false)} cred={cred} />

      <ConfirmDialog
        open={revokeOpen}
        onClose={() => setRevokeOpen(false)}
        onConfirm={() => revoke.mutate()}
        title={t('agents.revokeTitle')}
        body={t('agents.revokeBody')}
        confirmLabel={t('agents.revoke')}
        cancelLabel={t('common.cancel')}
        danger
        pending={revoke.isPending}
      />
    </Card>
  );
}

function RotateSecretDialog({ open, onClose, cred }: { open: boolean; onClose: () => void; cred: CredentialView }) {
  const t = useT();
  const qc = useQueryClient();
  const [secret, setSecret] = useState('');
  const [expires, setExpires] = useState('');

  useEffect(() => { if (open) { setSecret(''); setExpires(isoToDay(cred.expiresAt)); } }, [open, cred.expiresAt]);

  const rotate = useMutation({
    mutationFn: () => api.patch(`/agent-credentials/${cred.id}`, {
      secret: secret.trim(),
      expiresAt: expires ? dayToIso(expires) : null,
      version: cred.version,
    }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['agent-credentials'] });
      qc.invalidateQueries({ queryKey: ['agents'] });
      qc.invalidateQueries({ queryKey: ['assistant'] });
      toast(t('agents.rotated'));
      onClose();
    },
    onError: (e) => toast.error(errMessage(e, t('settings.saveFailed'))),
  });

  return (
    <Dialog open={open} onClose={onClose} title={t('agents.rotateTitle')} width={440}>
      <DialogBody onSubmit={(e) => { e.preventDefault(); if (secret.trim().length >= 8 && !rotate.isPending) rotate.mutate(); }}>
        <p className="text-xs text-muted-foreground">{t('agents.rotateHint')}</p>
        <Field label={t('agents.newSecret')}>
          <Input type="password" value={secret} onChange={(e) => setSecret(e.target.value)} autoFocus autoComplete="off" />
        </Field>
        <Field label={t('agents.expiresAt')}>
          <DateField value={expires} onChange={(v) => setExpires(v ?? '')} />
        </Field>
        <DialogFooter>
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" size="sm" disabled={secret.trim().length < 8 || rotate.isPending}>
            {rotate.isPending ? <Spinner /> : <RotateCcw size={14} />} {t('agents.rotate')}
          </Button>
        </DialogFooter>
      </DialogBody>
    </Dialog>
  );
}

type CredentialSlot = 'primary' | 'fallback' | null;

function AddCredentialDialog({ open, onClose, credentials }: {
  open: boolean; onClose: () => void; credentials: CredentialView[];
}) {
  const t = useT();
  const qc = useQueryClient();
  const [provider, setProvider] = useState<string>('anthropic');
  const [kind, setKind] = useState<'subscription' | 'api_key'>('subscription');
  const [label, setLabel] = useState('');
  const [secret, setSecret] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [slot, setSlot] = useState<CredentialSlot>(null);
  const [expires, setExpires] = useState('');

  // A slot holds one credential: picking an occupied one demotes whatever sits
  // there. So the second credential defaults to no slot at all, and the first
  // one – with nothing to displace – becomes the primary.
  const taken = (s: 'primary' | 'fallback') => credentials.some((c) => c.slot === s && c.status !== 'revoked');
  const defaultSlot: CredentialSlot = taken('primary') ? null : 'primary';

  useEffect(() => {
    if (open) { setProvider('anthropic'); setKind('subscription'); setLabel(''); setSecret(''); setBaseUrl(''); setSlot(defaultSlot); setExpires(''); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const showBaseUrl = provider === 'openai' && kind === 'api_key';
  const helpText = provider === 'openai'
    ? kind === 'subscription' ? t('agents.codexAuthHint') : t('agents.openaiApiKeyHelp')
    : kind === 'subscription' ? t('agents.subscriptionHelp') : t('agents.apiKeyHelp');

  const create = useMutation({
    mutationFn: () => api.post('/agent-credentials', {
      provider,
      kind,
      label: label.trim(),
      secret: secret.trim(),
      baseUrl: showBaseUrl && baseUrl.trim() ? baseUrl.trim() : null,
      slot,
      expiresAt: expires ? dayToIso(expires) : null,
    }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['agent-credentials'] });
      qc.invalidateQueries({ queryKey: ['agents'] });
      qc.invalidateQueries({ queryKey: ['assistant'] });
      toast(t('agents.credentialAdded'));
      onClose();
    },
    onError: (e) => toast.error(errMessage(e, t('settings.saveFailed'))),
  });

  const valid = label.trim().length > 0 && secret.trim().length >= 8 && (!showBaseUrl || !baseUrl.trim() || /^https?:\/\//.test(baseUrl.trim()));

  return (
    <Dialog open={open} onClose={onClose} title={t('agents.addCredential')} width={480}>
      <DialogBody onSubmit={(e) => { e.preventDefault(); if (valid && !create.isPending) create.mutate(); }}>
        <Field label={t('agents.provider')}>
          <Select value={provider} onChange={(e) => { const v = e.target.value; setProvider(v); if (v === 'openai' && kind === 'subscription') { /* keep subscription for codex login */ } }} className="w-full">
            {AGENT_CREDENTIAL_PROVIDERS.map((p) => <option key={p} value={p}>{t(`agents.provider.${p}`, p)}</option>)}
          </Select>
        </Field>

        <SegmentedControl
          className="w-full"
          value={kind}
          onChange={setKind}
          options={AGENT_CREDENTIAL_KINDS.map((k) => ({ key: k, label: t(`agents.kind.${k}`) }))}
        />
        <p className="text-xs text-muted-foreground">{helpText}</p>

        <Field label={t('agents.credLabel')}>
          <Input value={label} onChange={(e) => setLabel(e.target.value)} placeholder={t('agents.credLabelPlaceholder')} autoFocus />
        </Field>
        <Field label={t('agents.secret')}>
          <Input type="password" value={secret} onChange={(e) => setSecret(e.target.value)} autoComplete="off" placeholder={kind === 'api_key' ? (provider === 'openai' ? 'sk-proj-…' : 'sk-ant-…') : (provider === 'openai' ? '{...auth.json}' : 'sk-ant-oat…')} />
        </Field>
        {showBaseUrl && (
          <>
            <Field label={t('agents.baseUrl')}>
              <Input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder={t('agents.baseUrlPlaceholder')} />
            </Field>
            <p className="text-[11px] text-faint">{t('agents.baseUrlHint')}</p>
          </>
        )}
        <div className="grid grid-cols-2 gap-3">
          <div>
            <Field label={t('agents.slotLabel')}>
              <Select value={slot ?? ''} onChange={(e) => setSlot((e.target.value || null) as CredentialSlot)} className="w-full">
                <option value="">{t('agents.slotNone')}</option>
                {AGENT_CREDENTIAL_SLOTS.map((s) => <option key={s} value={s}>{t(`agents.slot.${s}`)}</option>)}
              </Select>
            </Field>
            {slot && taken(slot) && <p className="mt-1 text-[11px] text-warning">{t(`agents.slotTaken.${slot}`)}</p>}
          </div>
          <Field label={t('agents.expiresAt')}>
            <DateField value={expires} onChange={(v) => setExpires(v ?? '')} />
          </Field>
        </div>

        <DialogFooter>
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" size="sm" disabled={!valid || create.isPending}>
            {create.isPending ? <Spinner /> : <Plus size={14} />} {t('common.add')}
          </Button>
        </DialogFooter>
      </DialogBody>
    </Dialog>
  );
}

/* ────────────────────────────── Agent editor ────────────────────────────── */

interface AgentDraft {
  name: string;
  roleId: string;
  runtime: string;
  model: string;
  instructions: string;
  assignPolicy: string;
  maxRunMinutes: string;
  maxTurns: string;
  maxBudgetUsd: string;
  concurrency: string;
  credentialId: string;
  fallbackCredentialId: string;
  connectorIds: string[];
  enabled: boolean;
  confirmIrreversible: boolean;
}

function draftOf(agent: AgentLookup | null, defaultRoleId: string): AgentDraft {
  return {
    name: agent?.name ?? '',
    roleId: agent?.roleId ?? defaultRoleId,
    runtime: agent?.runtime ?? 'claude_code',
    model: agent?.model ?? '',
    instructions: agent?.instructions ?? '',
    assignPolicy: agent?.assignPolicy ?? 'project_members',
    maxRunMinutes: String(agent?.maxRunMinutes ?? 30),
    maxTurns: String(agent?.maxTurns ?? 200),
    maxBudgetUsd: agent?.maxBudgetUsd != null ? String(agent.maxBudgetUsd) : '',
    concurrency: String(agent?.concurrency ?? 1),
    credentialId: agent?.credentialId ?? '',
    fallbackCredentialId: agent?.fallbackCredentialId ?? '',
    connectorIds: agent?.connectorIds ?? [],
    // Switched off is either flag: the list calls such an agent Disabled too.
    enabled: agent ? agent.enabled && agent.isActive : true,
    confirmIrreversible: agent?.confirmIrreversible ?? true,
  };
}

/** Number fields are typed, so an empty box must not become NaN in the payload. */
function num(value: string, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function AgentDialog({ open, onClose, agent, roles, credentials }: {
  open: boolean; onClose: () => void; agent: AgentLookup | null;
  roles: RoleRow[]; credentials: CredentialView[];
}) {
  const t = useT();
  const solo = useSolo();
  const can = useCan();
  const qc = useQueryClient();
  const connectorsQ = useMcpConnectors(can('integrations.manage'));
  const connectors = connectorsQ.data ?? [];
  const defaultRoleId = roles.find((r) => r.key === 'agent')?.id ?? roles[0]?.id ?? '';
  const [draft, setDraft] = useState<AgentDraft>(() => draftOf(agent, defaultRoleId));

  // The row version travels with the form rather than being read off the prop
  // at submit time: a 409 re-seeds it from the fresh row, so the next Save
  // works instead of failing forever on a version the server has moved past.
  const [version, setVersion] = useState(agent?.version ?? 0);

  useEffect(() => {
    if (open) { setDraft(draftOf(agent, defaultRoleId)); setVersion(agent?.version ?? 0); }
  }, [open, agent, defaultRoleId]);

  const set = <K extends keyof AgentDraft>(key: K, value: AgentDraft[K]) => setDraft((d) => ({ ...d, [key]: value }));

  const payload = () => ({
    name: draft.name.trim(),
    roleId: draft.roleId || undefined,
    runtime: draft.runtime,
    model: draft.model.trim() || null,
    instructions: draft.instructions,
    completionCategory: 'in_review' as const,
    assignPolicy: draft.assignPolicy,
    maxRunMinutes: num(draft.maxRunMinutes, 30),
    maxTurns: num(draft.maxTurns, 200),
    maxBudgetUsd: draft.maxBudgetUsd.trim() === '' ? null : Number(draft.maxBudgetUsd),
    concurrency: num(draft.concurrency, 1),
    credentialId: draft.credentialId || null,
    fallbackCredentialId: draft.fallbackCredentialId || null,
    connectorIds: draft.connectorIds,
    enabled: draft.enabled,
    confirmIrreversible: draft.confirmIrreversible,
  });

  // Switching an existing agent on or off goes through its own endpoint, which
  // also (re)activates its user, so the switch keeps meaning what the list says.
  const save = useMutation({
    mutationFn: async () => {
      if (!agent) return api.post('/agents', payload());
      const { enabled, ...rest } = payload();
      await api.patch(`/agents/${agent.id}`, { ...rest, version });
      if (enabled !== (agent.enabled && agent.isActive)) await api.post(`/agents/${agent.id}/${enabled ? 'enable' : 'disable'}`, {});
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['agents'] });
      qc.invalidateQueries({ queryKey: ['users'] });
      qc.invalidateQueries({ queryKey: ['users-lookup'] });
      // Granting a connector changes its "used by N agents" line.
      qc.invalidateQueries({ queryKey: ['mcp-connectors'] });
      toast(agent ? t('agents.updated') : t('agents.created'));
      onClose();
    },
    onError: async (e) => {
      if (agent && e instanceof ApiError && (e.status === 409 || e.code === 'version_conflict' || e.code === 'conflict')) {
        await qc.invalidateQueries({ queryKey: ['agents'] });
        const fresh = qc.getQueryData<AgentLookup[]>(['agents'])?.find((a) => a.id === agent.id);
        if (fresh) setVersion(fresh.version);
        toast.error(t('agents.saveConflict'));
        return;
      }
      toast.error(errMessage(e, t('agents.saveFailed')));
    },
  });

  // The env credential cannot be picked explicitly: it is the fallback the API
  // resolves on its own when no slot is set.
  const pickable = credentials.filter((c) => !c.fromEnv && c.status !== 'revoked');
  const toggleConnector = (id: string) => set(
    'connectorIds',
    draft.connectorIds.includes(id) ? draft.connectorIds.filter((c) => c !== id) : [...draft.connectorIds, id],
  );

  return (
    <Dialog open={open} onClose={onClose} title={agent ? agent.name : t('agents.newTitle')} width={560}>
      <DialogBody
        scroll
        onSubmit={(e) => { e.preventDefault(); if (draft.name.trim() && !save.isPending) save.mutate(); }}
      >
        <div className="grid grid-cols-2 gap-3">
          <Field label={t('settings.name')}>
            <Input value={draft.name} onChange={(e) => set('name', e.target.value)} placeholder="Ada" autoFocus />
          </Field>
          <Field label={t('settings.role')}>
            <Select value={draft.roleId} onChange={(e) => set('roleId', e.target.value)} className="w-full">
              {roles.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
            </Select>
          </Field>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <Field label={t('agents.runtime')}>
            <Select value={draft.runtime} onChange={(e) => set('runtime', e.target.value)} className="w-full">
              {AGENT_RUNTIMES.map((r) => {
                const executable = (EXECUTABLE_AGENT_RUNTIMES as readonly string[]).includes(r);
                return (
                  <option key={r} value={r} disabled={!executable}>
                    {t(`agents.runtime.${r}`)}{executable ? '' : ` – ${t('agents.comingSoon')}`}
                  </option>
                );
              })}
            </Select>
          </Field>
          <Field label={t('agents.model')}>
            <Input value={draft.model} onChange={(e) => set('model', e.target.value)} placeholder="claude-sonnet-4-5" />
          </Field>
        </div>
        <p className="-mt-1 text-[11px] text-faint">{t('agents.modelHint')}</p>

        <Field label={t('agents.instructions')}>
          <Textarea
            rows={5}
            value={draft.instructions}
            onChange={(e) => set('instructions', e.target.value)}
            placeholder={t('agents.instructionsPlaceholder')}
          />
        </Field>

        {/* With one person there is one answer. */}
        {!solo && <><Field label={t('agents.assignPolicy')}>
          <Select value={draft.assignPolicy} onChange={(e) => set('assignPolicy', e.target.value)} className="w-full">
            {AGENT_ASSIGN_POLICIES.map((p) => <option key={p} value={p}>{t(`agents.policy.${p}`)}</option>)}
          </Select>
        </Field>
        <p className="-mt-1 text-[11px] text-faint">{t(`agents.policyHint.${draft.assignPolicy}`)}</p></>}

        <div className="grid grid-cols-2 gap-3">
          <Field label={t('agents.maxRunMinutes')}>
            <Input type="number" min={1} max={1440} value={draft.maxRunMinutes} onChange={(e) => set('maxRunMinutes', e.target.value)} />
          </Field>
          <div>
            <Field label={t('agents.maxTurns')}>
              <Input type="number" min={1} max={2000} value={draft.maxTurns} onChange={(e) => set('maxTurns', e.target.value)} />
            </Field>
            <p className="mt-1 text-[11px] text-faint">{t('agents.maxTurnsHint')}</p>
          </div>
          <div>
            <Field label={t('agents.maxBudget')}>
              <Input type="number" min={0} step="0.5" value={draft.maxBudgetUsd} onChange={(e) => set('maxBudgetUsd', e.target.value)} placeholder="–" />
            </Field>
            <p className="mt-1 text-[11px] text-faint">{t('agents.maxBudgetHint')}</p>
          </div>
          <Field label={t('agents.concurrency')}>
            <Input type="number" min={1} max={10} value={draft.concurrency} onChange={(e) => set('concurrency', e.target.value)} />
          </Field>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <Field label={t('agents.credential')}>
            <Select value={draft.credentialId} onChange={(e) => set('credentialId', e.target.value)} className="w-full">
              <option value="">{t('agents.workspaceDefault')}</option>
              {pickable.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
            </Select>
          </Field>
          <Field label={t('agents.fallbackCredential')}>
            <Select value={draft.fallbackCredentialId} onChange={(e) => set('fallbackCredentialId', e.target.value)} className="w-full">
              <option value="">{t('agents.workspaceDefault')}</option>
              {pickable.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
            </Select>
          </Field>
        </div>

        <div>
          <div className="mb-1 text-xs font-medium text-muted-foreground">{t('agents.connectors')}</div>
          <p className="mb-1.5 text-[11px] text-faint">{t('agents.connectorsHint')}</p>
          <div className="grid max-h-40 grid-cols-2 gap-x-3 gap-y-1.5 overflow-y-auto rounded-md border border-border p-2.5">
            {/* The built-in ordi server is how the agent reads and answers the
                task at all, so it is always attached and cannot be unticked. */}
            <label className="flex items-center gap-1.5 text-xs text-muted-foreground" title={t('agents.builtinConnectorHint')}>
              <Checkbox checked disabled />
              <span className="truncate">{t('agents.builtinConnector')}</span>
            </label>
            {connectors.map((c) => (
              <label key={c.id} className="flex cursor-pointer items-center gap-1.5 text-xs">
                <Checkbox checked={draft.connectorIds.includes(c.id)} onChange={() => toggleConnector(c.id)} />
                <span className="truncate">{c.name}</span>
              </label>
            ))}
          </div>
          {!can('integrations.manage')
            ? <p className="mt-1 text-[11px] text-faint">{t('agents.connectorsNoAccess')}</p>
            : connectors.length === 0 ? <p className="mt-1 text-[11px] text-faint">{t('agents.connectorsEmpty')}</p> : null}
        </div>

        <div className="flex items-center justify-between gap-4 border-t border-border pt-3">
          <div className="min-w-0">
            <div className="text-[13px] font-medium">{t('agents.confirmIrreversible')}</div>
            <div className="mt-0.5 text-xs text-muted-foreground">{t('agents.confirmIrreversibleHint')}</div>
          </div>
          <Switch checked={draft.confirmIrreversible} onChange={(v) => set('confirmIrreversible', v)} label={t('agents.confirmIrreversible')} />
        </div>

        <div className="flex items-center justify-between gap-4 border-t border-border pt-3">
          <div className="min-w-0">
            <div className="text-[13px] font-medium">{t('agents.agentEnabled')}</div>
            <div className="mt-0.5 text-xs text-muted-foreground">{t('agents.agentEnabledHint')}</div>
          </div>
          <Switch checked={draft.enabled} onChange={(v) => set('enabled', v)} label={t('agents.agentEnabled')} />
        </div>

        <DialogFooter>
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" size="sm" disabled={!draft.name.trim() || save.isPending}>
            {save.isPending ? <Spinner /> : <Bot size={14} />} {agent ? t('common.save') : t('common.create')}
          </Button>
        </DialogFooter>
      </DialogBody>
    </Dialog>
  );
}

/* ────────────────────────────── Panel ────────────────────────────── */

export function AgentsPanel() {
  const t = useT();
  const can = useCan();
  const qc = useQueryClient();
  const usersQ = useUsersLookup();
  const agentsQ = useAgents();
  const rolesQ = useQuery({ queryKey: ['roles'], queryFn: () => api.get<{ data: RoleRow[] }>('/roles') });
  const credsQ = useQuery({
    queryKey: ['agent-credentials'],
    queryFn: () => api.get<{ data: CredentialView[] }>('/agent-credentials').then((r) => r.data),
  });
  const overviewQ = useQuery({
    queryKey: ['agents-overview'],
    queryFn: () => api.get<OverviewResponse>('/agents/overview'),
    refetchInterval: 30_000,
  });

  const [credOpen, setCredOpen] = useState(false);
  const [editing, setEditing] = useState<AgentLookup | null>(null);
  const [agentOpen, setAgentOpen] = useState(false);

  const credentials = credsQ.data ?? [];
  const agents = agentsQ.data ?? [];
  const roles = rolesQ.data?.data ?? [];
  const overview = overviewQ.data;
  const users = usersQ.data ?? [];
  const connectorsQ = useMcpConnectors(can('integrations.manage'));
  const connectorName = useMemo(
    () => new Map((connectorsQ.data ?? []).map((c) => [c.id, c.name])),
    [connectorsQ.data],
  );

  const openAgent = (agent: AgentLookup | null) => { setEditing(agent); setAgentOpen(true); };
  const botsQ = useTeamBots();
  const [kindOpen, setKindOpen] = useState(false);
  const [creatingBot, setCreatingBot] = useState(false);
  const [botId, setBotId] = useState<string | null>(null);
  const [fromChooser, setFromChooser] = useState(false);
  const entries = mergeAgents(agents, botsQ.data ?? []);
  const list = listView([agentsQ, botsQ], entries.length);
  const noWorker = noWorkerOnline(overview);
  // The kind chooser closes as its form opens, so the form cannot hand focus
  // back to it: back to New agent instead, where the keyboard user started.
  const newAgentRef = useRef<HTMLButtonElement>(null);
  const backToNewAgent = () => setTimeout(() => newAgentRef.current?.focus(), 0);
  // The outage line links to Technical details: open it and bring it into view,
  // with focus on its toggle so the keyboard lands where the eye does.
  const [techOpen, setTechOpen] = useState(false);
  const techRef = useRef<HTMLButtonElement>(null);
  const showTechnical = () => {
    setTechOpen(true);
    techRef.current?.focus({ preventScroll: true });
    techRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  return (
    <div>
      <SectionHead title={t('settings.agents')} desc={t('agents.desc')} />

      {/* ── Claude and Codex access: without it nothing ordi runs can work ── */}
      <section aria-labelledby="agents-connection">
        <SubHead
          title={<span id="agents-connection">{t('agents.connection')}</span>}
          desc={t('agents.connectionDesc')}
          actions={<Button size="sm" variant="outline" onClick={() => setCredOpen(true)}><Plus size={14} aria-hidden /> {t('agents.addCredential')}</Button>}
        />
        {credsQ.isLoading ? (
          <Skeleton className="h-16 w-full" />
        ) : credentials.length === 0 ? (
          <RowList className="flex items-start gap-3 px-3 py-3">
            <div className="grid h-8 w-8 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground"><KeyRound size={15} aria-hidden /></div>
            <div className="min-w-0">
              <p className="text-[13px] font-medium">{t('agents.noCredentials')}</p>
              <p className="mt-0.5 text-xs text-muted-foreground">{t('agents.noCredentialsHint')}</p>
            </div>
          </RowList>
        ) : (
          <div className="space-y-2">
            {credentials.map((c) => <CredentialCard key={c.id} cred={c} users={users} />)}
          </div>
        )}
      </section>

      {/* ── The ordi assistant spends the same access (plan 2026-11-28-001, R24) ── */}
      <AssistantCard />
      <VoiceCard />
      <MessengersCard />

      {/* ── One list: the agents ordi runs and the ones that connect from outside ── */}
      <section className="mt-10" aria-labelledby="agents-list">
        <SubHead
          title={<span id="agents-list">{t('agents.list')}</span>}
          desc={<>{t('agents.listDesc')} {t('agents.ownAgentPrefix')} <Link to="/profile/connections" className="text-foreground underline underline-offset-2 hover:no-underline">{t('agents.ownAgentLink')}</Link>.</>}
          actions={<Button ref={newAgentRef} size="sm" onClick={() => setKindOpen(true)}><Plus size={14} aria-hidden /> {t('agents.new')}</Button>}
        />
        {noWorker && (
          <p className="mb-2 flex items-start gap-1.5 rounded-md border border-warning/40 bg-warning/5 px-2.5 py-2 text-xs">
            <TriangleAlert size={13} aria-hidden className="mt-px shrink-0 text-warning" />
            <span>
              {t('agents.noWorkerShort')}{' '}
              <button type="button" onClick={showTechnical} className="rounded-sm font-medium text-foreground underline underline-offset-2 hover:no-underline">
                {t('agents.technical')}
              </button>
            </span>
          </p>
        )}

        {list.failed && (
          <p className="mb-2 flex items-center gap-2 text-xs text-muted-foreground">
            {t('agents.listLoadFailed')}
            <Button size="xs" variant="ghost" onClick={() => { void agentsQ.refetch(); void botsQ.refetch(); }}>{t('common.retry')}</Button>
          </p>
        )}
        {list.skeleton ? (
          <div className="space-y-2">{[0, 1].map((i) => <Skeleton key={i} className="h-12 w-full" />)}</div>
        ) : list.empty ? (
          <RowList className="flex items-start gap-3 px-3 py-3">
            <div className="grid h-8 w-8 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground"><Bot size={15} aria-hidden /></div>
            <div className="min-w-0">
              <p className="text-[13px] font-medium">{t('agents.none')}</p>
              <p className="mt-0.5 text-xs text-muted-foreground">{t('agents.noneHint')}</p>
            </div>
          </RowList>
        ) : entries.length === 0 ? null : (
          <RowList>
            <ul>
              {entries.map((e) => (
                <li key={e.id} className="anim-fade-in flex items-center gap-3 border-b border-border px-3 py-2.5 last:border-0">
                  <Avatar
                    name={e.agent.name} src={e.agent.avatar} size={28} agent
                    className={e.kind === 'outside' && !e.agent.isActive ? 'opacity-50' : undefined}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-[13px] font-medium">{e.agent.name}</span>
                      <KindLabel kind={e.kind} />
                      {e.kind === 'ordi' && <Badge>{t(`agents.runtime.${e.agent.runtime}`, e.agent.runtime)}</Badge>}
                    </div>
                    {e.kind === 'ordi' ? (
                      <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                        <span>{e.agent.roleName || '–'}</span>
                        <span>· {t(`agents.policy.${e.agent.assignPolicy}`, e.agent.assignPolicy)}</span>
                        <span>· {fill(t(e.agent.connectorIds.length === 1 ? 'agents.connectorsCount.one' : 'agents.connectorsCount'), { n: e.agent.connectorIds.length })}</span>
                        <span>· {fill(t(e.agent.projectIds.length === 1 ? 'agents.projectsCount.one' : 'agents.projectsCount'), { n: e.agent.projectIds.length })}</span>
                        {e.agent.connectorIds.length > 0 && connectorName.size > 0 && (
                          <span className="truncate">
                            · {e.agent.connectorIds.map((id) => connectorName.get(id)).filter(Boolean).join(', ')}
                          </span>
                        )}
                      </div>
                    ) : <TeamBotSummary agent={e.agent} />}
                  </div>
                  {e.kind === 'ordi'
                    ? <AgentStatusChip status={agentStatus(e.agent, noWorker)} />
                    : <StatusChip tone={e.agent.isActive ? 'ok' : 'off'}>{e.agent.isActive ? t('agents.botOn') : t('agents.stateDisabled')}</StatusChip>}
                  {/* One action on every row, whichever kind: everything else
                      about the agent, switching it off included, is inside. */}
                  <Button
                    size="xs" variant="outline"
                    aria-label={fill(t('agents.manageNamed'), { name: e.agent.name })}
                    onClick={() => (e.kind === 'ordi' ? openAgent(e.agent) : setBotId(e.id))}
                  >
                    {t('agents.manage')}
                  </Button>
                </li>
              ))}
            </ul>
          </RowList>
        )}
      </section>

      {/* ── Technical details: what runs the agents, rarely needed ── */}
      <Disclosure label={t('agents.technical')} className="mt-10" open={techOpen} onOpenChange={setTechOpen} buttonRef={techRef}>
        <div className="space-y-3 pb-1 pl-5 pt-3">
          <SubHead title={t('agents.workers')} desc={t('agents.workersDesc')} className="mb-0" />
          {overviewQ.isLoading ? (
            <Skeleton className="h-24 w-full" />
          ) : overview ? (
            <Card className="p-4">
              {/* The api's own worker being off is the normal shape of a deployment
                  with a separate agent-worker container; it is only a problem when
                  no worker at all is online. */}
              {noWorker && (
                <p className="mb-3 rounded-md border border-warning/40 bg-warning/5 p-2.5 text-xs text-warning">{t('agents.workerDisabled')}</p>
              )}
              <div className="flex flex-wrap gap-2">
                {overview.runtimes.map((r) => (
                  <span key={r.key} className="flex items-center gap-1.5 rounded-md border border-border px-2 py-1 text-xs">
                    <Cpu size={13} aria-hidden className="text-muted-foreground" />
                    {t(`agents.runtime.${r.key}`, r.key)}
                    {r.available
                      ? <Badge className={r.installed ? 'bg-success/10 text-success' : 'bg-muted text-muted-foreground'}>
                          {r.installed ? t('agents.runtimeInstalled') : t('agents.runtimeMissing')}
                        </Badge>
                      : <Badge>{t('agents.comingSoon')}</Badge>}
                  </span>
                ))}
              </div>

              {overview.workers.length === 0 ? (
                <p className="mt-3 text-xs text-muted-foreground">{t('agents.noWorkers')}</p>
              ) : (
                <RowList className="mt-3">
                  {overview.workers.map((w) => (
                    <div key={w.id} className="flex items-center gap-3 border-b border-border px-3 py-2 last:border-0">
                      <Server size={14} aria-hidden className="shrink-0 text-muted-foreground" />
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-mono text-[11px]">{w.id}</div>
                        <div className="text-[11px] text-faint">
                          {fill(t('agents.workerRunning'), { running: w.running, concurrency: w.concurrency })}
                          {w.version ? ` · v${w.version}` : ''}
                          {' · '}{fill(t('agents.workerSeen'), { when: fmtRelative(w.lastSeenAt) })}
                        </div>
                      </div>
                      <StatusChip tone={w.online ? 'ok' : 'off'}>{w.online ? t('agents.workerOnline') : t('agents.workerOffline')}</StatusChip>
                    </div>
                  ))}
                </RowList>
              )}

              {overview.connectorCallbackUrl && (
                <p className="mt-3 break-all text-[11px] text-faint">
                  {t('agents.callbackUrl')}: <span className="font-mono">{overview.connectorCallbackUrl}</span>
                </p>
              )}
            </Card>
          ) : null}
        </div>
      </Disclosure>

      <AddCredentialDialog open={credOpen} onClose={() => setCredOpen(false)} credentials={credentials} />
      <NewAgentKindDialog
        open={kindOpen}
        onClose={() => setKindOpen(false)}
        onPick={(kind) => { setKindOpen(false); setFromChooser(true); if (kind === 'ordi') openAgent(null); else setCreatingBot(true); }}
      />
      <AgentDialog
        open={agentOpen}
        onClose={() => { setAgentOpen(false); if (fromChooser) { setFromChooser(false); backToNewAgent(); } }}
        agent={editing}
        roles={roles}
        credentials={credentials}
      />
      <CreateTeamBotDialog
        open={creatingBot}
        onClose={() => { setCreatingBot(false); setFromChooser(false); backToNewAgent(); }}
        onCreated={(id) => { setCreatingBot(false); setFromChooser(false); setBotId(id); }}
      />
      <TeamBotDialog id={botId} onClose={() => setBotId(null)} />
    </div>
  );
}

/** Whether an agent ordi runs can take work now, and if not, why – in words, not only a colour. */
function AgentStatusChip({ status }: { status: ReturnType<typeof agentStatus> }) {
  const t = useT();
  const tone = status === 'ready' ? 'ok' : status === 'off' ? 'off' : 'warn';
  const label = status === 'ready' ? t('agents.ready') : status === 'off' ? t('agents.stateDisabled')
    : status === 'noWorker' ? t('agents.waitingForWorker') : t('agents.needsCredential');
  return <StatusChip tone={tone}>{label}</StatusChip>;
}

/** Which kind an agent is, in words: the list holds both. */
function KindLabel({ kind }: { kind: AgentKind }) {
  const t = useT();
  return (
    <Badge className="shrink-0">
      {kind === 'ordi' ? <Bot size={12} aria-hidden /> : <Plug size={12} aria-hidden />}
      {kind === 'ordi' ? t('agents.kind.ordi') : t('agents.kind.outside')}
    </Badge>
  );
}

/**
 * "New agent" asks first which kind, in one line each, then hands over to
 * that kind's own create flow.
 */
function NewAgentKindDialog({ open, onClose, onPick }: { open: boolean; onClose: () => void; onPick: (kind: AgentKind) => void }) {
  const t = useT();
  const option = (kind: AgentKind, icon: React.ReactNode) => (
    <button
      type="button"
      onClick={() => onPick(kind)}
      className="flex w-full items-start gap-3 rounded-lg border border-border bg-card px-3 py-3 text-left transition-colors duration-150 hover:border-border-strong hover:bg-muted"
    >
      <div className="grid h-8 w-8 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground">{icon}</div>
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-medium">{t(`agents.kind.${kind}`)}</div>
        <div className="mt-0.5 text-xs text-muted-foreground">{t(`agents.kindHint.${kind}`)}</div>
      </div>
      <ChevronRight size={15} aria-hidden className="mt-2 shrink-0 text-muted-foreground" />
    </button>
  );
  return (
    <Dialog open={open} onClose={onClose} title={t('agents.newKindTitle')} width={460}>
      <DialogBody space="tight">
        {option('ordi', <Bot size={15} aria-hidden />)}
        {option('outside', <Plug size={15} aria-hidden />)}
      </DialogBody>
    </Dialog>
  );
}
