/** What was agreed in a project and what its client asked for, as the screens read and change them. */
import { keepPreviousData, useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { ClientRequestStatus, QuoteStatus, RequestAnswer, ScopeInput, ScopeRequestSource, ScopeVerdictKind } from '@ordi/shared';
import { api, ApiError, qs } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { useT } from '../../lib/i18n';
import { toast } from '../overlays';
import './i18n';

export interface ScopeLine { id: string; kind: 'included' | 'excluded'; text: string }
export interface ProjectScope {
  scope: { lines: ScopeLine[]; revisions: number | null; autoCheck?: boolean; version?: number; revisionsUsed?: number } | null;
  canEdit: boolean;
  lead?: { id: string; name: string } | null;
  canCompare?: boolean;
  /** Requests that wait for a person. */
  toDecide?: number;
  autoWaits?: 'assistant_off' | 'no_lead' | 'lead_cannot' | null;
  fromQuote?: { number: string; scope: ScopeInput } | null;
}

/** As the API answers it (domains/scope/requests.ts, RequestView). */
export interface ClientRequest {
  id: string;
  projectId: string;
  source: ScopeRequestSource;
  sourceId: string | null;
  task: { id: string; ref: string; title: string } | null;
  title: string;
  text: string;
  requester: string | null;
  verdict: ScopeVerdictKind | null;
  verdictBy: 'ai' | 'person' | null;
  decidedBy: string | null;
  line: { id: string | null; kind: 'included' | 'excluded'; text: string } | null;
  reason: string | null;
  problem: string | null;
  isRevision: boolean;
  round: number | null;
  status: ClientRequestStatus;
  /** The last change order made for it, declined and expired ones too. */
  changeOrder: { id: string; number: string; status: QuoteStatus; title: string } | null;
  comparing: boolean;
  createdAt: string;
  version: number;
}

export function useProjectScope(projectId: string, enabled = true) {
  return useQuery({ queryKey: ['project-scope', projectId], queryFn: () => api.get<ProjectScope>(`/projects/${projectId}/scope`), enabled: enabled && !!projectId });
}

/**
 * Every request about one task, or with `inQueue` every one the triage queue
 * holds. The team's only, as all of them: a guest is never told there are any.
 */
export function useClientRequests(projectId: string, of: { taskId: string } | { inQueue: true }) {
  const team = useCan()('projects.read');
  return useQuery({
    queryKey: ['client-requests', projectId, of],
    queryFn: () => api.get<{ data: ClientRequest[] }>(`/projects/${projectId}/client-requests${qs(of)}`).then((r) => r.data),
    enabled: team && !!projectId,
  });
}

export type RequestFilter = 'all' | 'decide' | 'outside';
const PER_PAGE = 50;

/**
 * The project's requests, newest first, as many pages as were asked for. The
 * number is part of the key: a request coming in fetches the list again, which
 * would throw away a next page still on its way.
 */
export function useRequestPages(projectId: string, filter: RequestFilter, pages: number) {
  return useQuery({
    queryKey: ['client-requests', projectId, 'pages', filter, pages],
    queryFn: async () => {
      const rows: ClientRequest[] = [];
      let cursor: string | null = null;
      for (let i = 0; i < pages && (i === 0 || cursor); i++) {
        const page: { data: ClientRequest[]; nextCursor: string | null } = await api.get(`/projects/${projectId}/client-requests${qs({
          limit: PER_PAGE, cursor, toDecide: filter === 'decide' || undefined, verdict: filter === 'outside' ? 'outside' : undefined,
        })}`);
        rows.push(...page.data);
        cursor = page.nextCursor;
      }
      return { rows, more: !!cursor };
    },
    placeholderData: keepPreviousData,
  });
}

/** One by its address, however far down the list it is. */
export function useClientRequest(projectId: string, id: string | null) {
  return useQuery({
    queryKey: ['client-requests', projectId, 'one', id],
    queryFn: () => api.get<ClientRequest>(`/client-requests/${id}`),
    enabled: !!id,
  });
}

/** Resolves once the screens show the new state. */
export function refreshRequests(qc: QueryClient, projectId: string): Promise<unknown> {
  return Promise.all([
    qc.invalidateQueries({ queryKey: ['client-requests', projectId] }),
    // The rounds used and the requests that wait are counted there.
    qc.invalidateQueries({ queryKey: ['project-scope', projectId] }),
  ]);
}

export interface Decision { answer?: Exclude<RequestAnswer, 'unclear'>; lineId?: string | null; status?: 'open' | 'accepted' | 'declined' }

export function useRequestActions(request: Pick<ClientRequest, 'id' | 'projectId' | 'version'>) {
  const t = useT();
  const qc = useQueryClient();
  // Busy until the new version is here: an answer goes with the one that was seen.
  const settled = () => refreshRequests(qc, request.projectId);
  const failed = (key: string) => (e: unknown) => { toast.error(e instanceof ApiError ? (e.status === 409 ? t('request.changed') : e.message) : t(key)); };
  const decide = useMutation({
    mutationFn: (body: Decision) => api.patch<ClientRequest>(`/client-requests/${request.id}`, { ...body, version: request.version }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['suggestions'] }); },
    onError: failed('request.answerFailed'),
    onSettled: settled,
  });
  const compare = useMutation({
    mutationFn: () => api.post<ClientRequest>(`/client-requests/${request.id}/compare`),
    onError: failed('request.compareFailed'),
    onSettled: settled,
  });
  return { decide, compare };
}

/** Still being compared, a comment may turn out to ask for nothing. */
export const listed = (r: ClientRequest): boolean => !(r.source === 'comment' && r.comparing && r.verdict === null);
