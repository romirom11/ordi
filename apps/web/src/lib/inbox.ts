/**
 * The Inbox's data (GET /inbox, GET /inbox/count) and where each row leads.
 * Kept apart from the page so the links – the part that must not drift from
 * the bell's – are tested on their own.
 */
import { useQuery } from '@tanstack/react-query';
import type { AutomationProposalView, MessengerProvider } from '@ordi/shared';
import { api } from './api';
import { notifLink } from './notifications';

export interface InboxTaskRef { id: string; projectId: string; ref: string; title: string }

export interface InboxQuestion {
  id: string;
  question: string;
  askedAt: string;
  askedBy: { id: string; name: string; actorType: string };
  task: InboxTaskRef;
}

export interface InboxStoppedRun {
  id: string;
  status: 'failed' | 'waiting_quota';
  error: string | null;
  at: string;
  retryAt: string | null;
  agent: { id: string; name: string };
  task: InboxTaskRef;
}

export interface InboxMention {
  id: string;
  type: string;
  at: string;
  readAt: string | null;
  ref: string | null;
  title: string | null;
  actorName: string | null;
  payload: { taskId: string | null; projectId: string | null; pageId: string | null; spaceId: string | null };
}

export interface InboxApproval {
  kind: 'leave';
  id: string;
  at: string;
  employeeName: string;
  leaveTypeName: string | null;
  fromDate: string;
  toDate: string;
  halfDay: boolean;
}

export type ProposalStatus = 'pending' | 'approved' | 'declined' | 'expired' | 'failed';

/** An agent's irreversible action waiting for a person, as GET /inbox and /agent-proposals describe it for the reader. */
export interface AgentProposal {
  id: string;
  status: ProposalStatus;
  tool: string;
  title: string;
  summary: string;
  target: { label: string | null; context: string | null; link: string | null };
  arguments: Record<string, unknown> | null;
  /** An automation as it would be left: read whole by whoever decides. */
  automation: AutomationProposalView | null;
  agent: { id: string; name: string };
  runId: string | null;
  subject: string | null;
  taskId: string | null;
  task: { id: string; projectId: string; ref: string; title: string } | null;
  waitingOn: { id: string; name: string } | null;
  decidedBy: { id: string; name: string } | null;
  decidedAt: string | null;
  declineReason: string | null;
  result: string | null;
  error: string | null;
  expiresAt: string;
  createdAt: string;
  canDecide: boolean;
}

/** What a run of one of my automations reported (plan 2026-11-28-001, R37). */
export interface InboxAutomationReport {
  id: string;
  status: 'succeeded' | 'failed' | 'needs_input';
  summary: string | null;
  error: string | null;
  at: string;
  trigger: string;
  automation: { id: string; name: string };
}

/** An account of a messenger was linked to me: read once, it is gone. */
export interface InboxAccountNote { id: string; type: 'messenger.linked'; at: string; provider: MessengerProvider; account: string }

export interface InboxData {
  waitingOnYou: InboxQuestion[];
  agentStopped: InboxStoppedRun[];
  mentions: InboxMention[];
  approvals: InboxApproval[];
  /** Agents' irreversible actions waiting for this person's approval. */
  proposals: AgentProposal[];
  /** My automations' reports, newest first; absent from an API before ORD-48. */
  automationReports?: InboxAutomationReport[];
  /** News about my own account; absent from an older API. */
  accountNotes?: InboxAccountNote[];
  /** The approver's own employee card, where leave is decided; null without one. */
  approverEmployeeId: string | null;
  /** Full counts where a section shows only the newest rows. */
  totals: { waitingOnYou: number; proposals: number };
}

/**
 * `suggestions`: today's that have not been seen. `review` and `toPublish`:
 * the publications the page lists under "In review" and "To publish"; absent
 * from an older API, whose `total` leaves them out.
 */
export interface InboxCount { waitingOnYou: number; approvals: number; proposals: number; suggestions: number; review?: number; toPublish?: number; total: number }

export const taskLink = (task: InboxTaskRef): string => `/projects/${task.projectId}/tasks/${task.id}`;

/** A mention opens where its bell row does: the task, or the KB page. */
export function mentionLink(m: InboxMention): string {
  const payload = Object.fromEntries(Object.entries(m.payload).filter(([, v]) => v != null));
  return notifLink({ type: m.type, entityRef: m.ref, payload }) ?? '/';
}

/**
 * Where leave is decided: the approver's own employee card, whose leave card
 * lists the requests waiting on them with Approve / Reject. Someone with no
 * employee card decides on People → Leave (people.approve_leave holders).
 */
export const approvalLink = (approverEmployeeId: string | null): string =>
  (approverEmployeeId ? `/people/${approverEmployeeId}` : '/people?tab=leave');

/** A report opens its run's log on the Automations page. */
export const automationRunLink = (r: Pick<InboxAutomationReport, 'id' | 'automation'>): string =>
  `/automations?automation=${encodeURIComponent(r.automation.id)}&run=${encodeURIComponent(r.id)}`;

/** The page's sections, by the key their folded state is remembered under. */
export type InboxSectionKey =
  | 'waiting' | 'proposals' | 'review' | 'publish' | 'approvals' | 'noticed' | 'stopped' | 'mentions' | 'account' | 'reports';

const SECTION_ORDER: readonly InboxSectionKey[] = ['waiting', 'proposals', 'review', 'publish', 'approvals', 'noticed', 'stopped', 'mentions', 'account', 'reports'];

/**
 * The sections drawn, in the order of the page and of the strip above it.
 * People and agents who wait come first; with nobody waiting, what ordi
 * noticed does.
 */
export function inboxSectionOrder(drawn: ReadonlySet<InboxSectionKey>, someoneWaits: boolean): InboxSectionKey[] {
  const order = someoneWaits ? SECTION_ORDER : ['noticed' as const, ...SECTION_ORDER.filter((k) => k !== 'noticed')];
  return order.filter((k) => drawn.has(k));
}

/** The rows a section keeps in sight once the rest go behind "Show N more", which they do from two rows over this. */
export const SECTION_ROWS = 5;

/**
 * How many of a section's loaded rows are shown, and how many wait behind
 * "Show N more": up to six are shown whole; from seven, five and the rest
 * behind the button. A single row is never hidden: the button would take the
 * room of the row it hides.
 */
export function foldRows(loaded: number, open: boolean, limit = SECTION_ROWS): { shown: number; more: number } {
  if (loaded <= limit + 1) return { shown: loaded, more: 0 };
  return { shown: open ? loaded : limit, more: loaded - limit };
}

/**
 * What stands beside "ordi noticed", in its heading and on the page's strip:
 * today's suggestions while there are any, else the older ones that wait
 * behind "N more". Null when neither waits and the section only shows what
 * was just decided: a zero there would say that nothing is in it.
 */
export const noticedCount = (data: { today: readonly unknown[]; moreTotal: number } | undefined): number | null =>
  (data?.today.length || data?.moreTotal) || null;

const FOLDED_KEY = 'ordi:inbox:folded';

/** The sections this person folded on this device. */
export function loadFoldedSections(): Partial<Record<InboxSectionKey, boolean>> {
  try {
    const raw = localStorage.getItem(FOLDED_KEY);
    if (raw) {
      const obj = JSON.parse(raw) as unknown;
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj as Partial<Record<InboxSectionKey, boolean>>;
    }
  } catch { /* private mode */ }
  return {};
}

export function saveFoldedSections(folded: Partial<Record<InboxSectionKey, boolean>>): void {
  try { localStorage.setItem(FOLDED_KEY, JSON.stringify(folded)); } catch { /* private mode */ }
}

export function useInbox() {
  return useQuery({
    queryKey: ['inbox', 'items'],
    queryFn: () => api.get<InboxData>('/inbox'),
    // The stream does not carry everything that changes the page – losing a
    // project, a manager change – so it also refreshes on its own.
    refetchInterval: 60_000,
  });
}

/** The nav badge. Refreshed by the live stream (lib/sse.ts), with the content lists (lib/inboxContent.ts) and once a minute. */
export function useInboxCount(enabled = true, inBackground = false) {
  return useQuery({
    queryKey: ['inbox', 'count'],
    queryFn: () => api.get<InboxCount>('/inbox/count'),
    enabled,
    refetchInterval: 60_000,
    refetchIntervalInBackground: inBackground,
    staleTime: 15_000,
  });
}
