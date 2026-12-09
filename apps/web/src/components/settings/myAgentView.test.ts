import { describe, expect, it } from 'vitest';
import { agentPermissionGroups, myAgentView, renameOutcome, toggledPermissions } from './myAgentView';

describe('myAgentView', () => {
  it('reports a failed first load as an error, never as "no agent yet"', () => {
    expect(myAgentView({ isError: true, data: undefined })).toBe('error');
  });

  it('offers creation only when the answer says there is none', () => {
    expect(myAgentView({ isError: false, data: null })).toBe('none');
    expect(myAgentView({ isError: false, data: undefined })).toBe('loading');
  });

  it('keeps showing the agent after a failed refetch', () => {
    expect(myAgentView({ isError: true, data: { id: 'a' } })).toBe('ready');
  });
});

describe('renameOutcome', () => {
  it('saves a new name, trimmed', () => {
    expect(renameOutcome('  Friday ', 'Jarvis')).toEqual({ kind: 'save', name: 'Friday' });
  });

  it('just closes when the name did not change', () => {
    expect(renameOutcome('Jarvis ', 'Jarvis')).toEqual({ kind: 'close' });
  });

  it('keeps editing open for a blank name instead of saving or dropping it', () => {
    expect(renameOutcome('   ', 'Jarvis')).toEqual({ kind: 'invalid' });
  });
});

describe('agentPermissionGroups', () => {
  it('offers only what the owner holds, grouped by domain in catalog order', () => {
    const groups = agentPermissionGroups(['finance.write', 'crm.read', 'finance.read'], ['crm.read']);
    expect(groups.map((g) => g.domain)).toEqual(['crm', 'finance']);
    expect(groups[1]!.perms.map((p) => [p.key, p.on])).toEqual([['finance.read', false], ['finance.write', false]]);
    expect(groups[0]!.perms[0]).toMatchObject({ key: 'crm.read', on: true });
  });

  it('does not offer a permission the owner has since lost', () => {
    expect(agentPermissionGroups(['crm.read'], ['crm.read', 'finance.read']).flatMap((g) => g.perms.map((p) => p.key))).toEqual(['crm.read']);
  });
});

describe('toggledPermissions', () => {
  it('adds and removes one permission, in catalog order', () => {
    const own = ['crm.read', 'finance.read', 'finance.write'];
    expect(toggledPermissions(own, ['finance.read'], 'crm.read', true)).toEqual(['crm.read', 'finance.read']);
    expect(toggledPermissions(own, ['crm.read', 'finance.read'], 'finance.read', false)).toEqual(['crm.read']);
  });

  it('drops what the owner no longer holds instead of sending it', () => {
    expect(toggledPermissions(['crm.read'], ['crm.read', 'finance.read'], 'crm.read', true)).toEqual(['crm.read']);
  });
});
