/** A project's change orders, as its screens read them. */
import { useQuery } from '@tanstack/react-query';
import type { ChangeOrderView, ProjectChangeOrders } from '@ordi/shared';
import { api } from '../../../lib/api';
import { useCan } from '../../../lib/auth';
import { useModules } from '../../ModuleGate';

/** The team's only, as the client's requests are. */
export function useChangeOrders(projectId: string) {
  const team = useCan()('projects.read');
  const finance = useModules().enabled('finance');
  return useQuery({
    queryKey: ['change-orders', projectId],
    queryFn: () => api.get<ProjectChangeOrders>(`/projects/${projectId}/change-orders`),
    enabled: team && finance && !!projectId,
  });
}

/** Whether this person may price an extra. */
export function useCanOffer(): boolean {
  const can = useCan();
  const finance = useModules().enabled('finance');
  return finance && can('projects.read') && can('finance.read') && can('finance.write');
}

export type ChangeState = 'draft' | 'waiting' | 'accepted' | 'invoiced' | 'declined' | 'expired';
export const changeState = (c: Pick<ChangeOrderView, 'status' | 'invoiced'>): ChangeState =>
  c.status === 'sent' || c.status === 'viewed' ? 'waiting' : c.status === 'accepted' && c.invoiced ? 'invoiced' : c.status;
