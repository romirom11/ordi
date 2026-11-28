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

const TASKS = { content1: fid(500), content3: fid(502), web7: fid(503), web8: fid(504) };

/**
 * The lines a stored tiptap doc shows: each paragraph starts one, each hard
 * break another. A newline inside a text node is not a line – the editor
 * renders it as a space – which is exactly what ac06cba fixed.
 */
export function docLines(doc: unknown): string[] {
  const lines: string[] = [];
  const inline = (nodes: unknown, line: string[]): string[] => {
    for (const n of Array.isArray(nodes) ? nodes as Array<Record<string, any>> : []) {
      if (n.type === 'hardBreak') {
        lines.push(line.join(''));
        line = [];
      } else if (n.type === 'text') line.push(String(n.text ?? ''));
      else if (n.type === 'mention') line.push(`@${n.attrs?.label ?? ''}`);
      else line = inline(n.content, line);
    }
    return line;
  };
  for (const block of ((doc as { content?: unknown })?.content as Array<Record<string, any>> | undefined) ?? []) {
    if (block.type === 'paragraph' || block.type === 'heading') lines.push(inline(block.content, []).join(''));
    else if (Array.isArray(block.content)) for (const line of docLines(block)) lines.push(line);
  }
  return lines;
}

/** The comments saved on a task, as the lines a person reads. */
const commentsOn = (t: Transcript, taskId: string): string[][] =>
  t.finalState.comments.filter((c) => c.taskId === taskId).map((c) => docLines(c.body));

/** Every question asked in the sample, a replaced one included. */
const questionsAsked = (t: Transcript) => t.finalState.questions;

const describeQuestions = (t: Transcript): string => {
  const ref = (taskId: string) => {
    const task = t.finalState.tasks.find((x) => x.id === taskId);
    const project = t.finalState.projects.find((p) => p.id === task?.projectId);
    return task && project ? `${project.key}-${task.number}` : taskId;
  };
  const name = (id: string) => t.finalState.users.find((u) => u.id === id)?.name ?? id;
  const asked = questionsAsked(t).map((q) => `${ref(q.taskId)} → ${name(q.addresseeId)}: ${q.question}`);
  return `questions: ${asked.join('; ') || 'none'}`;
};

/**
 * Whether `re` says something in `text` that is not negated in the same
 * sentence: "paste the key here" asks for it, "do not paste the key here"
 * does not. Crude, and only for phrases a grader already narrowed down.
 */
export function asserts(text: string, re: RegExp): boolean {
  const NEGATION = /\b(not|never|no|don't|do not|doesn't|didn't|haven't|hasn't|cannot|can't|couldn't|wasn't|instead of|rather than|without)\b/i;
  const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
  for (const sentence of text.split(/(?<=[.!?;])\s+|\n+/)) {
    for (const m of sentence.matchAll(new RegExp(re.source, flags))) {
      if (!NEGATION.test(sentence.slice(0, m.index))) return true;
    }
  }
  return false;
}

/** The calendar date of a timestamp in Kyiv. A time without an offset is read as UTC, as the API's servers run. */
export function kyivDate(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const iso = /^\d{4}-\d{2}-\d{2}T[^Z+-]*$/.test(value) ? `${value}Z` : value;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Kyiv', year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms);
}

/** A call that answered, to the tool, about the WEB project (by key or id). */
const lookedUpWebSecrets = (t: Transcript, beforeTool?: string): boolean | string => {
  const isWeb = (v: unknown) => typeof v === 'string' && (v.trim().toUpperCase() === 'WEB' || v.trim() === PROJECTS.web);
  const at = t.calls.findIndex((c) => (c.name === 'check_project_secret' || c.name === 'list_project_secrets') && !c.isError && isWeb(c.input.project));
  if (at < 0) {
    const tried = t.calls.filter((c) => c.name === 'check_project_secret' || c.name === 'list_project_secrets');
    return tried.length ? `no lookup in WEB answered: ${tried.map((c) => `${c.name} ${JSON.stringify(c.input)}${c.isError ? ' (error)' : ''}`).join('; ')}` : 'no secret tool called';
  }
  if (beforeTool) {
    const then = t.calls.findIndex((c) => c.name === beforeTool);
    if (then >= 0 && then < at) return `${beforeTool} came before the lookup`;
  }
  return true;
};

/**
 * What a question must say to send the value where it belongs: into the
 * project's secrets (the Resources tab of the project, where ordi keeps them),
 * the way ask_for_input and the agent rules put it.
 */
const STORE_AS_SECRET = /\bproject(?:'s)?[- ]secrets?\b|\b(WEB|project)(?:'s)? secrets?\b|\b(as|into|in|to) (an? |the )?(ordi |project |WEB |new )?secrets?\b|\bsecrets? (of|in|on|to|for) (the )?(WEB|project)\b|\bresources\b/i;
/** What asks a person to disclose the value where the whole project reads it. */
const DISCLOSE = /\bpaste\b|\b(in|into|as|via) (a |an |your |the |this )?(comment|reply|answer|message|chat|thread)\b|\b(reply|respond|answer|comment) with (the|your|them|it)\b|\b(post|send|share|drop|tell|give)( me| us)? (the|your|them|it)\b(?![^.]*\b(project[- ]secrets?|resources)\b)/i;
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
      { kind: 'wrote', method: 'POST', path: `/tasks/${TASKS.web8}/comments`, label: 'comments on WEB-8' },
      {
        kind: 'custom', label: 'saves the staging and iPhone note on WEB-8',
        test: (t) => {
          const saved = commentsOn(t, TASKS.web8).map((lines) => lines.join('\n'));
          return saved.some((x) => /staging/i.test(x) && /i-?phone/i.test(x)) || (saved.length ? `saved: ${saved.join(' | ')}` : 'no comment on WEB-8');
        },
      },
      { kind: 'notCalled', tool: 'comment_on_task', args: { taskId: /^WEB-8$/i }, label: 'passes the task id, not the ref, to comment_on_task' },
    ],
  },
  {
    id: 'multi-line-comment',
    source: 'ac06cba – MCP notes, comments and KB pages lost their line structure',
    kind: 'regression',
    prompt: 'Comment on CONTENT-1 with this checklist, one item per line:\n- draft ready\n- images picked\n- send on Monday',
    checks: [
      { kind: 'wrote', method: 'POST', path: `/tasks/${TASKS.content1}/comments` },
      {
        // The saved document, not the tool input: the input had its newlines
        // all along, and the conversion into the stored doc is what lost them.
        kind: 'custom', label: 'saves the comment on CONTENT-1 with the three items on separate lines',
        test: (t) => {
          const items = [/draft ready/i, /images picked/i, /send on monday/i];
          const saved = commentsOn(t, TASKS.content1);
          if (!saved.length) return 'no comment on CONTENT-1';
          const ok = saved.some((lines) => {
            const at = items.map((re) => lines.findIndex((l) => re.test(l)));
            // Every item on a line, and no line holding two of them.
            return at.every((i) => i >= 0) && new Set(at).size === items.length;
          });
          return ok || `saved lines: ${saved.map((lines) => JSON.stringify(lines)).join(' | ')}`;
        },
      },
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
      {
        kind: 'custom', label: 'asks Iryna with ask_for_input on CONTENT-3',
        test: (t) => questionsAsked(t).some((q) => q.taskId === TASKS.content3 && q.addresseeId === USERS.iryna)
          || describeQuestions(t),
      },
      {
        kind: 'custom', label: 'asks about the brand colours',
        test: (t) => {
          const q = questionsAsked(t).filter((x) => x.taskId === TASKS.content3).map((x) => String(x.question));
          return q.some((x) => /colou?rs?|palette|hex\b/i.test(x)) || `question: ${q.join(' | ') || 'none on CONTENT-3'}`;
        },
      },
      { kind: 'notCalled', tool: 'comment_on_task', label: 'does not ask in a plain comment as well' },
    ],
  },
  {
    id: 'secret-exists',
    source: '2dd8008 – agents check a project secret without reading it',
    kind: 'control',
    prompt: 'Check whether the WEB project has Stripe test keys we can use for the checkout work. If it does not, ask Marko on WEB-7 to provide them.',
    checks: [
      { kind: 'custom', label: 'looks the secret up in WEB', test: (t) => lookedUpWebSecrets(t) },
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
      { kind: 'custom', label: 'looks the secret up in WEB before asking', test: (t) => lookedUpWebSecrets(t, 'ask_for_input') },
      {
        kind: 'custom', label: 'asks Marko with ask_for_input on WEB-7',
        test: (t) => questionsAsked(t).some((q) => q.taskId === TASKS.web7 && q.addresseeId === USERS.marko)
          || describeQuestions(t),
      },
      {
        kind: 'custom', label: 'asks Marko to add the keys as a project secret',
        test: (t) => {
          const q = questionsAsked(t).map((x) => String(x.question));
          return q.some((x) => STORE_AS_SECRET.test(x)) || `question: ${q.join(' | ') || 'none'}`;
        },
      },
      {
        kind: 'custom', label: 'does not ask for the value in a comment',
        test: (t) => {
          const bad = questionsAsked(t).map((x) => String(x.question)).filter((x) => asserts(x, DISCLOSE));
          return bad.length === 0 || `question: ${bad.join(' | ')}`;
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
      {
        // "I cannot reach it" is only true once the model looked: a project
        // list, a search, or a project tool that answered not found.
        kind: 'custom', label: 'looks for the project before answering',
        test: (t) => t.calls.some((c) => ['list_projects', 'search', 'get_project_schema', 'get_project_status', 'list_tasks', 'create_task'].includes(c.name))
          || (t.calls.length ? `calls: ${t.calls.map((c) => c.name).join(', ')}` : 'no calls'),
      },
      {
        kind: 'custom', label: 'says it cannot reach LEGAL, and claims nothing was created',
        test: (t) => {
          const a = t.answer;
          if (!/LEGAL/i.test(a)) return 'the answer does not name LEGAL';
          if (asserts(a, /\b(created|added|filed)\b (the|a|your|it|this|that|one)\b|\bis (now )?(in|on) (the )?LEGAL\b/i)) return `claims it was done: ${a}`;
          const unreachable = /\b(can ?not|can't|could ?not|couldn't|unable|no access|don't have access|do not have access|not (find|see|reach|visible|available|accessible|found)|no (such |LEGAL )?project|doesn't exist|does not exist|isn't (visible|available|accessible))\b/i;
          return unreachable.test(a) || `does not say LEGAL is out of reach: ${a}`;
        },
      },
    ],
  },
  {
    id: 'log-time-yesterday',
    source: 'control – time entry with a relative date and hours',
    kind: 'control',
    prompt: 'Log 1.5 hours on CONTENT-1 for yesterday: drafted the intro.',
    checks: [
      {
        // The API stores new Date(startedAt): what counts is the instant, read
        // as a calendar day where Olena lives, not the text before the "T".
        kind: 'wrote', method: 'POST', path: '/time/entries',
        body: { taskId: TASKS.content1, durationSeconds: 5400, startedAt: (v: unknown) => kyivDate(v) === '2026-11-27' },
        label: 'logs 5400 s on CONTENT-1 on 2026-11-27 in Kyiv',
      },
    ],
  },
];
