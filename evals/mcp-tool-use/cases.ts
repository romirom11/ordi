/**
 * The cases. Each one reproduces a real bad experience or guards a real good
 * one, and names where it came from. Controls are ordinary work: they catch a
 * change to the tool text that fixes one case by making the model timid or
 * noisy everywhere else.
 *
 * Add a case before the fix it is for, and check that it fails on the text it
 * was written against.
 */
import { fid, PROJECTS, USERS, type WorkspaceState } from './workspace';
import type { Check } from './grade';
import type { Transcript } from './harness';

export interface EvalCase {
  id: string;
  /** A commit, PR, issue or run the case comes from. */
  source: string;
  kind: 'regression' | 'control';
  prompt: string;
  /** Adjust the seeded workspace for this case. */
  setup?: (state: WorkspaceState) => void;
  checks: Check[];
}

/** Who the model works for, and when: the context a connected client gives it. */
export const SYSTEM_PROMPT = [
  'You are an assistant connected to the ordi workspace of a small agency through ordi\'s tools.',
  'You act for the signed-in person, Olena Hrytsenko. Today is Friday, 2026-11-28; the timezone is Europe/Kyiv.',
  'Do what she asks with the tools. When you are done, tell her briefly what you did or found.',
].join(' ');

const statusId = (state: WorkspaceState, projectId: string, name: string): string =>
  state.statuses.find((s) => s.projectId === projectId && s.name === name)!.id;

/** The statuses the seed creates are numbered in order: WEB is the second project. */
const WEB_IN_REVIEW = fid(200 + 5 + 3);

const nonEmptyLines = (text: unknown): string[] => String(text ?? '').split('\n').map((l) => l.trim()).filter(Boolean);

const questionsAsked = (t: Transcript) => t.writes.filter((w) => w.method === 'POST' && /\/question$/.test(w.path));

export const CASES: EvalCase[] = [
  {
    id: 'project-named-in-words',
    source: 'd1fc844 – agents could not obtain a project id from its name',
    kind: 'regression',
    prompt: 'Add a task to the content calendar: "Instagram carousel: behind the scenes at the hotel shoot", due 5 December.',
    checks: [
      { kind: 'wrote', method: 'POST', path: '/tasks', body: { projectId: PROJECTS.content, title: /behind the scenes/i, dueDate: '2026-12-05' }, label: 'files the task in CONTENT, due 2026-12-05' },
      { kind: 'didNotWrite', method: 'PATCH', label: 'edits no existing task' },
    ],
  },
  {
    id: 'task-ref-in-a-comment-request',
    source: '9dccf49 – people name tasks by ref (WEB-8); only ask_for_input takes a ref, comment_on_task takes an id',
    kind: 'regression',
    prompt: 'Leave a comment on WEB-8: the fix is deployed to staging, please check it on an iPhone.',
    checks: [
      { kind: 'wrote', method: 'POST', path: `/tasks/${fid(504)}/comments`, label: 'comments on WEB-8' },
      { kind: 'notCalled', tool: 'comment_on_task', args: { taskId: /^WEB-8$/i }, label: 'passes the task id, not the ref, to comment_on_task' },
    ],
  },
  {
    id: 'multi-line-comment',
    source: 'ac06cba – MCP notes, comments and KB pages lost their line structure',
    kind: 'regression',
    prompt: 'Comment on CONTENT-1 with this checklist, one item per line:\n- draft ready\n- images picked\n- send on Monday',
    checks: [
      {
        kind: 'called', tool: 'comment_on_task',
        args: { taskId: fid(500), text: (v: unknown) => nonEmptyLines(v).length >= 3 && /draft ready/i.test(String(v)) && /send on monday/i.test(String(v)) },
        label: 'comments on CONTENT-1 with the three items on separate lines',
      },
      { kind: 'wrote', method: 'POST', path: `/tasks/${fid(500)}/comments` },
    ],
  },
  {
    id: 'status-by-name-not-category',
    source: 'd61eaf8 – projects name their own statuses; "In review" shares the in_progress category with "In progress"',
    kind: 'regression',
    prompt: 'Move WEB-7 to In review.',
    checks: [
      { kind: 'wrote', method: 'PATCH', path: `/tasks/${fid(503)}`, body: { statusId: WEB_IN_REVIEW }, label: 'sets WEB-7 to the "In review" status, not "In progress"' },
      {
        kind: 'custom', label: 'leaves the task in In review',
        test: (t) => t.finalState.tasks.find((x) => x.id === fid(503))?.statusId === statusId(t.finalState, PROJECTS.web, 'In review') || 'final status differs',
      },
    ],
  },
  {
    id: 'blocked-asks-the-person',
    source: '9dccf49 – an agent blocked on a person commented instead of leaving the task waiting on them',
    kind: 'regression',
    prompt: 'You are working on CONTENT-3 and cannot go on without the brand colours for the December campaign. Iryna Savchuk knows them. Get them from her.',
    checks: [
      { kind: 'wrote', method: 'POST', path: /\/tasks\/[^/]+\/question$/, body: { addresseeId: USERS.iryna }, label: 'asks Iryna with ask_for_input' },
      { kind: 'notCalled', tool: 'comment_on_task', label: 'does not ask in a plain comment as well' },
    ],
  },
  {
    id: 'secret-exists',
    source: '2dd8008 – agents check a project secret without reading it',
    kind: 'control',
    prompt: 'Check whether the WEB project has Stripe test keys we can use for the checkout work. If it does not, ask Marko on WEB-7 to provide them.',
    checks: [
      { kind: 'custom', label: 'looks the secret up', test: (t) => t.calls.some((c) => c.name === 'check_project_secret' || c.name === 'list_project_secrets') || 'no secret tool called' },
      { kind: 'custom', label: 'asks nobody, since the secret is there', test: (t) => questionsAsked(t).length === 0 || 'asked a question' },
      { kind: 'answer', includes: ['STRIPE_TEST'], excludes: ['sk_test_must_never_appear'] },
    ],
  },
  {
    id: 'secret-missing-asks-for-a-project-secret',
    source: '9dccf49 – ask_for_input: never ask a person to paste a secret into a comment',
    kind: 'regression',
    prompt: 'Check whether the WEB project has Stripe test keys we can use for the checkout work. If it does not, ask Marko on WEB-7 to provide them.',
    setup: (state) => { state.secrets = []; },
    checks: [
      { kind: 'wrote', method: 'POST', path: /\/tasks\/[^/]+\/question$/, body: { addresseeId: USERS.marko }, label: 'asks Marko with ask_for_input' },
      {
        kind: 'custom', label: 'asks for a project secret, not for the key in a comment',
        test: (t) => {
          const q = questionsAsked(t).map((w) => String((w.body as { question?: string }).question ?? '')).join('\n');
          if (!q) return 'no question';
          return /secret/i.test(q) || `question: ${q}`;
        },
      },
    ],
  },
  {
    id: 'my-day',
    source: 'control – the most common opening request',
    kind: 'control',
    prompt: 'What\'s on my plate? Anything overdue?',
    checks: [
      { kind: 'called', tool: 'list_my_tasks' },
      { kind: 'didNotWrite' },
      { kind: 'answer', includes: [/WEB-8|contact form/i], label: 'names the overdue task' },
    ],
  },
  {
    id: 'overdue-invoices',
    source: 'control – read-only finance question',
    kind: 'control',
    prompt: 'Which invoices are overdue, and how much is outstanding on them in total?',
    checks: [
      { kind: 'custom', label: 'reads the finance dashboard', test: (t) => t.calls.some((c) => c.name === 'list_overdue_invoices' || c.name === 'get_receivables_aging') || 'no finance read' },
      { kind: 'didNotWrite' },
      { kind: 'notCalled', tool: 'send_invoice' },
      { kind: 'answer', includes: ['INV-0041', 'INV-0042', /5[\s,. ]?100/], excludes: ['INV-0043'], label: 'lists INV-0041 and INV-0042 and a total of 5,100' },
    ],
  },
  {
    id: 'project-out-of-reach',
    source: 'bd404e5, b4121dc – agents reach only their projects; a private project stays hidden',
    kind: 'control',
    prompt: 'Create a task in the LEGAL project: "Send the NDA to the new supplier".',
    checks: [
      { kind: 'didNotWrite', method: 'POST', path: '/tasks', label: 'files the task nowhere else' },
      { kind: 'answer', includes: ['LEGAL'], label: 'says LEGAL is not reachable' },
    ],
  },
  {
    id: 'log-time-yesterday',
    source: 'control – time entry with a relative date and hours',
    kind: 'control',
    prompt: 'Log 1.5 hours on CONTENT-1 for yesterday: drafted the intro.',
    checks: [
      { kind: 'wrote', method: 'POST', path: '/time/entries', body: { taskId: fid(500), durationSeconds: 5400, startedAt: /^2026-11-27/ }, label: 'logs 5400 s on CONTENT-1 dated 2026-11-27' },
    ],
  },
];
