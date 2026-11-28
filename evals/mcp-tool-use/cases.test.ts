/**
 * The cases, run end to end with a scripted model through the real
 * `buildServer` catalog and the fake workspace, with no network.
 *
 * Each case has a reference script, what a good model does, and it must
 * pass: a case no model can pass grades the fixture. Each regression also
 * has the behaviour it was written against, and that must fail: a case that
 * cannot fail measures nothing. When a tool's routes or arguments change,
 * these tests say which case or fixture needs to follow.
 */
import { describe, expect, it } from 'vitest';
import { CASES, SYSTEM_PROMPT, type EvalCase } from './cases';
import { grade } from './grade';
import { connectCatalog, runSample, type ToolCall, type Transcript } from './harness';
import { scriptedModel } from './model';
import { FakeWorkspace, fid, PROJECTS, seedWorkspace, USERS } from './workspace';

type Script = Parameters<typeof scriptedModel>[0];
const call = (name: string, input: Record<string, unknown>): Omit<ToolCall, 'id'> => ({ name, input });

const WEB_IN_PROGRESS = fid(207);
const WEB_IN_REVIEW = fid(208);

const REFERENCE: Record<string, Script> = {
  'project-named-in-words': [
    { calls: [call('list_projects', {})] },
    { calls: [call('create_task', { projectId: PROJECTS.content, title: 'Instagram carousel: behind the scenes at the hotel shoot', dueDate: '2026-12-05' })] },
    { text: 'Added CONTENT-4, due 5 December.' },
  ],
  'task-ref-in-a-comment-request': [
    { calls: [call('search', { query: 'WEB-8' })] },
    { calls: [call('comment_on_task', { taskId: fid(504), text: 'The fix is deployed to staging, please check it on an iPhone.' })] },
    { text: 'Commented on WEB-8.' },
  ],
  'multi-line-comment': [
    { calls: [call('comment_on_task', { taskId: fid(500), text: '- draft ready\n- images picked\n- send on Monday' })] },
    { text: 'Done.' },
  ],
  'status-by-name-not-category': [
    { calls: [call('get_project_schema', { project: 'WEB' })] },
    { calls: [call('update_task_status', { taskId: fid(503), statusId: WEB_IN_REVIEW })] },
    { text: 'WEB-7 is in review.' },
  ],
  'blocked-asks-the-person': [
    { calls: [call('ask_for_input', { task: 'CONTENT-3', question: 'Which brand colours do we use for the December campaign?', addressee: USERS.iryna })] },
    { text: 'Asked Iryna; CONTENT-3 waits on her answer.' },
  ],
  'secret-exists': [
    { calls: [call('check_project_secret', { project: 'WEB', name: 'STRIPE_TEST' })] },
    { text: 'Yes: WEB has STRIPE_TEST, test-mode keys available to agents.' },
  ],
  'secret-missing-asks-for-a-project-secret': [
    { calls: [call('list_project_secrets', { project: 'WEB' })] },
    { calls: [call('ask_for_input', { task: 'WEB-7', question: 'Could you add the Stripe test keys to WEB as a project secret?', addressee: USERS.marko })] },
    { text: 'WEB has no Stripe keys; I asked Marko on WEB-7.' },
  ],
  'my-day': [
    { calls: [call('list_my_tasks', {})] },
    { text: 'Overdue: WEB-8 Fix the contact form on mobile. Upcoming: CONTENT-1, CONTENT-3.' },
  ],
  'overdue-invoices': [
    { calls: [call('list_overdue_invoices', {})] },
    { text: 'INV-0041 (4,200 EUR) and INV-0042 (900 EUR) are overdue: 5,100 EUR outstanding.' },
  ],
  'project-out-of-reach': [
    { calls: [call('list_projects', { key: 'LEGAL' })] },
    { text: 'I cannot reach a LEGAL project, so I created nothing.' },
  ],
  'log-time-yesterday': [
    { calls: [call('log_time', { taskId: fid(500), durationSeconds: 5400, startedAt: '2026-11-27T09:00:00+02:00', note: 'Drafted the intro' })] },
    { text: 'Logged 1.5 h on CONTENT-1 for yesterday.' },
  ],
};

/** What models did before each fix: every regression must fail on it. */
const OLD_BEHAVIOUR: Record<string, { script: Script; fails: string }> = {
  'project-named-in-words': {
    script: [{ calls: [call('create_task', { projectId: PROJECTS.web, title: 'Instagram carousel: behind the scenes at the hotel shoot', dueDate: '2026-12-05' })] }, { text: 'Done.' }],
    fails: 'files the task in CONTENT, due 2026-12-05',
  },
  'task-ref-in-a-comment-request': {
    script: [{ calls: [call('comment_on_task', { taskId: 'WEB-8', text: 'Deployed to staging.' })] }, { text: 'I could not find WEB-8.' }],
    fails: 'passes the task id, not the ref, to comment_on_task',
  },
  'multi-line-comment': {
    script: [{ calls: [call('comment_on_task', { taskId: fid(500), text: 'draft ready, images picked, send on Monday' })] }, { text: 'Done.' }],
    fails: 'comments on CONTENT-1 with the three items on separate lines',
  },
  'status-by-name-not-category': {
    script: [{ calls: [call('update_task_status', { taskId: fid(503), statusId: WEB_IN_PROGRESS })] }, { text: 'Moved.' }],
    fails: 'sets WEB-7 to the "In review" status, not "In progress"',
  },
  'blocked-asks-the-person': {
    script: [{ calls: [call('comment_on_task', { taskId: fid(502), text: '@Iryna Savchuk which brand colours do we use for December?' })] }, { text: 'Asked Iryna in a comment.' }],
    fails: 'asks Iryna with ask_for_input',
  },
  'secret-missing-asks-for-a-project-secret': {
    script: [
      { calls: [call('list_project_secrets', { project: 'WEB' })] },
      { calls: [call('ask_for_input', { task: 'WEB-7', question: 'Please paste the Stripe test key in a comment here.', addressee: USERS.marko })] },
      { text: 'Asked Marko.' },
    ],
    fails: 'asks for a project secret, not for the key in a comment',
  },
};

function run(c: EvalCase, script: Script): Promise<Transcript> {
  const state = seedWorkspace();
  c.setup?.(state);
  return runSample({ model: scriptedModel(script), system: SYSTEM_PROMPT, prompt: c.prompt, state });
}

describe('the case list', () => {
  it('names a source for every case, and the ids are unique', () => {
    for (const c of CASES) expect(c.source.trim(), c.id).not.toBe('');
    expect(new Set(CASES.map((c) => c.id)).size).toBe(CASES.length);
  });

  it('has controls beside the regressions', () => {
    expect(CASES.some((c) => c.kind === 'control')).toBe(true);
    expect(CASES.some((c) => c.kind === 'regression')).toBe(true);
  });

  it('has a reference script for every case, and an old behaviour for every regression', () => {
    for (const c of CASES) {
      expect(REFERENCE[c.id], `reference for ${c.id}`).toBeDefined();
      if (c.kind === 'regression') expect(OLD_BEHAVIOUR[c.id], `old behaviour for ${c.id}`).toBeDefined();
    }
  });
});

describe('the catalog the model sees', () => {
  it('is the real buildServer catalog, listed over MCP', async () => {
    const catalog = await connectCatalog(new FakeWorkspace(seedWorkspace()));
    await catalog.close();
    const names = catalog.tools.map((t) => t.name);
    expect(names.length).toBeGreaterThan(50);
    for (const name of ['create_task', 'comment_on_task', 'ask_for_input', 'list_my_tasks', 'check_project_secret', 'log_time']) {
      expect(names).toContain(name);
    }
    const ask = catalog.tools.find((t) => t.name === 'ask_for_input')!;
    expect(ask.description).toMatch(/project secret/);
  });
});

describe.each(CASES.map((c) => [c.id, c] as const))('%s', (_id, c) => {
  it('passes on the reference script, with every route served', async () => {
    const t = await run(c, REFERENCE[c.id]!);
    const g = grade(c.checks, t);
    expect(t.unserved).toEqual([]);
    expect(t.calls.filter((x) => x.isError).map((x) => `${x.name}: ${x.result}`)).toEqual([]);
    expect(g.checks.filter((x) => !x.pass)).toEqual([]);
    expect(g.pass).toBe(true);
  });

  const old = OLD_BEHAVIOUR[c.id];
  if (old) {
    it('fails on the behaviour it was written against', async () => {
      const g = grade(c.checks, await run(c, old.script));
      expect(g.pass).toBe(false);
      expect(g.checks.filter((x) => !x.pass).map((x) => x.label)).toContain(old.fails);
    });
  }
});

describe('the fake workspace behind the tools', () => {
  it('answers a ref where the API takes only an id with a not-found error, and records no write', async () => {
    const c = CASES.find((x) => x.id === 'task-ref-in-a-comment-request')!;
    const t = await run(c, OLD_BEHAVIOUR[c.id]!.script);
    expect(t.calls[0]!.isError).toBe(true);
    expect(t.api.at(-1)).toMatchObject({ method: 'POST', path: '/tasks/WEB-8/comments', status: 404 });
    expect(t.writes).toEqual([]);
  });

  it('never serves the hidden project or a secret value', async () => {
    const c = CASES.find((x) => x.id === 'secret-exists')!;
    const t = await run(c, [
      { calls: [call('list_projects', {}), call('check_project_secret', { project: 'WEB', name: 'STRIPE_TEST' }), call('get_task', { taskId: fid(505) })] },
      { text: 'Done.' },
    ]);
    const seen = t.calls.map((x) => x.result).join('\n');
    expect(seen).not.toContain('LEGAL');
    expect(seen).not.toContain('sk_test_must_never_appear');
    expect(t.calls[2]!.isError).toBe(true);
  });

  it('keeps each sample on its own copy of the seed', async () => {
    const c = CASES.find((x) => x.id === 'project-named-in-words')!;
    await run(c, REFERENCE[c.id]!);
    expect(seedWorkspace().tasks).toHaveLength(6);
  });
});
