/**
 * What a workspace of one person is shown (core/solo.ts in the API). It only
 * decides what is drawn: the API checks every request the same way either way.
 */
import { useQuery } from '@tanstack/react-query';
import { api } from './api';
import { activeUsers, useUsersLookup } from './queries';

/** Settings → Workspace → Solo mode. A team until the settings say otherwise. */
export function useSolo(): boolean {
  const q = useQuery<{ soloMode?: boolean }>({
    queryKey: ['workspace-settings'],
    queryFn: () => api.get<{ soloMode?: boolean }>('/settings/workspace').catch(() => ({})),
    staleTime: 5 * 60_000,
  });
  return q.data?.soloMode === true;
}

/**
 * Whether there is anyone to give work to: always in a team, and in a
 * workspace of one as soon as it has an agent employee. Assignees, owners and
 * members are shown only then.
 */
export function useHasTeammates(): boolean {
  const solo = useSolo();
  const users = useUsersLookup().data;
  return !solo || activeUsers(users).some((u) => u.actorType === 'agent');
}
