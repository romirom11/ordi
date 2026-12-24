/**
 * Shared query hooks for lookups used across unrelated features.
 *
 * A React Query cache entry is keyed by name only, so two features fetching
 * the same endpoint under the same key MUST agree on the stored shape –
 * otherwise whichever mounts first wins and the other one reads the wrong
 * type at runtime. Anything shared lives here, unwrapped to a plain array.
 */
import { useMemo } from 'react';
import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import { api, qs } from './api';
import { compareVersions, isVersion } from './version';
import type { AgentProposal } from './inbox';
import { deliveryPoll } from '../components/content/delivery';
import {
  AGENT_RUN_ACTIVE_STATUSES, ASSISTANT_SEARCH_MIN, type AssistantPage, type AutomationDryRunView, type AutomationEvent, type AutomationMatchingEvent, type AutomationMatchingEventsInput, type AutomationNotify, type AutomationSchedule, type ContentItemStatus, type ContentItemType,
  type AssistantQuote, type ContentAssetStatus, type ContentAssetType, type MessengerProvider, type MessengersSettingsView, type MyMessengerView, type SkillDraftView, type SkillView, type SuggestionKindView, type SuggestionList, type SuggestionSettings, type SuggestionWorkspaceSettings,
} from '@ordi/shared';

export interface UserLookup {
  id: string;
  /** Always set by the API – users cannot exist without a name. */
  name: string;
  email?: string | null;
  avatar?: string | null;
  /**
   * Deactivated users are included so historical records (comments, audit
   * rows, memberships) keep their name and photo. Pickers filter with
   * `activeUsers()`; renderers must not.
   */
  isActive?: boolean;
  /** `agent` marks an AI agent employee – rendered with a badge everywhere. */
  actorType?: string;
  /** For agents: `managed` – ordi runs it; `external` – it connects from outside and has no runs. */
  agentKind?: 'managed' | 'external' | 'personal' | null;
  /** A person's own agent: whose it is. */
  ownerUserId?: string | null;
}

/** Everyone in the workspace, past and present – for resolving people on records. */
export function useUsersLookup(): UseQueryResult<UserLookup[]> {
  return useQuery({
    queryKey: ['users-lookup'],
    queryFn: () => api.get<{ data: UserLookup[] }>('/users/lookup').then((r) => r.data),
    staleTime: 5 * 60_000,
  });
}

/** The pickable subset of a lookup result: people who can still be assigned. */
export function activeUsers<T extends { isActive?: boolean; agentKind?: string | null }>(users: T[] | undefined): T[] {
  // People's own agents are never picked – not as assignees, reporters,
  // members or successors: they work their owner's tasks.
  return (users ?? []).filter((u) => u.isActive !== false && u.agentKind !== 'personal');
}

/**
 * Alphabetical copy for pickers. The API lists newest-first (ULID desc), which
 * reads as random in a dropdown of fifty client names.
 */
export function byName<T extends { name: string }>(rows: T[] | undefined): T[] {
  return [...(rows ?? [])].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
}

export type ProjectMemberRole = 'admin' | 'member' | 'viewer';

export interface ProjectMember {
  projectId: string;
  userId: string;
  role: ProjectMemberRole;
  canWriteTasks: boolean;
}

/**
 * Which vocabulary a label belongs to. Task labels ("Bug", "Frontend"),
 * project labels ("Retainer", "Internal") and lead labels are separate sets –
 * a picker only ever shows its own.
 */
export type LabelScope = 'task' | 'project' | 'lead';

export interface LabelLookup { id: string; name: string; color?: string | null; scope?: LabelScope }

/** The label vocabulary of one scope – read by every picker and the filters. */
export function useLabels(scope: LabelScope): UseQueryResult<LabelLookup[]> {
  return useQuery({
    queryKey: ['labels', scope],
    queryFn: () => api.get<{ data: LabelLookup[] }>(`/labels${qs({ scope })}`).then((r) => r.data),
    staleTime: 5 * 60_000,
  });
}

export interface TaskStatusLookup {
  id: string;
  name: string;
  category: string;
  color: string;
  position: number;
  isDefault?: boolean;
}

/**
 * The status vocabulary of one project, in board order (the API sorts by
 * position). Read by the project views, the task page and every status picker –
 * including the ones on My tasks, which hit a different project per row.
 */
export function useTaskStatuses(projectId: string, enabled = true): UseQueryResult<TaskStatusLookup[]> {
  return useQuery({
    queryKey: ['task-statuses', projectId],
    queryFn: () => api.get<{ data: TaskStatusLookup[] }>(`/projects/${projectId}/task-statuses`).then((r) => r.data),
    enabled: enabled && !!projectId,
    staleTime: 5 * 60_000,
  });
}

/** Members of one project – read by both the properties rail and the access panel. */
export function useProjectMembers(projectId: string): UseQueryResult<ProjectMember[]> {
  return useQuery({
    queryKey: ['project-members', projectId],
    queryFn: () => api.get<{ data: ProjectMember[] }>(`/projects/${projectId}/members`).then((r) => r.data),
  });
}

export interface LeaveTypeLookup {
  id: string;
  name: string;
  isPaid?: boolean;
  needsApproval?: boolean;
  affectsBalance?: boolean;
  allowHalfDay?: boolean;
  /** numeric columns arrive as strings */
  annualQuota?: string | number;
  carryForwardLimit?: string | number;
  carryForwardExpiry?: string | null;
}

/** The absence vocabulary – read by the request form and edited in settings. */
export function useLeaveTypes(): UseQueryResult<LeaveTypeLookup[]> {
  return useQuery({
    queryKey: ['leaveTypes'],
    queryFn: () => api.get<{ data: LeaveTypeLookup[] }>('/leave-types').then((r) => r.data),
  });
}

export interface Holiday {
  id: string;
  /** 'YYYY-MM-DD' */
  date: string;
  name: string;
  calendarId?: string;
}

/** Public holidays from every calendar – the team calendar paints them, and a
 *  leave request is not charged for them. */
export function useHolidays(): UseQueryResult<Holiday[]> {
  return useQuery({
    queryKey: ['holidays'],
    queryFn: () => api.get<{ data: Holiday[] }>('/holidays').then((r) => r.data),
    staleTime: 5 * 60_000,
  });
}

/**
 * The same list in the shape `leaveDays()` takes. This is every calendar, while
 * the API charges a request against the calendars assigned to that employee –
 * the same approximation the API itself falls back to while assignment has no
 * UI, and the API stays the authority on the number that is stored.
 */
export function useHolidaySet(): ReadonlySet<string> {
  const { data } = useHolidays();
  return useMemo(() => new Set((data ?? []).map((h) => (h.date ?? '').slice(0, 10))), [data]);
}

/** One leave type's standing for a person and period, as `/leave-entitlements` reports it. */
export interface LeaveEntitlement {
  leaveTypeId: string;
  leaveTypeName: string;
  period: string;
  allocated: number;
  carried: number;
  used: number;
  /** Days undecided requests already hold. */
  pending: number;
  /** allocated + carried − used − pending. */
  remaining: number;
  /** False for a type with no quota, or one that does not draw down a balance. */
  tracked: boolean;
  affectsBalance: boolean;
  allowHalfDay: boolean;
  annualQuota: number;
}

/**
 * Days still bookable per leave type. Without an employeeId this is the caller's
 * own card – self-service, no people.read needed; with one it is that person's,
 * which the API gates on people.read. Errors are not retried: an account with no
 * employee record has no entitlement to report and the card says so instead.
 */
export function useLeaveEntitlements(employeeId?: string): UseQueryResult<LeaveEntitlement[]> {
  return useQuery({
    queryKey: ['leave-entitlements', employeeId ?? 'me'],
    queryFn: () => api
      .get<{ data: LeaveEntitlement[] }>(`/leave-entitlements${qs({ employeeId })}`)
      .then((r) => r.data),
    retry: false,
  });
}

/**
 * The same lookup as a map, for tables that render an owner per row. Three CRM
 * tabs were each building this from `useUsersLookup` by hand, and one of them
 * forgot the memo so it rebuilt on every keystroke.
 */
export function useUserMap() {
  const usersQ = useUsersLookup();
  const byId = useMemo(
    () => new Map((usersQ.data ?? []).map((user) => [user.id, user])),
    [usersQ.data],
  );
  return byId;
}

/* ────────────────────────── AI agent employees ────────────────────────── */

/** An agent employee as `/agents` describes it (plan 2026-09-05-001). */
export interface AgentLookup {
  id: string;
  name: string;
  email: string;
  avatar: string | null;
  roleId: string;
  roleName: string;
  isActive: boolean;
  runtime: string;
  model: string | null;
  instructions: string;
  completionCategory: string;
  assignPolicy: string;
  maxRunMinutes: number;
  maxTurns: number;
  maxBudgetUsd: number | null;
  concurrency: number;
  credentialId: string | null;
  fallbackCredentialId: string | null;
  enabled: boolean;
  /** "Ask before irreversible actions": destructive tool calls wait for a person's approval. */
  confirmIrreversible: boolean;
  connectorIds: string[];
  projectIds: string[];
  /** False while no active credential resolves for the agent. */
  dispatchable: boolean;
  version: number;
  createdAt: string;
  updatedAt: string;
}

/**
 * The workspace's agents – read by the Agents panel and by the member dialog,
 * which only needs to know that the list changed after it creates one.
 * Requires `agents.manage`, so callers without it pass `enabled: false`.
 */
export function useAgents(enabled = true): UseQueryResult<AgentLookup[]> {
  return useQuery({
    queryKey: ['agents'],
    queryFn: () => api.get<{ data: AgentLookup[] }>('/agents').then((r) => r.data),
    enabled,
  });
}

/**
 * The agents' proposals on one task, newest first (the runs block). Pending
 * ones refresh over the live stream (`agent.proposal`) and once a minute, so
 * one that expires leaves the block too.
 */
export function useTaskProposals(taskId: string): UseQueryResult<AgentProposal[]> {
  return useQuery({
    queryKey: ['agent-proposals', taskId],
    queryFn: () => api.get<{ data: AgentProposal[] }>(`/agent-proposals?taskId=${encodeURIComponent(taskId)}`).then((r) => r.data),
    refetchInterval: (query) => ((query.state.data ?? []).some((p) => p.status === 'pending') ? 60_000 : false),
  });
}

/** A workspace MCP connector as `/mcp-connectors` describes it. */
export interface McpConnectorLookup {
  id: string;
  slug: string;
  name: string;
  source: string;
  libraryKey: string | null;
  transport: string;
  url: string | null;
  command: string | null;
  args: string[];
  authMode: string;
  status: string;
  tools: { name: string; description?: string }[];
  toolCount: number;
  lastTestedAt: string | null;
  lastError: string | null;
  /** Which secret keys are stored – never their values. */
  secretKeys: string[];
  oauth: { authorized: boolean; authorizedBy: string | null; authorizedAt: string | null; pending: boolean } | null;
  agentCount: number;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
}

/**
 * The connector library of this workspace – read by the Connectors panel, the
 * agent editor and the member dialog. Requires `integrations.manage`.
 */
export function useMcpConnectors(enabled = true): UseQueryResult<McpConnectorLookup[]> {
  return useQuery({
    queryKey: ['mcp-connectors'],
    queryFn: () => api.get<{ data: McpConnectorLookup[] }>('/mcp-connectors').then((r) => r.data),
    enabled,
  });
}

/* ── The ordi assistant (plan 2026-11-28-001, U5) ── */

/** Why a turn cannot start now, as the API names it (R23, R43). */
export interface AssistantRefusal { reason: 'assistant_off' | 'no_credential' | 'turn_limit' | 'cost_limit' | 'no_permission'; message: string; limit?: number; used?: number }

export interface AssistantStatus {
  enabled: boolean;
  refusal: AssistantRefusal | null;
  usage: { turns: number; costUsd: number };
  limits: { monthlyTurnLimit: number | null; monthlyCostLimitUsd: number | null };
  /** Whom a dictated recording goes to; null without the workspace's transcription, absent on an older server. */
  transcription?: { id: string; provider: 'openai' | 'custom'; name: string } | null;
}

export interface AssistantConversation {
  id: string;
  title: string;
  preview: string;
  archived: boolean;
  lastMessageAt: string;
  createdAt: string;
  activeRun: { id: string; status: string } | null;
  /** An answer the person has not seen, on any of their devices. */
  unread: boolean;
  /** The last answer failed and nothing has run since. */
  failed: boolean;
  /** Actions that wait for their approval. */
  pendingApprovals: number;
  /** Held in a messenger, where the assistant sees less; null for the app's own, absent on an older server. */
  channel?: { provider: MessengerProvider; amounts: boolean } | null;
  version: number;
}

/** A conversation the search found: in the message `match` names, or by its title alone. */
export interface AssistantConversationMatch extends AssistantConversation {
  match: { messageId: string; snippet: string } | null;
}

export interface AssistantMessage {
  id: string;
  role: 'user' | 'assistant' | 'notice';
  text: string;
  status: string;
  runId: string | null;
  page: AssistantPage | null;
  /**
   * A decided proposal's { proposalId, status }; or kind 'not_started': the next turn was refused, with the reason.
   * From a messenger: `channel`, and `quote`, somebody else's text passed on with it.
   */
  meta: {
    proposalId?: string; status?: string; kind?: 'not_started'; reason?: AssistantRefusal['reason']; limit?: number;
    channel?: MessengerProvider; quote?: AssistantQuote;
    /** On the person's message: the skill it runs, by name. */
    skill?: { id: string; name: string; by?: string | null };
    /** On an answer: the skills the assistant found by name and followed. */
    skills?: { id: string; name: string; by?: string | null }[];
    /** On an answer: somebody else's it was asked for and the person has not read yet. */
    toConfirm?: { id: string; name: string; by?: string | null }[];
  };
  error: string | null;
  createdAt: string;
}

export interface AssistantConversationDetail {
  conversation: AssistantConversation;
  messages: AssistantMessage[];
  proposals: AgentProposal[];
}

/** One row of a run's live log, as ['agent-run-events', runId] stores it everywhere (lib/sse.ts appends to it). */
export interface RunEventRow { id: string; seq: number; type: string; payload: Record<string, unknown>; createdAt: string }

/** What ordi noticed for me (plan 2026-12-24-003). The stream refreshes it; the interval covers what no event says. */
export function useSuggestions(enabled = true): UseQueryResult<SuggestionList> {
  return useQuery({
    queryKey: ['suggestions', 'list'],
    queryFn: () => api.get<SuggestionList>('/suggestions'),
    enabled,
    refetchInterval: 5 * 60_000,
  });
}

export function useSuggestionSettings(): UseQueryResult<{ mine: SuggestionSettings; workspace: SuggestionWorkspaceSettings }> {
  return useQuery({
    queryKey: ['suggestions', 'settings'],
    queryFn: () => api.get<{ mine: SuggestionSettings; workspace: SuggestionWorkspaceSettings }>('/suggestions/settings'),
  });
}

/** The kinds with their switches: those I could get, or all of them for the workspace's settings. */
export function useSuggestionKinds(scope: 'mine' | 'workspace'): UseQueryResult<SuggestionKindView[]> {
  return useQuery({
    queryKey: ['suggestions', 'kinds', scope],
    queryFn: () => api.get<{ data: SuggestionKindView[] }>(`/suggestions/kinds${scope === 'workspace' ? '?scope=workspace' : ''}`).then((r) => r.data),
  });
}

export function useAssistantStatus(enabled = true): UseQueryResult<AssistantStatus> {
  return useQuery({
    queryKey: ['assistant', 'status'],
    queryFn: () => api.get<AssistantStatus>('/assistant'),
    enabled,
    staleTime: 30_000,
  });
}

/** Everything about the assistant in messengers is under this key. */
export const MESSENGERS_KEY = ['messengers'] as const;

/** The workspace's bot, for whoever manages agents. Read again while on screen: whether it answers changes by itself. */
export function useMessengersSettings(): UseQueryResult<MessengersSettingsView> {
  return useQuery({
    queryKey: [...MESSENGERS_KEY, 'settings'],
    queryFn: () => api.get<MessengersSettingsView>('/messengers'),
    refetchInterval: 15_000,
  });
}

/** The messengers I can write to the assistant from. `waiting`: a code is on screen, and the account is linked elsewhere. */
export function useMyMessengers(enabled: boolean, waiting = false): UseQueryResult<MyMessengerView[]> {
  return useQuery({
    queryKey: [...MESSENGERS_KEY, 'mine'],
    queryFn: () => api.get<{ data: MyMessengerView[] }>('/messengers/mine').then((r) => r.data),
    enabled,
    refetchInterval: waiting ? 2_000 : false,
    // The person is in the messenger, maybe over this window.
    refetchIntervalInBackground: waiting,
  });
}

/** While a turn is running anywhere it also polls, the fallback for a dropped stream. */
export function useAssistantConversations(archived: boolean, enabled = true): UseQueryResult<AssistantConversation[]> {
  return useQuery({
    queryKey: ['assistant', 'conversations', archived ? 'archived' : 'active'],
    queryFn: () => api.get<{ data: AssistantConversation[] }>(`/assistant/conversations${archived ? '?archived=1' : ''}`).then((r) => r.data),
    enabled,
    refetchInterval: (query) => (query.state.data?.some((c) => c.activeRun) ? 5000 : false),
  });
}

/**
 * Apart from ['assistant'], which every step of a turn refreshes: the search
 * runs again only when a message, a title or the archive changed (lib/sse.ts).
 */
export const ASSISTANT_SEARCH_KEY = ['assistant-search'] as const;

/** Titles and messages of my conversations, archived ones too. The last results stay while the next are on their way. */
export function useAssistantSearch(q: string): UseQueryResult<AssistantConversationMatch[]> {
  return useQuery({
    queryKey: ['assistant-search', q],
    queryFn: () => api.get<{ data: AssistantConversationMatch[] }>(`/assistant/conversations/search${qs({ q })}`).then((r) => r.data),
    enabled: q.length >= ASSISTANT_SEARCH_MIN,
    placeholderData: (prev) => prev,
  });
}

/**
 * One conversation with its messages and proposals. While a turn is active it
 * also polls, the fallback for a dropped stream.
 */
export function useAssistantConversation(id: string | null): UseQueryResult<AssistantConversationDetail> {
  return useQuery({
    queryKey: ['assistant', 'conversation', id],
    queryFn: () => api.get<AssistantConversationDetail>(`/assistant/conversations/${id}`),
    enabled: !!id,
    refetchInterval: (query) => (query.state.data?.conversation.activeRun ? 5000 : false),
  });
}

/** A text the content editor asked for: POST and GET /content/suggestions. */
export interface ContentSuggestion {
  id: string;
  status: 'working' | 'waiting' | 'ready' | 'failed' | 'cancelled';
  parts: { body: string }[];
  error: string | null;
}

/** GET /content/publish-queue: approved and overdue or due today, then the next seven days. */
export interface PublishQueue {
  date: string;
  timeZone: string;
  /** Cards: with the approved snapshot, its hash and the media. */
  due: ContentItem[];
  moreDue: boolean;
  /** Of `due`, those whose time has come and that this person publishes. */
  yours: string[];
  later: ContentItem[];
}

/** Under ['content-items'], so whatever refreshes the plan refreshes the queue. */
export function usePublishQueue(enabled = true): UseQueryResult<PublishQueue> {
  return useQuery({
    queryKey: ['content-items', 'publish-queue'],
    queryFn: () => api.get<PublishQueue>('/content/publish-queue'),
    enabled,
    // Time passes too: what comes due shows up on a page left open.
    refetchInterval: (q) => deliveryPoll(q.state.data?.due ?? [], 60_000),
  });
}

/** Under ['assistant']: the end of its turn arrives as the assistant's news (lib/sse.ts). Polls too, for a dropped stream. */
export function useContentSuggestion(id: string | null): UseQueryResult<ContentSuggestion> {
  return useQuery({
    queryKey: ['assistant', 'suggestion', id],
    queryFn: () => api.get<ContentSuggestion>(`/content/suggestions/${id}`),
    enabled: !!id,
    refetchInterval: (query) => (!query.state.data || ['working', 'waiting'].includes(query.state.data.status) ? 3000 : false),
  });
}

/** My skills and the shared ones. Under ['assistant'], as the assistant itself may write one. */
export function useSkills(enabled = true): UseQueryResult<SkillView[]> {
  return useQuery({
    queryKey: ['assistant', 'skills'],
    queryFn: () => api.get<{ data: SkillView[] }>('/skills').then((r) => r.data),
    enabled,
  });
}

/** A skill being drafted from a chat. The end of its turn arrives as useContentSuggestion's does. */
export function useSkillDraft(id: string | null): UseQueryResult<SkillDraftView> {
  return useQuery({
    queryKey: ['assistant', 'skill-draft', id],
    queryFn: () => api.get<SkillDraftView>(`/skills/drafts/${id}`),
    enabled: !!id,
    refetchInterval: (query) => (!query.state.data || ['working', 'waiting'].includes(query.state.data.status) ? 3000 : false),
  });
}

/** A project's brief being written from a won deal, polled like a content suggestion. */
export interface BriefTurn { id: string; status: ContentSuggestion['status']; text: string; error: string | null }

export function useBriefTurn(id: string | null): UseQueryResult<BriefTurn> {
  return useQuery({
    queryKey: ['assistant', 'project-brief', id],
    queryFn: () => api.get<BriefTurn>(`/deals/project-briefs/${id}`),
    enabled: !!id,
    refetchInterval: (query) => (!query.state.data || ['working', 'waiting'].includes(query.state.data.status) ? 3000 : false),
  });
}

/** The live log of a turn, in the same cache the stream appends every frame to. */
export function useAssistantTurnEvents(conversationId: string, runId: string | null): UseQueryResult<RunEventRow[]> {
  return useQuery({
    queryKey: ['agent-run-events', runId],
    queryFn: () => api.get<{ data: RunEventRow[] }>(`/assistant/conversations/${conversationId}/runs/${runId}/events`).then((r) => r.data),
    enabled: !!runId,
    refetchInterval: 5000,
  });
}

/* ─────────────── Automations (plan 2026-11-28-001, U6) ─────────────── */

/** An automation as GET /automations describes it. */
export interface Automation {
  id: string;
  name: string;
  runAs: 'me' | 'agent';
  owner: { id: string; name: string };
  agent: { id: string; name: string } | null;
  instruction: string;
  /** What starts it: its schedule, or an event in the workspace (then `event`). */
  trigger: 'schedule' | 'event';
  schedule: AutomationSchedule | null;
  event: AutomationEvent | null;
  enabled: boolean;
  maxTurns: number;
  maxRunMinutes: number;
  maxRunsPerHour: number;
  notify: AutomationNotify;
  nextRunAt: string | null;
  lastRun: { id: string; status: string; at: string | null } | null;
  activeRun: { id: string; status: string } | null;
  stoppedReason: 'owner_inactive' | 'agent_disabled' | null;
  skipped: { total: number; reasons: Record<string, number> };
  /** The client or agent that made it, and that last changed what it does or when; null for a person's own hand. */
  createdVia: string | null;
  changedVia: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
}

export interface AutomationRun {
  id: string;
  status: string;
  trigger: string;
  summary: string | null;
  /** It checked and found nothing; absent from an API of an older version. */
  nothingToReport?: boolean;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
  costUsd: number | null;
}

/** What the caller manages: their personal automations, and with agents.manage the team's. */
export function useAutomations(enabled = true): UseQueryResult<Automation[]> {
  return useQuery({
    queryKey: ['automations'],
    queryFn: () => api.get<{ data: Automation[] }>('/automations').then((r) => r.data),
    enabled,
    // A run starts and ends on the ticker's schedule, not on anything this page does.
    refetchInterval: 30_000,
  });
}

/** An automation's runs, newest first; polled while one is active. */
export function useAutomationRuns(id: string | null): UseQueryResult<AutomationRun[]> {
  return useQuery({
    queryKey: ['automation-runs', id],
    queryFn: () => api.get<{ data: AutomationRun[] }>(`/automations/${id}/runs`).then((r) => r.data),
    enabled: !!id,
    refetchInterval: (query) => ((query.state.data ?? []).some((r) => (AGENT_RUN_ACTIVE_STATUSES as readonly string[]).includes(r.status)) ? 5000 : false),
  });
}

/** One run of an automation, for an Inbox report linking past the newest page of runs. */
export function useAutomationRun(automationId: string, runId: string | null, enabled: boolean): UseQueryResult<AutomationRun> {
  return useQuery({
    queryKey: ['automation-run', automationId, runId],
    queryFn: () => api.get<AutomationRun>(`/automations/${automationId}/runs/${runId}`),
    enabled: enabled && !!runId,
  });
}

/** A dry run and what it would do so far; polled while it goes. `initial` is one already read elsewhere. */
export function useAutomationDryRun(id: string | null, initial?: AutomationDryRunView): UseQueryResult<AutomationDryRunView> {
  return useQuery({
    queryKey: ['automation-dry-run', id],
    queryFn: () => api.get<AutomationDryRunView>(`/automations/dry-runs/${id}`),
    enabled: !!id,
    initialData: initial,
    refetchInterval: (query) => (!query.state.data || (AGENT_RUN_ACTIVE_STATUSES as readonly string[]).includes(query.state.data.status) ? 2000 : false),
  });
}

/** The reader's last dry run of a saved automation as of this version of it, or null. */
export function useLatestDryRun(automationId: string | null, version: number | null): UseQueryResult<AutomationDryRunView | null> {
  return useQuery({
    queryKey: ['automation-latest-dry-run', automationId, version],
    queryFn: () => api.get<{ data: AutomationDryRunView | null }>(`/automations/${automationId}/dry-run`).then((r) => r.data),
    enabled: !!automationId,
  });
}

/** The recent events an automation would have started on, newest first, to try it with one. */
export function useMatchingEvents(input: AutomationMatchingEventsInput | null): UseQueryResult<AutomationMatchingEvent[]> {
  return useQuery({
    queryKey: ['automation-matching-events', input],
    queryFn: () => api.post<{ data: AutomationMatchingEvent[] }>('/automations/matching-events', input).then((r) => r.data),
    enabled: !!input,
  });
}

/** The workspace's time zone, which a schedule saved without one is read in. */
export function useWorkspaceTimeZone(): string | undefined {
  const q = useQuery({ queryKey: ['workspace-settings'], queryFn: () => api.get<{ timezone?: string }>('/settings/workspace') });
  return q.data?.timezone;
}

/** A repository bound to projects the reader can open, with those projects. */
export interface BoundRepository { id: string; fullName: string; projectIds: string[] }

export function useBoundRepositories(): UseQueryResult<BoundRepository[]> {
  return useQuery({
    queryKey: ['bound-repositories'],
    queryFn: () => api.get<{ data: BoundRepository[] }>('/projects/repositories').then((r) => r.data),
  });
}

/** One run's log, in the cache every run log uses (['agent-run-events', runId]). */
export function useAutomationRunEvents(automationId: string, runId: string, active: boolean): UseQueryResult<RunEventRow[]> {
  return useQuery({
    queryKey: ['agent-run-events', runId],
    queryFn: () => api.get<{ data: RunEventRow[] }>(`/automations/${automationId}/runs/${runId}/events`).then((r) => r.data),
    refetchInterval: active ? 5000 : false,
  });
}

/* ── Content planning (plan 2026-11-30-001) ── */

export interface ContentSizePreset { label: string; width: number; height: number }

export interface ContentNetwork {
  id: string;
  kind: string;
  name: string;
  charLimit: number | null;
  sizePresets: ContentSizePreset[];
  position: number;
  archived: boolean;
}

export interface ContentAccount {
  id: string;
  brandId: string;
  network: { id: string; kind: string; name: string; charLimit: number | null };
  handle: string;
  url: string | null;
  kind: 'personal' | 'page' | string;
  position: number;
  archived: boolean;
  /** The channel ordi publishes it to by itself; absent for a guest. */
  channel?: { kind: string; title: string; username: string | null; botUsername: string; connectedAt: string } | null;
}

/** Where ordi's own publishing of a publication stands (delivery-state.ts in the API). */
export interface ContentDelivery {
  state: 'planned' | 'scheduled' | 'manual' | 'sending' | 'waiting' | 'published' | 'failed' | 'unknown';
  channel: { title: string; username: string | null };
  /** For a planned one, what approving it leads to when that is not going out at its time. */
  reason: 'before_connect' | 'late' | 'type' | 'at_once' | null;
  problem: ({ code: string; message: string } & Record<string, string | number>) | null;
  error: string | null;
  sent: number;
  steps: number;
  nextAttemptAt: string | null;
  attempt: string | null;
  links: string[];
  canPublishNow: boolean;
}

export interface ContentRubric {
  id: string;
  brandId: string;
  name: string;
  targetShare: number | null;
  color: string;
  position: number;
  archived: boolean;
}

export interface ContentBrandFact { id?: string; text: string; sourceUrl: string | null; confirmed: boolean }

export interface ContentBrandCard {
  language: string;
  positioning: string;
  audience: string;
  tone: string;
  bannedTopics: string[];
  bannedWords: string[];
  bannedSymbols: string[];
  neverMention: string[];
  numberRules: string;
  facts: ContentBrandFact[];
}

export interface ContentBrand {
  id: string;
  project: { id: string; key: string; name: string };
  name: string;
  color: string;
  position: number;
  version: number;
  accounts: ContentAccount[];
  /** Absent for a guest of the brand's project, with the card. */
  rubrics?: ContentRubric[];
  card?: ContentBrandCard;
  access: { edit: boolean; admin: boolean };
  updatedAt: string;
}

/** The networks accounts live on; archived ones only when asked (Settings). */
export function useContentNetworks(includeArchived = false): UseQueryResult<ContentNetwork[]> {
  return useQuery({
    queryKey: ['content-networks', includeArchived ? 'all' : 'live'],
    queryFn: () => api.get<{ data: ContentNetwork[] }>(`/content/networks${includeArchived ? '?archived=1' : ''}`).then((r) => r.data),
    staleTime: 5 * 60_000,
  });
}

/** Every brand the reader can see, across their projects. */
export function useContentBrands(): UseQueryResult<ContentBrand[]> {
  return useQuery({
    queryKey: ['content-brands'],
    queryFn: () => api.get<{ data: ContentBrand[] }>('/content/brands').then((r) => r.data),
  });
}

/** One brand with its card, accounts and rubrics. */
export function useContentBrand(id: string | null): UseQueryResult<ContentBrand> {
  return useQuery({
    queryKey: ['content-brand', id],
    queryFn: () => api.get<ContentBrand>(`/content/brands/${id}`),
    enabled: !!id,
  });
}

/* ────────────────────────── Content publications (U3) ────────────────────────── */

export interface ContentItemPart { body: string }

/** What a person approved and the publisher posts (KD7); held to its hash. */
export interface ContentSnapshot {
  accountId: string;
  accountHandle: string;
  networkId: string;
  type: string;
  publishAt: string | null;
  targetUrl: string | null;
  parts: ContentItemPart[];
  assets: string[];
}

export interface ContentTextWarningView {
  kind: 'too_long' | 'banned_symbol' | 'banned_word' | 'never_mention';
  part: number;
  text: string;
  length?: number;
  limit?: number;
  message: string;
}

/** Another account's version of the same publication, as its card lists it. */
export interface ContentSibling extends Pick<ContentItem, 'id' | 'brand' | 'account' | 'type' | 'status' | 'returned' | 'publishAt' | 'publishedUrl' | 'version'> {
  sameText: boolean;
  access: { edit: boolean };
}

/** A publication as GET /content/items and /content/items/:id describe it to the reader. */
export interface ContentItem {
  id: string;
  brand: { id: string; name: string; color: string; projectId: string };
  account: { id: string; handle: string; archived: boolean; network: { id: string; kind: string; name: string; charLimit: number | null } };
  type: ContentItemType;
  status: ContentItemStatus;
  pausedFrom: ContentItemStatus | null;
  returned: boolean;
  publishAt: string | null;
  timezone: string;
  topic: string;
  mediaNote: string | null;
  blocker: string | null;
  sources: string[];
  targetUrl: string | null;
  publishedUrl: string | null;
  publishedAt: string | null;
  assignee: { id: string; name: string; actorType: string } | null;
  /** Absent for a guest of the brand's project. */
  rubric?: { id: string; name: string; color: string; archived: boolean } | null;
  /** Absent for a guest of the brand's project. */
  ideaId?: string | null;
  siblingOf: string | null;
  externalKey: string | null;
  parts: ContentItemPart[];
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
  /** The card only. */
  snapshot?: ContentSnapshot | null;
  snapshotHash?: string | null;
  /** `via`: a client approved it on a link's page; `name` is then what they typed, if anything. */
  approvedBy?: { id: string | null; name: string; via: 'client_link' | null } | null;
  approvedAt?: string | null;
  warnings?: ContentTextWarningView[];
  /** The card only: the media pinned on it, in order (U6). */
  assets?: ContentItemAsset[];
  /** The card only: its versions for other accounts, as this reader sees them. */
  siblings?: ContentSibling[];
  /** The card and the queue, for people who read the brand card: null for an account ordi does not publish to. */
  delivery?: ContentDelivery | null;
  /** `comment`: may post a comment, by the rule the comments route applies (member of the brand's project). */
  access: { edit: boolean; review: boolean; delete: boolean; admin: boolean; comment: boolean };
}

/** Publications for the calendar and the day list, by the filters and range in `query`. */
export function useContentItems(query: Record<string, string | number | undefined>, enabled = true): UseQueryResult<ContentItem[]> {
  const q = qs(query);
  return useQuery({
    queryKey: ['content-items', q],
    queryFn: () => api.get<{ data: ContentItem[] }>(`/content/items${q}`).then((r) => r.data),
    enabled,
  });
}

/** A client's page for publications in review (plan 2026-12-24-004, U6). */
export interface ContentReviewLink {
  id: string;
  brand: { id: string; name: string; color: string };
  label: string;
  /** Null once it is dead. */
  url: string | null;
  state: 'open' | 'expired' | 'revoked';
  expiresAt: string;
  createdAt: string;
  createdBy: { id: string; name: string } | null;
  lastOpenedAt: string | null;
  items: { id: string; title: string; status: ContentItemStatus }[];
}

export function useContentReviewLinks(brandId: string | undefined): UseQueryResult<ContentReviewLink[]> {
  return useQuery({
    queryKey: ['content-review-links', brandId],
    queryFn: () => api.get<{ data: ContentReviewLink[] }>(`/content/review-links${qs({ brandId })}`).then((r) => r.data),
    enabled: !!brandId,
  });
}

/**
 * The Inbox review queue (R13): publications in review this person may
 * approve. The list says per item whether the reader may review it, by the
 * rule the approve route applies.
 */
export function useContentReviewQueue(enabled = true): UseQueryResult<ContentItem[]> {
  return useQuery({
    queryKey: ['content-items', 'review'],
    queryFn: () => api.get<{ data: ContentItem[] }>('/content/items?status=in_review&undated=1&limit=500')
      .then((r) => r.data.filter((i) => i.access.review)),
    enabled,
  });
}

/** One publication's card: parts, snapshot, warnings and what the reader may do. */
export function useContentItem(id: string | null): UseQueryResult<ContentItem> {
  return useQuery({
    queryKey: ['content-item', id],
    queryFn: () => api.get<ContentItem>(`/content/items/${id}`),
    enabled: !!id,
    refetchInterval: (q) => deliveryPoll(q.state.data ? [q.state.data] : []),
  });
}

/* ────────────────────────── Idea bank and rubric balance (U5) ────────────────────────── */

/** An idea in a brand's idea bank, as GET /content/ideas describes it; guests see none. */
export interface ContentIdea {
  id: string;
  brand: { id: string; name: string; color: string; projectId: string };
  rubric: { id: string; name: string; color: string; archived: boolean } | null;
  topic: string;
  description: string;
  sourceUrl: string | null;
  priority: 'low' | 'medium' | 'high';
  status: 'new' | 'taken' | 'dropped';
  proposedBy: { id: string; name: string; actorType: string } | null;
  /** The publication it became, while that publication lives. */
  contentItem: { id: string; status: ContentItemStatus; topic: string; publishAt: string | null } | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
  access: { edit: boolean; delete: boolean };
}

/** Ideas by the filters in `query` (brandId, rubricId, status, priority, proposedBy, q). */
export function useContentIdeas(query: Record<string, string | number | undefined>, enabled = true): UseQueryResult<ContentIdea[]> {
  const q = qs(query);
  return useQuery({
    queryKey: ['content-ideas', q],
    queryFn: () => api.get<{ data: ContentIdea[] }>(`/content/ideas${q}`).then((r) => r.data),
    enabled,
  });
}

/** One idea, for its side panel. */
export function useContentIdea(id: string | null): UseQueryResult<ContentIdea> {
  return useQuery({
    queryKey: ['content-idea', id],
    queryFn: () => api.get<ContentIdea>(`/content/ideas/${id}`),
    enabled: !!id,
  });
}

export interface RubricBalanceRow {
  id: string;
  name: string;
  color: string;
  targetShare: number | null;
  count: number;
  share: number | null;
  drift: number | null;
  drifting: boolean;
}

/** GET /content/brands/:id/rubric-balance: each live rubric's share of the period against its target. */
export interface RubricBalance {
  brand: { id: string; name: string; color: string };
  from: string;
  to: string;
  threshold: number;
  statuses: ContentItemStatus[];
  total: number;
  targetSum: number;
  rubrics: RubricBalanceRow[];
  archivedRubrics: { count: number; share: number | null };
  withoutRubric: {
    count: number;
    share: number | null;
    items: Array<{ id: string; topic: string; status: ContentItemStatus; publishAt: string | null; account: string }>;
  };
}

/** A brand's rubric balance for publish times from `from` (inclusive) to `to` (exclusive). */
export function useRubricBalance(brandId: string | null, from: string, to: string): UseQueryResult<RubricBalance> {
  return useQuery({
    queryKey: ['content-rubric-balance', brandId, from, to],
    queryFn: () => api.get<RubricBalance>(`/content/brands/${brandId}/rubric-balance${qs({ from, to })}`),
    enabled: !!brandId,
  });
}

/* ────────────────────────── Content media library (U6) ────────────────────────── */

export interface ContentAssetFile { id: string; filename: string; mime: string; size: number; src: string }

export interface ContentAssetVersion {
  id: string;
  versionNo: number;
  comment: string | null;
  rejectedReason: string | null;
  rejectedAt: string | null;
  rejectedBy: { id: string; name: string } | null;
  createdBy: { id: string; name: string } | null;
  createdAt: string;
  file: ContentAssetFile;
}

export interface ContentAsset {
  id: string;
  brand: { id: string; name: string; color: string; projectId: string };
  title: string;
  type: ContentAssetType;
  networks: Array<{ id: string; name: string; kind: string; sizePresets: ContentSizePreset[] }>;
  sizePreset: string | null;
  width: number | null;
  height: number | null;
  tags: string[];
  status: ContentAssetStatus;
  usedAt: string | null;
  description: string;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
  latest: ContentAssetVersion | null;
  versionCount: number;
  /** The asset's own read only. */
  versions?: ContentAssetVersion[];
  usedIn?: Array<{ itemId: string; topic: string; status: ContentItemStatus; publishAt: string | null; assetVersionId: string; versionNo: number }>;
  access: { edit: boolean; delete: boolean };
}

/** A pinned asset version on a publication's card. The library's state is left out for a guest. */
export interface ContentItemAsset {
  assetVersionId: string;
  position: number;
  assetId: string;
  title: string;
  type: ContentAssetType;
  versionNo: number;
  file: ContentAssetFile;
  assetStatus?: ContentAssetStatus;
  latestVersionNo?: number;
  /** The newest version's id: what "Use vN" pins, so a version uploaded after the card was read is not the one attached. */
  latestVersionId?: string;
  rejectedReason?: string | null;
  assetDeleted?: boolean;
}

/** The media library, by the filters in `query`. A guest of a project gets a 403: the library is not theirs. */
export function useContentAssets(query: Record<string, string | number | undefined>, enabled = true): UseQueryResult<ContentAsset[]> {
  const q = qs(query);
  return useQuery({
    queryKey: ['content-assets', q],
    queryFn: () => api.get<{ data: ContentAsset[] }>(`/content/assets${q}`).then((r) => r.data),
    enabled,
  });
}

/** One asset with its versions and the publications that pin it. */
export function useContentAsset(id: string | null): UseQueryResult<ContentAsset> {
  return useQuery({
    queryKey: ['content-asset', id],
    queryFn: () => api.get<ContentAsset>(`/content/assets/${id}`),
    enabled: !!id,
  });
}

/** The version the server runs. Long-lived tabs and desktop sessions should notice a deploy within minutes. */
export function useServerVersion(): string | undefined {
  return useQuery({
    queryKey: ['server-version'],
    queryFn: () => api.get<{ status: string; version?: string }>('/healthz').catch(() => null),
    refetchInterval: 5 * 60_000,
    staleTime: 5 * 60_000,
  }).data?.version;
}

export interface ServerUpdate {
  current: string;
  latest: string;
  /** The GitHub repository the release is in, "owner/name". */
  repo: string;
}

/**
 * A newer release than the server runs, for the people who can update it.
 * Null when there is none, on ordi cloud, and on a server with no way out to
 * GitHub or one too old to answer.
 */
export function useServerUpdate(enabled: boolean): ServerUpdate | null {
  const running = useServerVersion();
  const { data } = useQuery({
    queryKey: ['server-update'],
    queryFn: () => api.get<{ current: string; latest: string | null; releaseUrl: string | null }>('/settings/server-update').catch(() => null),
    enabled,
    staleTime: 60 * 60_000,
    refetchInterval: 60 * 60_000,
  });
  const repo = /^https:\/\/github\.com\/([^/]+\/[^/]+)\//.exec(data?.releaseUrl ?? '')?.[1];
  if (!enabled || !data || !repo || !isVersion(data.latest)) return null;
  // healthz is asked more often, so it knows first that the server was updated.
  const current = isVersion(running) ? running : data.current;
  return isVersion(current) && compareVersions(data.latest, current) > 0 ? { current, latest: data.latest, repo } : null;
}
