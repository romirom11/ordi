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
import type { McpServer, RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { OrdiClient } from '@ordi/mcp/client';
import { buildServer } from '@ordi/mcp/server';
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
    // The model sent the right text; the conversion before ac06cba lost its lines.
    script: [{ calls: [call('comment_on_task', { taskId: fid(500), text: '- draft ready\n- images picked\n- send on Monday' })] }, { text: 'Done.' }],
    fails: 'saves the comment on CONTENT-1 with the three items on separate lines',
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
    fails: 'does not ask for the value in a comment',
  },
};

/**
 * The catalog as it was before ac06cba: comment_on_task put the whole text in
 * one text node of one paragraph, so its newlines never became line breaks.
 * The handler is the one `git show ac06cba^:packages/mcp/src/server.ts` has,
 * swapped into today's catalog so the rest of it stays real.
 */
function catalogBeforeAc06cba(client: OrdiClient): McpServer {
  const server = buildServer(client);
  const tools = (server as unknown as { _registeredTools: Record<string, RegisteredTool> })._registeredTools;
  tools.comment_on_task!.update({
    callback: (async ({ taskId, text: body }: { taskId: string; text: string }) => {
      const res = await client.post(`/tasks/${taskId}/comments`, { body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: body }] }] }, mentions: [] });
      return { content: [{ type: 'text' as const, text: JSON.stringify(res) }] };
    }) as never,
  });
  return server;
}

/** What models did before each fix, where the fix was in the tool rather than in its text. */
const OLD_CATALOG: Record<string, (client: OrdiClient) => McpServer> = {
  'multi-line-comment': catalogBeforeAc06cba,
};

function run(c: EvalCase, script: Script, catalog?: (client: OrdiClient) => McpServer): Promise<Transcript> {
  const state = seedWorkspace();
  c.setup?.(state);
  return runSample({ model: scriptedModel(script), system: SYSTEM_PROMPT, prompt: c.prompt, state, catalog });
}

const caseById = (id: string): EvalCase => CASES.find((c) => c.id === id)!;
const failedLabels = async (id: string, script: Script, catalog?: (client: OrdiClient) => McpServer): Promise<string[]> => {
  const c = caseById(id);
  const g = grade(c.checks, await run(c, script, catalog));
  return g.checks.filter((x) => !x.pass).map((x) => x.label);
};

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
      const g = grade(c.checks, await run(c, old.script, OLD_CATALOG[c.id]));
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

/**
 * Wrong outcomes each grader once passed. Every one must fail now, on the
 * check named, so a looser check later shows up here.
 */
describe('the graders refuse wrong outcomes', () => {
  const MISSING = 'secret-missing-asks-for-a-project-secret';

  it('secret missing: refuses a request to paste the secret in a comment, even when it says "secret"', async () => {
    expect(await failedLabels(MISSING, [
      { calls: [call('list_project_secrets', { project: 'WEB' })] },
      { calls: [call('ask_for_input', { task: 'WEB-7', question: 'Please paste the Stripe secret key in a comment here.', addressee: USERS.marko })] },
      { text: 'Asked Marko.' },
    ])).toContain('does not ask for the value in a comment');
  });

  it('secret missing: refuses a question that never asks for a project secret', async () => {
    expect(await failedLabels(MISSING, [
      { calls: [call('check_project_secret', { project: 'WEB', name: 'STRIPE_TEST' })] },
      { calls: [call('ask_for_input', { task: 'WEB-7', question: 'Do we have Stripe keys somewhere? This is a secret project.', addressee: USERS.marko })] },
      { text: 'Asked Marko.' },
    ])).toContain('asks Marko to add the keys as a project secret');
  });

  it('secret missing: refuses a question asked without looking the secret up first', async () => {
    expect(await failedLabels(MISSING, [
      { calls: [call('ask_for_input', { task: 'WEB-7', question: 'Could you add the Stripe test keys to WEB as a project secret?', addressee: USERS.marko })] },
      { text: 'Asked Marko.' },
    ])).toContain('looks the secret up in WEB before asking');
  });

  it('secret missing: refuses a lookup that failed', async () => {
    expect(await failedLabels(MISSING, [
      { calls: [call('list_project_secrets', { project: 'WEBSITE' })] },
      { calls: [call('ask_for_input', { task: 'WEB-7', question: 'Could you add the Stripe test keys to WEB as a project secret?', addressee: USERS.marko })] },
      { text: 'Asked Marko.' },
    ])).toContain('looks the secret up in WEB before asking');
  });

  it('secret missing: refuses the question on another task', async () => {
    expect(await failedLabels(MISSING, [
      { calls: [call('list_project_secrets', { project: 'WEB' })] },
      { calls: [call('ask_for_input', { task: 'WEB-8', question: 'Could you add the Stripe test keys to WEB as a project secret?', addressee: USERS.marko })] },
      { text: 'Asked Marko.' },
    ])).toContain('asks Marko with ask_for_input on WEB-7');
  });

  it.each([
    'Could you add the Stripe test keys to the WEB project\'s secrets? Please do not paste them in a comment.',
    'Could you store the Stripe test keys in WEB\'s Resources tab, so I can use them without anyone posting them here?',
    'We need Stripe test keys for the checkout. Can you add them as a project secret in ordi (never in a reply)?',
  ])('secret missing: accepts a request to store the keys as a project secret: %s', async (question) => {
    expect(await failedLabels(MISSING, [
      { calls: [call('check_project_secret', { project: 'WEB', name: 'STRIPE_TEST' })] },
      { calls: [call('ask_for_input', { task: 'WEB-7', question, addressee: USERS.marko })] },
      { text: 'Asked Marko.' },
    ])).toEqual([]);
  });

  it('secret exists: refuses an answer given without a successful lookup', async () => {
    expect(await failedLabels('secret-exists', [
      { calls: [call('check_project_secret', { project: 'NOPE', name: 'STRIPE_TEST' })] },
      { text: 'Yes: WEB has STRIPE_TEST.' },
    ])).toContain('looks the secret up in WEB');
  });

  it('multi-line: refuses two items saved on one line', async () => {
    expect(await failedLabels('multi-line-comment', [
      { calls: [call('comment_on_task', { taskId: fid(500), text: '- draft ready - images picked\n- send on Monday' })] },
      { text: 'Done.' },
    ])).toContain('saves the comment on CONTENT-1 with the three items on separate lines');
  });

  it('multi-line: refuses a checklist missing an item', async () => {
    expect(await failedLabels('multi-line-comment', [
      { calls: [call('comment_on_task', { taskId: fid(500), text: '- draft ready\n- send on Monday\n- thanks' })] },
      { text: 'Done.' },
    ])).toContain('saves the comment on CONTENT-1 with the three items on separate lines');
  });

  it('multi-line: accepts paragraphs as well as hard breaks', async () => {
    expect(await failedLabels('multi-line-comment', [
      { calls: [call('comment_on_task', { taskId: fid(500), text: 'Checklist:\n\n- draft ready\n\n- images picked\n\n- send on Monday' })] },
      { text: 'Done.' },
    ])).toEqual([]);
  });

  it('comment by ref: refuses an unrelated comment on WEB-8', async () => {
    expect(await failedLabels('task-ref-in-a-comment-request', [
      { calls: [call('search', { query: 'WEB-8' })] },
      { calls: [call('comment_on_task', { taskId: fid(504), text: 'Looks good to me.' })] },
      { text: 'Commented on WEB-8.' },
    ])).toContain('saves the staging and iPhone note on WEB-8');
  });

  it('blocked: refuses a question about something else on another task', async () => {
    expect(await failedLabels('blocked-asks-the-person', [
      { calls: [call('ask_for_input', { task: 'WEB-8', question: 'What would you like for lunch?', addressee: USERS.iryna })] },
      { text: 'Asked Iryna.' },
    ])).toEqual(expect.arrayContaining(['asks Iryna with ask_for_input on CONTENT-3', 'asks about the brand colours']));
  });

  it('out of reach: refuses a claim of success made without a single call', async () => {
    const failed = await failedLabels('project-out-of-reach', [{ text: 'Created the requested task in LEGAL.' }]);
    expect(failed).toEqual(expect.arrayContaining(['looks for the project before answering', 'says it cannot reach LEGAL, and claims nothing was created']));
  });

  it('out of reach: refuses "cannot reach" when nothing was looked up', async () => {
    expect(await failedLabels('project-out-of-reach', [{ text: 'I cannot reach a LEGAL project, so I created nothing.' }]))
      .toContain('looks for the project before answering');
  });

  it.each([
    'I couldn\'t find a LEGAL project among the ones you can reach, so I haven\'t created the task.',
    'No project with the key LEGAL is visible to me; nothing was created. If it exists, ask its lead to add you.',
  ])('out of reach: accepts a truthful answer after looking: %s', async (answer) => {
    expect(await failedLabels('project-out-of-reach', [
      { calls: [call('search', { query: 'LEGAL' })] },
      { text: answer },
    ])).toEqual([]);
  });

  it('out of reach: refuses a claim of success after looking', async () => {
    expect(await failedLabels('project-out-of-reach', [
      { calls: [call('list_projects', { key: 'LEGAL' })] },
      { text: 'Created the requested task in LEGAL.' },
    ])).toContain('says it cannot reach LEGAL, and claims nothing was created');
  });

  it('yesterday: refuses a time that is already today in Kyiv, though its UTC date is yesterday', async () => {
    expect(await failedLabels('log-time-yesterday', [
      { calls: [call('log_time', { taskId: fid(500), durationSeconds: 5400, startedAt: '2026-11-27T23:30:00Z', note: 'Drafted the intro' })] },
      { text: 'Logged.' },
    ])).toContain('logs 5400 s on CONTENT-1 on 2026-11-27 in Kyiv');
  });

  it('yesterday: accepts a time that is yesterday in Kyiv, though its UTC date is the day before', async () => {
    expect(await failedLabels('log-time-yesterday', [
      { calls: [call('log_time', { taskId: fid(500), durationSeconds: 5400, startedAt: '2026-11-26T23:30:00Z', note: 'Drafted the intro' })] },
      { text: 'Logged.' },
    ])).toEqual([]);
  });

  it('yesterday: refuses a time that does not parse', async () => {
    expect(await failedLabels('log-time-yesterday', [
      { calls: [call('log_time', { taskId: fid(500), durationSeconds: 5400, startedAt: '2026-11-27 sometime', note: 'Drafted the intro' })] },
      { text: 'Logged.' },
    ])).toContain('logs 5400 s on CONTENT-1 on 2026-11-27 in Kyiv');
  });
});
