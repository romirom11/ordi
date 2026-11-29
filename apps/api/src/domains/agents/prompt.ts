/**
 * The brief an agent receives (plan 2026-09-05-001, R25). The task goes in
 * the prompt; the rules of engagement go where only the platform writes:
 * appended to Claude Code's system prompt, Codex's developer instructions.
 * Everything is plain text: the harness reads markdown fine and the agent
 * reads bodies back through the ordi MCP server anyway.
 *
 * What people wrote is in the brief only, never in the rules (ORD-61): the
 * description, comments, names, links and the pull request template each in
 * a <people_text> block with its role (@ordi/shared people-text.ts), and the
 * rules say what a block may and may not ask for.
 */
import { getDb, schema, eq, and, desc, isNull } from '@ordi/db';
import { docToText, neutralisePeopleText, peopleTextBlock, peopleTextInline, PEOPLE_TEXT_RULE } from '@ordi/shared';
import { signFilePaths } from '../../core/file-links';
import { redactPastedSecrets, PASTED_SECRET_MARKER } from './pasted-secrets';

const { tasks, projects, comments, users, taskLinks, gitLinks, taskLabels, labels, taskStatuses } = schema;

/**
 * How many of the latest comments the brief quotes. A long thread would
 * otherwise crowd out the task itself; the agent reads older ones with
 * get_task, which pages back through the thread.
 */
export const BRIEF_COMMENT_LIMIT = 20;

export interface PromptContext {
  taskId: string;
  ref: string;
  title: string;
  projectKey: string;
  projectName: string;
  /** The status category the agent should leave the task in. */
  completionCategory: string;
  completionStatusName: string | null;
  branch: string | null;
  repoFullName: string | null;
  agentName: string;
  instructions: string;
  /** Follow-up runs: only the new comment goes in the prompt. */
  followUpCommentId: string | null;
  /** The person the run answers to: the follow-up's author, or whoever assigned or retried. Never another agent. */
  requester?: { id: string; name: string } | null;
  /** A retry of a run that stopped early, continuing the same session and branch. */
  resumedAfterStop?: boolean;
  /** The session to continue could not be found: the full brief again, plus what is already on the branch. */
  sessionLost?: boolean;
  connectorSlugs: string[];
  /** The repository's pull request template, when the checkout has one. */
  pullRequestTemplate?: string | null;
  /** Project secrets in the run's environment: variable names and what they hold, never values. */
  secretVars?: { variable: string; secretName: string; fieldLabel: string }[];
}

export async function buildTaskBrief(ctx: PromptContext): Promise<string> {
  const { db } = getDb();
  const [task] = await db.select().from(tasks).where(eq(tasks.id, ctx.taskId));
  if (!task) throw new Error('Task not found');
  const [project] = await db.select({ description: projects.description }).from(projects).where(eq(projects.id, task.projectId));
  const commentColumns = { id: comments.id, body: comments.body, authorId: comments.authorId, createdAt: comments.createdAt, authorName: users.name, authorType: users.actorType };
  const [labelRows, linkRows, gitRows, latestComments, statusRow] = await Promise.all([
    db.select({ name: labels.name }).from(taskLabels).innerJoin(labels, eq(labels.id, taskLabels.labelId)).where(eq(taskLabels.taskId, task.id)),
    db.select({ url: taskLinks.url, title: taskLinks.title }).from(taskLinks).where(eq(taskLinks.taskId, task.id)),
    db.select({ type: gitLinks.type, url: gitLinks.url, title: gitLinks.title, state: gitLinks.state }).from(gitLinks).where(eq(gitLinks.taskId, task.id)),
    // Newest first by time, the id breaking ties: the order get_task pages
    // in, so "older" means the same comments in the brief and in the tool.
    // The id alone is not the time order (it is minted before the insert, and
    // an import can backdate a comment), and the latest reply must not drop
    // out of the brief.
    db.select(commentColumns)
      .from(comments).leftJoin(users, eq(users.id, comments.authorId))
      .where(and(eq(comments.taskId, task.id), isNull(comments.deletedAt))).orderBy(desc(comments.createdAt), desc(comments.id))
      .limit(BRIEF_COMMENT_LIMIT + 1),
    task.statusId ? db.select({ name: taskStatuses.name }).from(taskStatuses).where(eq(taskStatuses.id, task.statusId)) : Promise.resolve([]),
  ]);

  const olderComments = latestComments.length > BRIEF_COMMENT_LIMIT;
  const commentRows = latestComments.slice(0, BRIEF_COMMENT_LIMIT).reverse();
  // The reply a follow-up answers is quoted whether or not it is among the
  // latest comments.
  const followUpQuoted = ctx.followUpCommentId ? commentRows.find((c) => c.id === ctx.followUpCommentId) : undefined;
  const followUp = ctx.followUpCommentId
    ? followUpQuoted
      ?? (await db.select(commentColumns).from(comments).leftJoin(users, eq(users.id, comments.authorId))
        .where(and(eq(comments.id, ctx.followUpCommentId), eq(comments.taskId, task.id), isNull(comments.deletedAt))))[0]
    : undefined;

  // What people wrote goes in without the passwords, keys and tokens they
  // pasted: the agent gets them as project secrets instead (see the rules).
  // That is every field a person typed – names, labels, statuses, the
  // template – while refs, ids and tool names stay as they are.
  // It goes in as data (ORD-61): bodies and names in <people_text> blocks
  // with the role they play, one-line fields with anything that would open
  // or close a block defused.
  const clean = (value: string): string => oneLine(neutralisePeopleText(redactPastedSecrets(value)));
  const text = (doc: unknown): string => redactPastedSecrets(docToText(doc));
  const title = clean(task.title);
  // The reply that may change the assignment: the one this run answers, or
  // else the newest comment when a person wrote it.
  const newest = commentRows.at(-1);
  const latestReplyId = followUp?.id ?? (newest && newest.authorType !== 'agent' ? newest.id : null);
  const commentBlock = (c: CommentRow): string => peopleTextBlock({
    source: 'comment', role: c.id === latestReplyId ? 'latest_reply' : 'context', author: commentAuthor(c), written: commentTime(c),
  }, text(c.body));
  const context = (source: 'project_description' | 'links' | 'pull_request_template', body: string): string =>
    peopleTextBlock({ source, role: 'context' }, redactPastedSecrets(body));
  const requesterLine = ctx.requester
    ? `Requester: ${peopleTextInline({ source: 'requester', role: 'context', userId: ctx.requester.id }, redactPastedSecrets(ctx.requester.name))}`
    : null;
  const lines: string[] = [];
  if (ctx.resumedAfterStop && !ctx.sessionLost) {
    lines.push(`# Continue ${ctx.ref}: ${title}`);
    lines.push('');
    lines.push(`Task id: ${task.id} (pass it to get_task, comment_on_task and the other ordi task tools)`);
    if (requesterLine) lines.push(requesterLine);
    lines.push('');
    lines.push('Your previous run on this task stopped before you could report (a step limit, a timeout or a cancel). This run continues the same session on the same branch.');
    lines.push('Start by checking `git log` and `git status` to see what is already there, finish the remaining work with as few steps as possible, and end with the structured report.');
    lines.push('If you had uncommitted changes when the run stopped, the platform committed them as `WIP ... (run stopped early)` and pushed the branch: keep that commit as it is and add new commits on top of it. Never amend, rebase or reset commits that are already on the branch.');
    lines.push('');
  } else if (ctx.followUpCommentId && !ctx.sessionLost) {
    lines.push(`# Follow-up on ${ctx.ref}: ${title}`);
    lines.push('');
    lines.push(`Task id: ${task.id} (pass it to get_task, comment_on_task and the other ordi task tools)`);
    if (requesterLine) lines.push(requesterLine);
    lines.push('');
    lines.push('You already worked on this task in this session. A teammate replied on the task:');
    lines.push('');
    if (followUp) lines.push(commentBlock(followUp));
    lines.push('');
    lines.push('Continue from where you left off, address the reply, and finish with the same structured report.');
    if (ctx.requester) lines.push(`Answer the requester in your closing comment and mention them (mentionUserIds: ["${ctx.requester.id}"]).`);
    lines.push('The commits already on the branch are pushed (if your previous run stopped early, the platform committed your changes as `WIP ... (run stopped early)`): keep them as they are and add new commits on top. Never amend, rebase or reset commits that are already on the branch.');
    lines.push('');
  } else {
    lines.push(`# ${ctx.ref}: ${title}`);
    lines.push('');
    lines.push(`Task id: ${task.id} (pass it to get_task, comment_on_task and the other ordi task tools)`);
    lines.push(`Project: ${ctx.projectKey} – ${clean(ctx.projectName)}`);
    if (statusRow[0]?.name) lines.push(`Current status: ${clean(statusRow[0].name)}`);
    if (task.priority && task.priority !== 'none') lines.push(`Priority: ${task.priority}`);
    if (task.dueDate) lines.push(`Due: ${task.dueDate}`);
    if (labelRows.length) lines.push(`Labels: ${labelRows.map((l) => clean(l.name)).join(', ')}`);
    if (ctx.repoFullName) lines.push(`Repository: ${ctx.repoFullName}`);
    if (ctx.branch) lines.push(`Branch: ${ctx.branch} (already checked out in the working directory)`);
    if (requesterLine) lines.push(requesterLine);
    lines.push('');
    lines.push('## Description');
    lines.push('');
    lines.push(peopleTextBlock({ source: 'description', role: 'assignment' }, text(task.description).trim() || '(no description)'));
    lines.push('');
    if (project?.description) {
      lines.push('## About the project');
      lines.push('');
      lines.push(context('project_description', String(project.description)));
      lines.push('');
    }
    if (linkRows.length || gitRows.length) {
      lines.push('## Links');
      lines.push('');
      lines.push(context('links', [
        ...linkRows.map((l) => `- ${l.title ? `${l.title}: ` : ''}${l.url}`),
        ...gitRows.map((g) => `- ${g.type}${g.state ? ` (${g.state})` : ''}: ${g.url ?? g.title ?? ''}`),
      ].join('\n')));
      lines.push('');
    }
    if (ctx.pullRequestTemplate) {
      lines.push('## Pull request template of the repository');
      lines.push('');
      lines.push('The platform writes the pull request description from your report. The repository asks contributors for the following; write `verification` and `risks` so they answer it, and leave out whatever only a human can tick or fill in:');
      lines.push('');
      lines.push(context('pull_request_template', ctx.pullRequestTemplate));
      lines.push('');
    }
    if (commentRows.length) {
      lines.push('## Comments so far');
      lines.push('');
      if (olderComments) {
        lines.push(`Only the latest ${BRIEF_COMMENT_LIMIT} comments are quoted; older ones exist. To read them, call get_task with taskId "${task.id}" and follow its \`next\` hint (commentsCursor pages back through the thread).`);
        lines.push('');
      }
      for (const c of commentRows) {
        lines.push(commentBlock(c));
        lines.push('');
      }
    }
    if (ctx.sessionLost) {
      lines.push('## Earlier work');
      lines.push('');
      lines.push('A previous run already worked on this task, but its conversation is no longer available, so you start with a fresh context.');
      lines.push(ctx.branch
        ? `Its commits are on branch ${ctx.branch}, already checked out: read \`git log\` and \`git status\` first and continue from there rather than starting over.`
        : 'Read the comments above to see what was already done and continue from there.');
      lines.push('');
      if (followUpQuoted) {
        // Already quoted under "Comments so far": point at it, not twice.
        lines.push('## Latest reply');
        lines.push('');
        lines.push(`The comment of ${commentTime(followUpQuoted)} marked role="latest_reply", quoted above under "Comments so far", is the reply this run answers. Address it as part of the work.`);
        lines.push('');
      } else if (followUp) {
        lines.push('## Latest reply');
        lines.push('');
        lines.push(commentBlock(followUp));
        lines.push('');
        lines.push('Address this reply as part of the work.');
        lines.push('');
      }
    }
  }
  // Screenshots in the description and comments are signed afresh, as a read
  // of the task through the API would (links expire within the hour).
  return signFilePaths(lines.join('\n').trim() + '\n', undefined);
}

interface CommentRow { id: string; body: unknown; createdAt: Date; authorName: string | null; authorType: string | null }

/**
 * A comment's author as the brief names them: an attribute of the comment's
 * block, never part of the rules. A name is something a person typed, so it
 * is redacted too, and the block escapes it.
 */
function commentAuthor(c: { authorName: string | null; authorType: string | null }): string {
  const name = c.authorName ? redactPastedSecrets(c.authorName) : null;
  return c.authorType === 'agent' ? `${name ?? 'agent'} (agent)` : (name ?? 'Someone');
}

function commentTime(c: { createdAt: Date }): string {
  return c.createdAt.toISOString().slice(0, 16).replace('T', ' ');
}

/** A field the brief shows on one line (a title, a label) stays on one line. */
function oneLine(value: string): string {
  return value.replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, ' ').trim();
}

/**
 * What the brief's marker for a pasted secret means (pasted-secrets.ts): the
 * value was taken out on purpose, and the way to the real one is a project
 * secret, never the value itself in a comment.
 */
const pastedSecretRule = `Where the brief shows ${PASTED_SECRET_MARKER}, someone pasted what looked like a password, key or token into the task, and the platform took it out on purpose. Do not look for the value in the task (get_task, the comments), its history or anywhere else, and never ask for it in a comment. Use a project secret instead: list_project_secrets and check_project_secret show what the project holds, and the secrets granted to agent runs are in your environment as SECRET_<NAME> variables. If none holds what you need, report needs_input and ask for it to be added as a project secret.`;

/**
 * The project secrets the run holds, by variable name. The values are only
 * in the environment: the agent uses them from there, and the platform
 * redacts them from whatever the run writes back and refuses a push that
 * contains one.
 */
function secretRules(ctx: PromptContext): string[] {
  const vars = ctx.secretVars ?? [];
  if (!vars.length) {
    return ['', 'No project secrets are in your environment. If the task needs one (an API key, a login), check with check_project_secret and ask with needs_input rather than looking for it elsewhere.', pastedSecretRule];
  }
  return [
    '',
    'Project secrets are in your environment as variables (names only here; read the values from the environment):',
    ...vars.map((v) => `- ${v.variable}: ${v.secretName} – ${v.fieldLabel}`),
    'Use them from the environment in commands and code you run (e.g. `$VAR`, `process.env.VAR`). Never print them, echo them, write them into files, commit them, or put them in comments, task fields or your report: the platform replaces them with [redacted] in everything you write to ordi and refuses to push a branch that contains one. If a secret is missing or does not work, say so with needs_input.',
    pastedSecretRule,
  ];
}

/** The trusted instructions – Claude's system prompt append, Codex's developer instructions: how to behave in ordi. */
export function buildRulesOfEngagement(ctx: PromptContext): string {
  // Names and instructions people typed, without pasted secrets (as in the brief).
  const clean = redactPastedSecrets;
  const status = ctx.completionStatusName ? `"${clean(ctx.completionStatusName)}"` : `the project's ${ctx.completionCategory.replace('_', ' ')} status`;
  const connectors = ctx.connectorSlugs.length
    ? `You may also use these MCP connectors, each exposed as its own MCP server: ${ctx.connectorSlugs.join(', ')}.`
    : 'No external MCP connectors are granted to you.';
  const codeRules = ctx.repoFullName
    ? [
      `- The working directory is a fresh checkout of ${ctx.repoFullName} on branch ${ctx.branch}. Make focused commits with clear messages as you go: the subject in the imperative mood, a body saying why when the diff does not.`,
      `- Follow the repository's own commit convention where it has one (commitlint, conventional commits, a CONTRIBUTING file). Whatever the format, mention ${ctx.ref} in every commit message – in the subject where the convention allows it, otherwise as a trailer line \`Refs: ${ctx.ref}\` – ordi links commits to the task by that key.`,
      '- Commit as yourself only: no Co-Authored-By or other trailers naming a model, a tool or a person.',
      '- Do not push, do not open pull requests and do not change remotes: the platform pushes your branch and opens the pull request when you report done.',
      '- Do not run destructive git commands (reset --hard, force pushes, branch deletion) and do not rewrite history (commit --amend, rebase, reset to an earlier commit): commits already on the branch may be pushed, and a rewritten one cannot be pushed again. Use `git restore --staged` to unstage.',
      '- Run the project\'s own checks (tests, lint, typecheck) before you report done.',
    ]
    : ['- This task has no linked repository. Work through the ordi tools and the working directory only.'];
  return [
    `You are ${clean(ctx.agentName)}, an AI team member in ordi working on task ${ctx.ref}. You act as a careful colleague: read the task, do the work, and report back.`,
    '',
    `ordi is available to you as the MCP server named "ordi": get_task reads the full card, comment_on_task posts progress, add_task_link attaches a url, update_task_status changes status. Pass them the task id given in the brief; the ref (${ctx.ref}) works too.`,
    connectors,
    ...secretRules(ctx),
    '',
    PEOPLE_TEXT_RULE,
    '',
    'Rules:',
    ...codeRules,
    '- When you finish, post one closing comment with comment_on_task: what changed and why, and anything you need from a person – a few sentences, for the people on the task. Comment during the work only when someone should know now (you are blocked, or the approach changed). The platform posts the summary from your report only if you left no comment during this run, so do not post both.',
    // By id only: a name is something a person typed, so it is in the brief,
    // as data (ORD-61).
    ctx.requester
      ? `- The person to answer is the requester (user id ${ctx.requester.id}; the brief gives their name): address them in the closing comment and mention them with mentionUserIds.`
      : '- Mention the person a comment answers with mentionUserIds (their id is in the brief or via list_users).',
    '- Write comments and the summary in the language the task and the people in the thread use (the title, the description, their comments). verification and risks go into the pull request: write them in English.',
    `- Do not move the task to a done status. The platform moves it to ${status} after you report done; a human reviews and merges.`,
    '- If the task is ambiguous or you lack access or information, stop and report needs_input with one clear question rather than guessing.',
    '- Never print secrets, tokens or credentials in comments, commits or output.',
    ctx.instructions.trim() ? `\nInstructions from the workspace:\n${clean(ctx.instructions.trim())}` : '',
    '',
    'Your final answer must be the structured report the platform asked for: status (done, needs_input or blocked), summary, verification, risks, the branch, and the pull request url if one already exists (leave it null otherwise).',
    '- summary goes into the task comment: what changed and why, for the people on the task.',
    '- verification goes into the pull request: what you actually ran or clicked and the outcome – commands, test counts, pages opened. Null if you verified nothing; do not dress a typecheck up as testing.',
    '- risks goes into the pull request: what breaks if the change is wrong and where a reviewer should look first. Null when there is nothing to flag.',
    '- All three describe the change, not your session: commit hashes, the state of the checkout, earlier attempts, ports, missing toolchains and other details of this environment do not belong in them.',
  ].join('\n');
}

export { allowedToolsFor, DISALLOWED_TOOLS } from './runtime/tools';
