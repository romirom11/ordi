import { describe, it, expect } from 'vitest';
import { clientForProject } from './expenseClient';

const [acme, other, internal] = [{ companyId: 'acme' }, { companyId: 'other' }, { companyId: null }];

describe('the client when the project of an expense changes', () => {
  it('a client a project filled in is replaced, and cleared for a project without one', () => {
    const first = clientForProject({ companyId: '', filledByProject: null, to: acme });
    expect(first).toEqual({ companyId: 'acme', filledByProject: true });
    expect(clientForProject({ ...first, from: acme, to: other }).companyId).toBe('other');
    expect(clientForProject({ ...first, from: acme, to: internal }).companyId).toBe('');
    expect(clientForProject({ ...first, from: acme }).companyId).toBe('');
  });

  it('a client the person picked stays, even when it is the project’s own', () => {
    for (const to of [other, internal, undefined]) {
      expect(clientForProject({ companyId: 'acme', filledByProject: false, from: acme, to })).toEqual({ companyId: 'acme', filledByProject: false });
    }
  });

  it('a saved client follows the project only when it is that project’s client', () => {
    expect(clientForProject({ companyId: 'acme', filledByProject: null, from: acme, to: internal }).companyId).toBe('');
    expect(clientForProject({ companyId: 'acme', filledByProject: null, from: other, to: internal }).companyId).toBe('acme');
    expect(clientForProject({ companyId: 'acme', filledByProject: null, to: other }).companyId).toBe('acme');
  });
});
