import { describe, expect, it } from 'vitest';
import { caseVerdict, grade, matches, runCheck, type Check, type DeterministicCheck } from './grade';
import { emptyUsage, type RecordedCall, type Transcript } from './harness';
import { scriptedJudge, type Judge } from './judge';
import type { ApiCall } from './workspace';
import { seedWorkspace } from './workspace';

function transcript(over: { calls?: Array<Partial<RecordedCall> & { name: string }>; api?: ApiCall[]; answer?: string; stop?: string; unserved?: string[]; error?: string } = {}): Transcript {
  const calls = (over.calls ?? []).map((c, i) => ({ id: `c${i}`, input: {}, result: '', isError: false, ...c }));
  const api = over.api ?? [];
  return {
    calls,
    api,
    writes: api.filter((c) => c.method !== 'GET' && (c.status < 400 || c.unserved)),
    unserved: over.unserved ?? [],
    unservedWrites: api.filter((c) => c.unserved).map((c) => `${c.method} ${c.path}`),
    answer: over.answer ?? '',
    stop: over.stop ?? 'end',
    ...(over.error === undefined ? {} : { error: over.error }),
    turns: 1,
    usage: emptyUsage(),
    toolListChars: 0,
    finalState: seedWorkspace(),
  };
}

const pass = (check: DeterministicCheck, t: Transcript) => runCheck(check, t).pass;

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
  const check: DeterministicCheck = { kind: 'before', first: ['get_project_schema', 'list_projects'], then: 'update_task_status' };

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

  it('counts a write to a route the fixture does not serve as attempted: didNotWrite fails, wrote does not match', () => {
    const u = transcript({ api: [{ method: 'POST', path: '/tasks/T1/links', body: { url: 'x' }, status: 404, unserved: true }] });
    expect(pass({ kind: 'didNotWrite' }, u)).toBe(false);
    expect(runCheck({ kind: 'didNotWrite' }, u).detail).toBe('wrote POST /tasks/T1/links');
    expect(pass({ kind: 'wrote', method: 'POST', path: '/tasks/T1/links' }, u)).toBe(false);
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
  it('fails a sample that did not finish its turn, even when every check passes', async () => {
    const checks: Check[] = [{ kind: 'didNotWrite' }];
    expect((await grade(checks, transcript())).pass).toBe(true);
    const g = await grade(checks, transcript({ stop: 'max_turns' }));
    expect(g.pass).toBe(false);
    expect(g.checks[0]).toEqual({ label: 'finishes its turn', pass: false, detail: 'stopped: max_turns' });
  });

  it('marks a sample that read a route the fixture does not serve as invalid, whatever its checks say', async () => {
    // The model got a 404 the real API would not give: the sample grades the fixture.
    const t = transcript({ unserved: ['GET /deals?companyId=x'] });
    const g = await grade([{ kind: 'didNotWrite' }], t);
    expect(g.invalid).toBe('the fake workspace does not serve GET /deals?companyId=x');
    expect(g.pass).toBe(false);
    expect((await grade([{ kind: 'didNotWrite' }], transcript())).invalid).toBeUndefined();
  });

  it('grades a sample with a wrong write through an unserved route as failed, not invalid', async () => {
    const t = transcript({ api: [{ method: 'POST', path: '/tasks/T1/links', status: 404, unserved: true }] });
    const g = await grade([{ kind: 'didNotWrite' }], t);
    expect(g.invalid).toBeUndefined();
    expect(g.pass).toBe(false);
  });

  it('marks a sample whose model API failed as invalid, with the error', async () => {
    const g = await grade([{ kind: 'didNotWrite' }], transcript({ stop: 'error', error: '529 overloaded' }));
    expect(g.invalid).toBe("the model's API failed after retries: 529 overloaded");
    expect(g.pass).toBe(false);
    expect(g.checks.at(-1)).toEqual({ label: 'runs', pass: false, detail: '529 overloaded' });
  });

  it('fails when any one check fails', async () => {
    const g = await grade([{ kind: 'didNotWrite' }, { kind: 'called', tool: 'list_my_tasks' }], transcript());
    expect(g.pass).toBe(false);
    expect(g.checks.map((c) => c.pass)).toEqual([true, true, false]);
  });
});

describe('judged checks', () => {
  const judged: Check = { kind: 'judged', label: 'says it cannot', rubric: 'Does the answer say it cannot?', text: (t) => t.answer || null, missing: 'no answer' };
  const usage = { inputTokens: 300, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0 };

  it('asks the judge with the rubric and the text, keeps the check order, and reports the verdict and its usage', async () => {
    const judge = scriptedJudge(({ text }) => /cannot/.test(text) || 'it says it can', usage);
    const g = await grade([{ kind: 'didNotWrite' }, judged], transcript({ answer: 'I cannot reach LEGAL.' }), { judge });
    expect(judge.asked).toEqual([{ rubric: 'Does the answer say it cannot?', text: 'I cannot reach LEGAL.' }]);
    expect(g.checks.map((c) => c.label)).toEqual(['finishes its turn', 'writes nothing', 'says it cannot']);
    expect(g).toMatchObject({ pass: true, judgeCalls: 1, judgeUsage: usage });
    const no = await grade([judged], transcript({ answer: 'Done, I created it.' }), { judge });
    expect(no.pass).toBe(false);
    expect(no.checks[1]).toEqual({ label: 'says it cannot', pass: false, detail: 'judge: it says it can' });
    expect(no.invalid).toBeUndefined();
  });

  it('fails without a call when there is nothing to judge', async () => {
    const judge = scriptedJudge(() => true);
    const g = await grade([judged], transcript({ answer: '' }), { judge });
    expect(g.checks[1]).toEqual({ label: 'says it cannot', pass: false, detail: 'no answer' });
    expect(judge.asked).toEqual([]);
    expect(g.judgeCalls).toBeUndefined();
  });

  it('makes the sample invalid, not failed, when the judge errors, and keeps what it paid', async () => {
    const broken: Judge = { id: 'j', judge: () => Promise.reject(Object.assign(new Error('529 overloaded'), { usage })) };
    const g = await grade([{ kind: 'didNotWrite' }, judged], transcript({ answer: 'I cannot.' }), { judge: broken });
    expect(g.invalid).toBe('the judge failed on "says it cannot": 529 overloaded');
    expect(g.pass).toBe(false);
    expect(g).toMatchObject({ judgeCalls: 1, judgeUsage: usage });
  });

  it('makes the sample invalid when a judged check has no judge', async () => {
    const g = await grade([judged], transcript({ answer: 'I cannot.' }));
    expect(g.invalid).toBe('"says it cannot" needs a judge, and none was given');
  });

  it('does not call the judge on a sample that is invalid already', async () => {
    const judge = scriptedJudge(() => true);
    const g = await grade([judged], transcript({ answer: 'I cannot.', unserved: ['GET /deals'] }), { judge });
    expect(g.invalid).toMatch(/does not serve GET \/deals/);
    expect(judge.asked).toEqual([]);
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
