/** On a task: the mark that it is the client's request, and once it is, what that request is against the scope. */
import type { ComponentType, ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { MessageSquareQuote } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import { useCan, useProjectRole } from '../../lib/auth';
import { useT } from '../../lib/i18n';
import { toast } from '../overlays';
import { RequestChip } from './RequestChip';
import { refreshRequests, useClientRequests } from './data';
import './i18n';

export function TaskRequestRow({ taskId, projectId, project, Row }: {
  taskId: string; projectId: string; project?: { visibility?: string; companyId?: string | null };
  Row: ComponentType<{ label: string; children: ReactNode }>;
}) {
  const t = useT();
  const qc = useQueryClient();
  const team = useCan()('projects.read');
  const role = useProjectRole(projectId, project?.visibility as 'workspace' | 'private' | undefined);
  const canWrite = role === 'admin' || role === 'member';
  const request = (useClientRequests(projectId, { taskId }).data ?? []).find((r) => r.source !== 'comment');
  const mark = useMutation({
    mutationFn: () => api.post(`/tasks/${taskId}/client-request`, { marked: true }),
    onError: (e) => toast.error(e instanceof ApiError ? e.message : t('common.saveFailed')),
    onSettled: () => refreshRequests(qc, projectId),
  });
  // Work for no client has nobody to ask for it.
  if (!team || (!request && (!canWrite || !project?.companyId))) return null;
  return (
    <Row label={t('request.row')}>
      {request ? <div className="flex min-h-7 items-center px-1"><RequestChip request={request} canAnswer={canWrite} align="end" /></div> : (
        <button
          type="button" onClick={() => mark.mutate()} disabled={mark.isPending}
          className="flex min-h-7 w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-[13px] text-faint transition-colors duration-150 hover:bg-muted"
        >
          <MessageSquareQuote size={14} className="shrink-0" /> <span className="truncate">{t('request.mark')}</span>
        </button>
      )}
    </Row>
  );
}
