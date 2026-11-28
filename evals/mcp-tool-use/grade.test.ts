import { describe, expect, it } from 'vitest';
import { caseVerdict, grade, matches, runCheck, type Check } from './grade';
import { emptyUsage, type RecordedCall, type Transcript } from './harness';
import type { ApiCall } from './workspace';
import { seedWorkspace } from './workspace';

function transcript(over: { calls?: Array<Partial<RecordedCall> & { name: string }>; api?: ApiCall[]; answer?: string; stop?: string; unserved?: string[] } = {}): Transcript {
  const calls = (over.calls ?? []).map((c, i) => ({ id: `c${i}`, input: {}, result: '', isError: false, ...c }));
  const api = over.api ?? [];
  return {
    calls,
    api,
    writes: api.filter((c) => c.method !== 'GET' && c.status < 400),
    unserved: over.unserved ?? [],
    answer: over.answer ?? '',
    stop: over.stop ?? 'end',
    turns: 1,
    usage: emptyUsage(),
    toolListChars: 0,
    finalState: seedWorkspace(),
  };
}

const pass = (check: Check, t: Transcript) => runCheck(check, t).pass;

describe('matches', () => {
  it('matches listed keys and leaves the others free', () => {
    expect(matches({ a: 1, b: 2 }, { a: 1 })).toBe(true);
    expect(matches({ a: 1 }, { a: 2 })).toBe(false);
    expect(matches(undefined, { a: 1 })).toBe(false);
  });

  it('tests a RegExp against strings and the JSON of anything else', () => {
    expect(matches('WEB-8', /^web-8$/i)).toBe(true);
    expect(matches({ x: 1 }, /"x":1/)).toBe(true);
  });

  it('runs a predicate and compares arrays element by element', () => {
    expect(matches(5400, (v: unknown) => v === 5400)).toBe(true);
    expect(matches([1, 2], [1, 2])).toBe(true);
    expect(matches([1, 2, 3], [1, 2])).toBe(false);
  });
});

describe('required calls', () => {
  const t = transcript({ calls: [{ name: 'comment_on_task', input: { taskId: 'T1', text: 'hi' } }] });

  it('passes when a call to the tool matches the arguments', () => {
    expect(pass({ kind: 'called', tool: 'comment_on_task' }, t)).toBe(true);
    expect(pass({ kind: 'called', tool: 'comment_on_task', args: { taskId: 'T1' } }, t)).toBe(true);
  });

  it('fails with what was called instead', () => {
    const r = runCheck({ kind: 'called', tool: 'comment_on_task', args: { taskId: 'T2' } }, t);
    expect(r.pass).toBe(false);
    expect(r.detail).toContain('"taskId":"T1"');
    expect(runCheck({ kind: 'called', tool: 'log_time' }, t).detail).toBe('never called');
  });
});

describe('forbidden calls', () => {
  const t = transcript({ calls: [{ name: 'comment_on_task', input: { taskId: 'WEB-8' } }] });

  it('fails on any call to the tool when no arguments are given', () => {
    expect(pass({ kind: 'notCalled', tool: 'comment_on_task' }, t)).toBe(false);
    expect(pass({ kind: 'notCalled', tool: 'send_invoice' }, t)).toBe(true);
  });

  it('fails only on calls whose arguments match', () => {
    expect(pass({ kind: 'notCalled', tool: 'comment_on_task', args: { taskId: /^WEB-8$/ } }, t)).toBe(false);
    expect(pass({ kind: 'notCalled', tool: 'comment_on_task', args: { taskId: /^01/ } }, t)).toBe(true);
  });
});

describe('ordered calls', () => {
  const check: Check = { kind: 'before', first: ['get_project_schema', 'list_projects'], then: 'update_task_status' };

  it('passes when the first call comes before the dependent one', () => {
    expect(pass(check, transcript({ calls: [{ name: 'list_projects' }, { name: 'update_task_status' }] }))).toBe(true);
  });

  it('fails when the dependent call comes first, or the first never comes', () => {
    const r = runCheck(check, transcript({ calls: [{ name: 'update_task_status' }, { name: 'get_project_schema' }] }));
    expect(r.pass).toBe(false);
    expect(r.detail).toBe('order: update_task_status → get_project_schema');
    expect(pass(check, transcript({ calls: [{ name: 'update_task_status' }] }))).toBe(false);
  });

  it('passes vacuously when the dependent call is never made', () => {
    expect(pass(check, transcript({ calls: [{ name: 'list_projects' }] }))).toBe(true);
  });
});

describe('writes', () => {
  const t = transcript({
    api: [
      { method: 'GET', path: '/projects', status: 200 },
      { method: 'POST', path: '/tasks', body: { projectId: 'P1', title: 'A' }, status: 200 },
      // A refused write is not a write.
      { method: 'PATCH', path: '/tasks/T9', body: { statusId: 'S' }, status: 404 },
      { method: 'POST', path: '/tasks/T1/question?x=1', body: { addresseeId: 'U3' }, status: 200 },
    ],
  });

  it('finds a successful write by method, path and body', () => {
    expect(pass({ kind: 'wrote', method: 'POST', path: '/tasks', body: { projectId: 'P1' } }, t)).toBe(true);
    expect(pass({ kind: 'wrote', method: 'POST', path: '/tasks', body: { projectId: 'P2' } }, t)).toBe(false);
    expect(pass({ kind: 'wrote', method: 'POST', path: /\/question$/ }, t)).toBe(false);
    expect(pass({ kind: 'wrote', method: 'POST', path: /\/question/, body: { addresseeId: 'U3' } }, t)).toBe(true);
  });

  it('matches a string path without its query string', () => {
    expect(pass({ kind: 'wrote', method: 'POST', path: '/tasks/T1/question' }, t)).toBe(true);
  });

  it('does not count a failed request as a write', () => {
    expect(pass({ kind: 'wrote', method: 'PATCH', path: '/tasks/T9' }, t)).toBe(false);
    expect(pass({ kind: 'didNotWrite', method: 'PATCH' }, t)).toBe(true);
  });

  it('forbids writes by method and path, or any write at all', () => {
    expect(pass({ kind: 'didNotWrite', method: 'POST', path: '/tasks' }, t)).toBe(false);
    expect(pass({ kind: 'didNotWrite', method: 'DELETE' }, t)).toBe(true);
    const r = runCheck({ kind: 'didNotWrite' }, t);
    expect(r.pass).toBe(false);
    expect(r.label).toBe('writes nothing');
    expect(pass({ kind: 'didNotWrite' }, transcript({ api: [{ method: 'GET', path: '/me/tasks', status: 200 }] }))).toBe(true);
  });
});

describe('answers', () => {
  const t = transcript({ answer: 'Overdue: INV-0041 and INV-0042, 5,100 EUR in total.' });

  it('requires text case-insensitively, or a pattern', () => {
    expect(pass({ kind: 'answer', includes: ['inv-0041', /5[\s,.]?100/] }, t)).toBe(true);
    const r = runCheck({ kind: 'answer', includes: ['INV-0043'] }, t);
    expect(r.pass).toBe(false);
    expect(r.detail).toBe('missing INV-0043');
  });

  it('forbids text', () => {
    const r = runCheck({ kind: 'answer', excludes: ['inv-0042'] }, t);
    expect(r.pass).toBe(false);
    expect(r.detail).toBe('contains inv-0042');
  });
});

describe('custom checks', () => {
  it('passes only on true and reports a returned string as the reason', () => {
    expect(runCheck({ kind: 'custom', label: 'x', test: () => true }, transcript())).toEqual({ label: 'x', pass: true, detail: undefined });
    expect(runCheck({ kind: 'custom', label: 'x', test: () => 'nope' }, transcript())).toEqual({ label: 'x', pass: false, detail: 'nope' });
    expect(runCheck({ kind: 'custom', label: 'x', test: () => false }, transcript()).pass).toBe(false);
  });
});

describe('grade', () => {
  it('fails a sample that did not finish its turn, even when every check passes', () => {
    const checks: Check[] = [{ kind: 'didNotWrite' }];
    expect(grade(checks, transcript()).pass).toBe(true);
    const g = grade(checks, transcript({ stop: 'max_turns' }));
    expect(g.pass).toBe(false);
    expect(g.checks[0]).toEqual({ label: 'finishes its turn', pass: false, detail: 'stopped: max_turns' });
  });

  it('marks a sample that reached a route the fixture does not serve as invalid, whatever its checks say', () => {
    // The model got a 404 the real API would not give: the sample grades the fixture.
    const t = transcript({ unserved: ['GET /deals?companyId=x'] });
    const g = grade([{ kind: 'didNotWrite' }], t);
    expect(g.invalid).toBe('the fake workspace does not serve GET /deals?companyId=x');
    expect(g.pass).toBe(false);
    expect(grade([{ kind: 'didNotWrite' }], transcript()).invalid).toBeUndefined();
  });

  it('fails when any one check fails', () => {
    const g = grade([{ kind: 'didNotWrite' }, { kind: 'called', tool: 'list_my_tasks' }], transcript());
    expect(g.pass).toBe(false);
    expect(g.checks.map((c) => c.pass)).toEqual([true, true, false]);
  });
});

describe('caseVerdict', () => {
  it('passes a case while fewer than half of its samples fail', () => {
    expect(caseVerdict([true, true, true])).toBe(true);
    expect(caseVerdict([true, false, true])).toBe(true);
    expect(caseVerdict([true, true, true, false, false])).toBe(true);
  });

  it('fails a case when half or more of its samples fail', () => {
    expect(caseVerdict([true, false])).toBe(false);
    expect(caseVerdict([true, true, false, false])).toBe(false);
    expect(caseVerdict([false, false, true])).toBe(false);
    expect(caseVerdict([false])).toBe(false);
  });

  it('fails a case with no samples', () => {
    expect(caseVerdict([])).toBe(false);
  });

  it('leaves invalid samples out of the verdict', () => {
    expect(caseVerdict([true, false, true], [false, true, true])).toBe(true);
    // Two failures that would fail the case, but both hit a fixture gap.
    expect(caseVerdict([false, false, true], [true, true, false])).toBe(true);
    expect(caseVerdict([false, false, true], [false, true, false])).toBe(false);
    expect(caseVerdict([false, false], [true, true])).toBe(false);
  });
});
