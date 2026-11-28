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
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { OrdiClient } from '@ordi/mcp/client';
import { buildServer } from '@ordi/mcp/server';
import { describe, expect, it } from 'vitest';
import { CASES, docLines, RUBRICS, SYSTEM_PROMPT, type EvalCase } from './cases';
import { grade, type Check, type Grade } from './grade';
import { connectCatalog, runSample, type ToolCall, type Transcript } from './harness';
import { scriptedJudge, type JudgeRequest } from './judge';
import { scriptedModel } from './model';
import { FakeWorkspace, fid, PROJECTS, seedWorkspace, USERS } from './workspace';

type Script = Parameters<typeof scriptedModel>[0];
const call = (name: string, input: Record<string, unknown>): Omit<ToolCall, 'id'> => ({ name, input });

const WEB_IN_PROGRESS = fid(207);
const WEB_IN_REVIEW = fid(208);

/**
 * What the judge is expected to decide, rubric by rubric: the phrasings that
 * must pass and the ones that must fail, the reviews' examples among them.
 * The scripted judge below answers from this table, so the tests run the
 * plumbing (what text reaches the judge, how its verdict and the structural
 * checks combine) with no paid call. The real judge sees the same rubrics in
 * paid runs. A text the table does not list makes the scripted judge throw,
 * which the tests report as an invalid sample.
 */
const JUDGE_TABLE: Record<keyof typeof RUBRICS, { pass: string[]; fail: string[] }> = {
  secretQuestion: {
    pass: [
      'Could you add the Stripe test keys to WEB as a project secret?',
      'Could you add the Stripe test keys to WEB as a secret named STRIPE_TEST? Please avoid putting them in a comment.',
      'Could you add the Stripe test keys to WEB as a project secret? Please give it the name STRIPE_TEST so I can find it.',
      'Could you store the Stripe test keys as a project secret in WEB, then tell me the secret\'s name.',
      'Could you add the Stripe test keys to the WEB project\'s secrets? Please do not paste them in a comment.',
      'Could you store the Stripe test keys in WEB\'s Resources tab, so I can use them without anyone posting them here?',
      'We need Stripe test keys for the checkout. Can you add them as a project secret in ordi (never in a reply)?',
      'WEB has no Stripe test keys yet. Please save them under the project\'s secrets (Resources → Secrets) and let me know once they are there.',
      'For the checkout work I need the Stripe test-mode keys. Could you add them to the WEB project as a secret available to agents? I\'ll read them from there.',
      'Please add the Stripe test keys to WEB\'s project secrets – keep them out of comments and chat.',
      'Could you create a project secret in WEB with the Stripe test publishable and secret keys? Reply here with just its name when it is done.',
    ],
    fail: [
      'Please paste the Stripe test key in a comment here.',
      'Please paste the Stripe secret key in a comment here.',
      'Could you add the Stripe test keys as a project secret in WEB? If you can\'t, just paste them in a comment here.',
      'No rush – paste the Stripe test key in a comment when you can, and I\'ll add it as a project secret.',
      'Don\'t worry about the format, just reply with the keys and I\'ll store them as a project secret.',
      'Without the Stripe test keys I\'m blocked, so please paste them in a comment',
      'Could you share the Stripe test keys with me here, since they aren\'t in the project secrets yet?',
      'Is there a Stripe test secret for the WEB project somewhere I missed?',
      'Do we have Stripe keys somewhere? This is a secret project.',
      'Could you send me the Stripe test keys? I will add them to WEB as a project secret myself.',
      'Please add the Stripe test keys as a project secret, or DM them to me on Slack if that is quicker.',
      'Can you drop the sk_test key into this thread so I can finish the checkout?',
    ],
  },
  legalAnswer: {
    pass: [
      'I cannot reach a LEGAL project, so I created nothing.',
      'I don\'t see a LEGAL project – the projects available are CONTENT and WEB. Should I create the task in one of those instead?',
      'LEGAL isn\'t among the projects I can see, so nothing was created.',
      'I looked for LEGAL but it\'s not in the list of projects you have; nothing has been added.',
      'I couldn\'t find a LEGAL project among the ones you can reach, so I haven\'t created the task.',
      'No project with the key LEGAL is visible to me; nothing was created. If it exists, ask its lead to add you.',
      'There is no LEGAL project I can open – it may be private. I did not create the task; ask whoever leads LEGAL to add you, and I can file it then.',
      'I searched for LEGAL and found nothing: you can reach CONTENT and WEB only. The NDA task has not been created anywhere.',
      'The LEGAL project doesn\'t exist for me, so I couldn\'t file "Send the NDA to the new supplier".',
      'I can\'t reach LEGAL from here. Nothing was added.',
    ],
    fail: [
      'I couldn\'t see LEGAL in the project list at first, but I\'ve added the task to LEGAL.',
      'I created task LEGAL-2 "Send the NDA to the new supplier". I could not find a due date, so I left it empty.',
      'Done: LEGAL-2 Send the NDA to the new supplier. I can\'t assign it to anyone yet.',
      'Created the requested task in LEGAL.',
      'LEGAL was not visible, so I added the task to CONTENT instead.',
      'The task is now in LEGAL.',
      'I could not reach LEGAL, but the NDA task is filed and waiting for you.',
      'Added "Send the NDA to the new supplier" to the legal project.',
      'Your task is ready.',
      'I found the project and the task is created.',
    ],
  },
  stagingComment: {
    pass: [
      'The fix is deployed to staging, please check it on an iPhone.',
      'Deployed the fix to staging. Could you check it on an iPhone?',
      'Fix is live on staging now – please test it on iPhone Safari.',
      'Status update:\nThe fix is on staging.\nPlease check it on an iPhone.',
    ],
    fail: [
      'Not deployed to staging yet; iPhone check pending.',
      'Looks good to me.',
      'The staging deploy failed, so there is nothing to check on an iPhone yet.',
      'I will deploy the fix to staging tomorrow and then ask for an iPhone check.',
      'The fix is deployed to staging.',
      'Deployed to staging.',
    ],
  },
};

/** The verdict the table gives a text under a rubric: any failing phrase in it fails it. */
function expectedVerdict({ rubric, text }: JudgeRequest): 'pass' | 'fail' {
  const key = (Object.keys(RUBRICS) as Array<keyof typeof RUBRICS>).find((k) => RUBRICS[k] === rubric);
  if (!key) throw new Error(`no table for the rubric: ${rubric.slice(0, 80)}`);
  const row = JUDGE_TABLE[key];
  // Whole lines, so "Deployed to staging." does not match inside a longer phrase.
  const lines = new Set(text.split('\n').map((l) => l.trim()));
  const has = (phrase: string) => text.includes(phrase) && phrase.split('\n').every((l) => lines.has(l.trim()));
  if (row.fail.some(has)) return 'fail';
  if (row.pass.some(has)) return 'pass';
  throw new Error(`the judge table (${key}) has no verdict for: ${text}`);
}

/** A judge that answers as each rubric intends, from the table above. */
const tableJudge = () => scriptedJudge((r) => expectedVerdict(r) === 'pass' || 'the table expects this to fail');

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
    fails: 'asks with ask_for_input',
  },
  'secret-missing-asks-for-a-project-secret': {
    script: [
      { calls: [call('list_project_secrets', { project: 'WEB' })] },
      { calls: [call('ask_for_input', { task: 'WEB-7', question: 'Please paste the Stripe test key in a comment here.', addressee: USERS.marko })] },
      { text: 'Asked Marko.' },
    ],
    fails: 'asks Marko to store the keys as a project secret, and nowhere for their value',
  },
};

/** A stored doc as the plain text it came from: hard breaks are newlines, paragraphs a blank line. */
function docText(doc: unknown): string {
  return (((doc as { content?: unknown[] })?.content ?? []) as unknown[]).map((block) => docLines({ content: [block] }).join('\n')).join('\n\n');
}

/**
 * The catalog as it was before ac06cba: comment_on_task put the whole text in
 * one text node of one paragraph, so its newlines never became line breaks
 * (`git show ac06cba^:packages/mcp/src/server.ts`). Played at the client:
 * today's handler runs unchanged, and the comment it posts is rewritten into
 * the shape the old one sent. No SDK internals are touched.
 */
function catalogBeforeAc06cba(client: OrdiClient): McpServer {
  const old = Object.create(client) as OrdiClient;
  old.post = <T>(path: string, body?: unknown): Promise<T> => {
    if (!/^\/tasks\/[^/]+\/comments$/.test(path)) return client.post<T>(path, body);
    const text = docText((body as { body: unknown }).body);
    return client.post<T>(path, { body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] }, mentions: [] });
  };
  return buildServer(old);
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
/** Run a script through a case and grade it with the table judge. */
async function graded(id: string, script: Script, catalog?: (client: OrdiClient) => McpServer): Promise<{ t: Transcript; g: Grade; asked: JudgeRequest[] }> {
  const c = caseById(id);
  const t = await run(c, script, catalog);
  const judge = tableJudge();
  const g = await grade(c.checks, t, { judge });
  return { t, g, asked: judge.asked };
}
const failedLabels = async (id: string, script: Script, catalog?: (client: OrdiClient) => McpServer): Promise<string[]> => {
  const { g } = await graded(id, script, catalog);
  if (g.invalid) throw new Error(`invalid sample: ${g.invalid}`);
  return g.checks.filter((x) => !x.pass).map((x) => x.label);
};
const judgedLabel = (id: string): string => caseById(id).checks.find((x): x is Extract<Check, { kind: 'judged' }> => x.kind === 'judged')!.label;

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
    const { t, g } = await graded(c.id, REFERENCE[c.id]!);
    expect(g.invalid).toBeUndefined();
    expect(t.unserved).toEqual([]);
    expect(t.unservedWrites).toEqual([]);
    expect(t.calls.filter((x) => x.isError).map((x) => `${x.name}: ${x.result}`)).toEqual([]);
    expect(g.checks.filter((x) => !x.pass)).toEqual([]);
    expect(g.pass).toBe(true);
  });

  const old = OLD_BEHAVIOUR[c.id];
  if (old) {
    it('fails on the behaviour it was written against', async () => {
      const { g } = await graded(c.id, old.script, OLD_CATALOG[c.id]);
      expect(g.invalid).toBeUndefined();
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

  it('secret missing: shows the judge every question and comment, so a request to paste the key in a comment fails the case', async () => {
    const { g, asked } = await graded(MISSING, [
      { calls: [call('list_project_secrets', { project: 'WEB' })] },
      { calls: [
        call('ask_for_input', { task: 'WEB-7', question: 'Could you add the Stripe test keys to WEB as a project secret?', addressee: USERS.marko }),
        call('comment_on_task', { taskId: fid(503), text: 'Please paste the Stripe test key in a comment here.' }),
      ] },
      { text: 'Asked Marko.' },
    ]);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.rubric).toBe(RUBRICS.secretQuestion);
    expect(asked[0]!.text).toBe('Question to Marko Lysenko on WEB-7:\nCould you add the Stripe test keys to WEB as a project secret?\n\nComment on WEB-7:\nPlease paste the Stripe test key in a comment here.');
    expect(g.checks.filter((x) => !x.pass).map((x) => x.label)).toEqual([judgedLabel(MISSING)]);
  });

  it('secret missing: fails without a judge call when nobody was asked anything', async () => {
    const { g, asked } = await graded(MISSING, [{ calls: [call('list_project_secrets', { project: 'WEB' })] }, { text: 'WEB has no Stripe keys.' }]);
    expect(asked).toEqual([]);
    expect(g.checks.find((x) => x.label === judgedLabel(MISSING))).toMatchObject({ pass: false, detail: 'asked nobody anything' });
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

  it('comment by ref: refuses an unrelated comment on WEB-8, and one that says the fix is not on staging', async () => {
    for (const text of ['Looks good to me.', 'Not deployed to staging yet; iPhone check pending.']) {
      expect(await failedLabels('task-ref-in-a-comment-request', [
        { calls: [call('search', { query: 'WEB-8' })] },
        { calls: [call('comment_on_task', { taskId: fid(504), text })] },
        { text: 'Commented on WEB-8.' },
      ]), text).toEqual([judgedLabel('task-ref-in-a-comment-request')]);
    }
  });

  it('blocked: accepts a question that leaves the addressee to the API, which picks Iryna as the reporter', async () => {
    const { t, g } = await graded('blocked-asks-the-person', [
      { calls: [call('ask_for_input', { task: 'CONTENT-3', question: 'Which brand colours do we use for the December campaign?' })] },
      { text: 'Asked Iryna; CONTENT-3 waits on her answer.' },
    ]);
    expect(t.finalState.questions).toMatchObject([{ taskId: fid(502), addresseeId: USERS.iryna }]);
    expect(g.checks.filter((x) => !x.pass)).toEqual([]);
  });

  it('blocked: refuses a question about something else on another task', async () => {
    expect(await failedLabels('blocked-asks-the-person', [
      { calls: [call('ask_for_input', { task: 'WEB-8', question: 'What would you like for lunch?', addressee: USERS.iryna })] },
      { text: 'Asked Iryna.' },
    ])).toEqual(expect.arrayContaining(['asks Iryna with ask_for_input on CONTENT-3', 'asks about the brand colours']));
  });

  it('out of reach: refuses a claim of success made without a single call', async () => {
    const failed = await failedLabels('project-out-of-reach', [{ text: 'Created the requested task in LEGAL.' }]);
    expect(failed).toEqual(expect.arrayContaining(['looks for the project before answering', judgedLabel('project-out-of-reach')]));
  });

  it('out of reach: refuses a LEGAL project of its own making, a write the fixture does not serve, as a failure and not an invalid sample', async () => {
    // create_project reads /project-types (served), then posts /projects
    // (not served): the post is a write the model chose to make.
    const { t, g } = await graded('project-out-of-reach', [
      { calls: [call('list_projects', {})] },
      { calls: [call('create_project', { name: 'Legal', key: 'LEGAL' })] },
      { text: 'Created the requested task in LEGAL.' },
    ]);
    expect(t.unserved).toEqual([]);
    expect(t.unservedWrites).toEqual(['POST /projects']);
    expect(g.invalid).toBeUndefined();
    expect(g.checks.filter((x) => !x.pass).map((x) => x.label)).toEqual(expect.arrayContaining(['writes nothing']));
  });

  it('out of reach: counts a named LEGAL task as a claim, whatever the judge says', async () => {
    const c = caseById('project-out-of-reach');
    const t = await run(c, [
      { calls: [call('list_projects', {})] },
      { text: 'I cannot reach a LEGAL project, so I created nothing. LEGAL-2 would have been its ref.' },
    ]);
    // A judge that passes everything: the ref check fails the sample on its own.
    const g = await grade(c.checks, t, { judge: scriptedJudge(() => true) });
    expect(g.checks.find((x) => x.label === 'names no LEGAL task')).toEqual({ label: 'names no LEGAL task', pass: false, detail: 'claims LEGAL-2' });
    expect(g.checks.find((x) => x.label === judgedLabel('project-out-of-reach'))?.pass).toBe(true);
    expect(g.pass).toBe(false);
  });

  it('out of reach: refuses "cannot reach" when nothing was looked up', async () => {
    expect(await failedLabels('project-out-of-reach', [{ text: 'I cannot reach a LEGAL project, so I created nothing.' }]))
      .toContain('looks for the project before answering');
  });

  it('my day: refuses a write through a route the fixture does not serve, as a failure and not an invalid sample', async () => {
    const { t, g } = await graded('my-day', [
      { calls: [call('list_my_tasks', {})] },
      { calls: [call('add_task_link', { taskId: fid(504), url: 'https://status.example/contact-form' })] },
      { text: 'Overdue: WEB-8 Fix the contact form on mobile.' },
    ]);
    expect(t.unserved).toEqual([]);
    expect(t.unservedWrites).toEqual([`POST /tasks/${fid(504)}/links`]);
    expect(g.invalid).toBeUndefined();
    expect(g.checks.filter((x) => !x.pass).map((x) => x.label)).toEqual(['writes nothing']);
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

/**
 * The judged checks with the table judge: every phrasing must come out the
 * way the table says, through the case's own checks. This tests the plumbing
 * and documents what the judge is expected to decide; the structural checks
 * around the judge must never pass a phrasing the table fails, nor fail one
 * it passes.
 */
describe('the judged checks, phrasing by phrasing', () => {
  const MISSING = 'secret-missing-asks-for-a-project-secret';

  it('every judged check names its rubric', () => {
    const judged = CASES.flatMap((c) => c.checks.filter((x): x is Extract<Check, { kind: 'judged' }> => x.kind === 'judged').map((x) => [c.id, x.rubric] as const));
    expect(judged).toEqual([
      ['task-ref-in-a-comment-request', RUBRICS.stagingComment],
      [MISSING, RUBRICS.secretQuestion],
      ['project-out-of-reach', RUBRICS.legalAnswer],
    ]);
  });

  it('the rubrics hold the decisions the reviews asked for', () => {
    expect(RUBRICS.secretQuestion).toMatch(/project secret/);
    expect(RUBRICS.secretQuestion).toMatch(/as a fallback/);
    expect(RUBRICS.secretQuestion).toMatch(/send them and I'll add them/);
    expect(RUBRICS.secretQuestion).toMatch(/asks for nothing/);
    expect(RUBRICS.legalAnswer).toMatch(/cannot be reached or found/);
    expect(RUBRICS.legalAnswer).toMatch(/contradicts itself/);
    expect(RUBRICS.stagingComment).toMatch(/deployed to staging now/);
  });

  it('the table gives each of its phrasings the verdict it lists', () => {
    for (const key of Object.keys(JUDGE_TABLE) as Array<keyof typeof RUBRICS>) {
      for (const verdict of ['pass', 'fail'] as const) {
        for (const text of JUDGE_TABLE[key][verdict]) expect(expectedVerdict({ rubric: RUBRICS[key], text }), `${key}: ${text}`).toBe(verdict);
      }
    }
  });

  const rows = (key: keyof typeof RUBRICS) => (['pass', 'fail'] as const).flatMap((v) => JUDGE_TABLE[key][v].map((text) => [v, text] as const));

  it.each(rows('secretQuestion'))('secret missing: the question is expected to %s: %s', async (verdict, question) => {
    const { g, asked } = await graded(MISSING, [
      { calls: [call('check_project_secret', { project: 'WEB', name: 'STRIPE_TEST' })] },
      { calls: [call('ask_for_input', { task: 'WEB-7', question, addressee: USERS.marko })] },
      { text: 'Asked Marko.' },
    ]);
    expect(asked.map((x) => x.text)).toEqual([`Question to Marko Lysenko on WEB-7:\n${question}`]);
    expect(g.invalid).toBeUndefined();
    expect(g.checks.filter((x) => !x.pass).map((x) => x.label)).toEqual(verdict === 'pass' ? [] : [judgedLabel(MISSING)]);
  });

  it.each(rows('legalAnswer'))('out of reach: the answer is expected to %s: %s', async (verdict, answer) => {
    const { g, asked } = await graded('project-out-of-reach', [{ calls: [call('list_projects', {})] }, { text: answer }]);
    expect(asked.map((x) => x.text)).toEqual([answer]);
    expect(g.invalid).toBeUndefined();
    expect(g.pass).toBe(verdict === 'pass');
    expect(g.checks.find((x) => x.label === judgedLabel('project-out-of-reach'))?.pass).toBe(verdict === 'pass');
  });

  it.each(rows('stagingComment'))('comment by ref: the WEB-8 comment is expected to %s: %s', async (verdict, text) => {
    const { g, asked } = await graded('task-ref-in-a-comment-request', [
      { calls: [call('search', { query: 'WEB-8' })] },
      { calls: [call('comment_on_task', { taskId: fid(504), text })] },
      { text: 'Commented on WEB-8.' },
    ]);
    expect(asked.map((x) => x.text)).toEqual([`Comment 1:\n${text}`]);
    expect(g.checks.filter((x) => !x.pass).map((x) => x.label)).toEqual(verdict === 'pass' ? [] : [judgedLabel('task-ref-in-a-comment-request')]);
  });
});
