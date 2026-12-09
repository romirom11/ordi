/**
 * What Profile → Connections → Your agent may show for its query. "You have no agent yet –
 * create one" is a statement about the account: a first load that failed is
 * not that, and offering creation then only ends in "You already have an
 * agent" for someone who has one.
 */
import { PERMISSIONS, PERMISSION_META, type Permission, type PermissionDomain } from '@ordi/shared';
import { queryView, type QueryLike } from '../finance/queryState';

export type MyAgentView = 'loading' | 'error' | 'none' | 'ready';

export function myAgentView(q: QueryLike): MyAgentView {
  const { view } = queryView(q, (agent) => agent === null);
  return view === 'empty' ? 'none' : view;
}

/**
 * What Save (or Enter) does with the name being edited: a blank name is not
 * a name, so editing stays open; the same name has nothing to save, so it
 * just closes; anything else is saved, trimmed.
 */
export type RenameOutcome = { kind: 'save'; name: string } | { kind: 'close' } | { kind: 'invalid' };

export function renameOutcome(draft: string, current: string): RenameOutcome {
  const next = draft.trim();
  if (!next) return { kind: 'invalid' };
  return next === current ? { kind: 'close' } : { kind: 'save', name: next };
}

export interface AgentPermissionGroup {
  domain: PermissionDomain;
  perms: { key: Permission; label: string; on: boolean }[];
}

/**
 * The switches on the agent's card: every permission the owner holds, in
 * catalog order and grouped by domain, on where the agent has it. A
 * permission the owner lacks is not offered – the agent cannot outgrow them –
 * even if it was chosen before the owner lost it.
 */
export function agentPermissionGroups(ownerPermissions: readonly string[], chosen: readonly string[]): AgentPermissionGroup[] {
  const own = new Set(ownerPermissions);
  const on = new Set(chosen);
  const groups = new Map<PermissionDomain, AgentPermissionGroup>();
  for (const key of PERMISSIONS) {
    if (!own.has(key)) continue;
    const { domain, label } = PERMISSION_META[key];
    const group = groups.get(domain) ?? { domain, perms: [] };
    group.perms.push({ key, label, on: on.has(key) });
    groups.set(domain, group);
  }
  return [...groups.values()];
}

/**
 * The set to save after one switch is flipped. Only what the owner holds now
 * is sent: a permission chosen earlier and since lost is dropped rather than
 * refused by the server.
 */
export function toggledPermissions(ownerPermissions: readonly string[], chosen: readonly string[], key: Permission, on: boolean): Permission[] {
  const own = new Set(ownerPermissions);
  const next = new Set(chosen.filter((p) => own.has(p)));
  if (on) next.add(key); else next.delete(key);
  return PERMISSIONS.filter((p) => next.has(p));
}
