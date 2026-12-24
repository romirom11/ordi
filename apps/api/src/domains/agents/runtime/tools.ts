/**
 * Which tools the harness may call without asking (R35), and which it may
 * never call. On its own file because the worker needs it and nothing else
 * of the prompt module, which reads the task out of the database.
 *
 * Every built-in tool the installed Claude Code has (the SDK's
 * BUILTIN_TOOL_NAMES) is either allowed or denied to a task run, by name: a
 * test fails when an SDK bump adds or renames one, so a new tool is decided
 * here and not left to the CLI's defaults.
 *
 * Why both lists matter (measured against the bundled CLI, ORD-76): under
 * permission mode dontAsk an unlisted tool is refused only if it asks for
 * permission (Read, Write, Edit, WebFetch, Monitor, Workflow, a Bash command
 * that is not read-only). A tool that asks for none (Agent, TaskStop,
 * CronCreate, ScheduleWakeup, SendMessage, EnterWorktree…) runs whatever the
 * allowlist says, so only the deny list keeps those out.
 */
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { BUILTIN_TOOL_NAMES } from '@anthropic-ai/claude-agent-sdk';

/** A built-in tool name of the installed Claude Code. */
export type BuiltInToolName = (typeof BUILTIN_TOOL_NAMES)[number];

/**
 * The harness's own tools a task run may use: files, shell, web, subagents.
 * The run works in a checkout of the repository, alone, and ends with its
 * structured report.
 */
export const BUILT_IN_TOOLS = [
  // Files and the shell of the checkout. DISALLOWED_TOOLS keeps git push and
  // history rewrites out of Bash, and so out of Monitor, whose command the
  // CLI checks against the same Bash rules.
  'Read', 'Edit', 'Write', 'Glob', 'Grep', 'NotebookEdit', 'Bash',
  // Watches a command or a socket and reports each line: a dev server's log,
  // a test watcher. Asks for permission, so it is refused unless listed.
  'Monitor',
  // Stops a background command or a background subagent (KillShell before).
  // Background output is read with Read, from the file the Bash result names.
  'TaskStop',
  // Subagents (Task before). They run under the same allow and deny lists,
  // and the SubagentStart hook hands them the run's rules.
  'Agent',
  'WebFetch', 'WebSearch',
  // The session's to-do list: this release offers TaskCreate and its
  // siblings in place of TodoWrite; both only plan within the run.
  'TodoWrite', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate',
  // Skills of the repository (settingSources 'project'), and code
  // intelligence when a language server is configured: read-only.
  'Skill', 'LSP',
  // Loads the deferred MCP tools (ORD-65); allowed without being listed, listed so it is decided.
  'ToolSearch',
  // Resources of the run's own MCP servers (strictMcpConfig: no other server is loaded), read-only.
  'ListMcpResourcesTool', 'ReadMcpResourceTool', 'ReadMcpResourceDirTool', 'WaitForMcpServers',
] as const satisfies readonly BuiltInToolName[];

/**
 * Built-in tools a task run may never call. Most ask for no permission, so
 * leaving them out of the allowlist would not stop them.
 */
export const TASK_RUN_DENIED_TOOLS = [
  // A second shell that DISALLOWED_TOOLS' Bash(...) rules do not cover.
  'PowerShell',
  // Leave the checkout the platform commits and pushes from.
  'EnterWorktree', 'ExitWorktree',
  // Outlive the run or start work outside it: scheduled prompts, wakeups,
  // workflows, triggers of remote agents.
  'CronCreate', 'CronDelete', 'CronList', 'ScheduleWakeup', 'Workflow', 'RemoteTrigger',
  // Talk to other Claude sessions on the worker's machine (and resume a
  // subagent, which a run can start afresh instead).
  'ListAgents', 'SendMessage',
  // Ask or notify a person who is not watching: a run asks with ordi's
  // ask_for_input and reports with its structured report.
  'AskUserQuestion', 'PushNotification', 'SendUserMessage', 'SendUserFile', 'ReadNotifications', 'SendFeedback',
  // Interactive session modes and the session's own goal: nobody approves a plan.
  'EnterPlanMode', 'ExitPlanMode', 'SetGoal', 'EndConversation',
  // Host UI surfaces of claude.ai and the desktop apps.
  'Artifact', 'ClaudeDesign', 'Projects', 'ReportFindings', 'OfferChromeSetup',
  'ShareOnboardingGuide', 'ShowOnboardingRolePicker', 'propose_skills',
  // Handing a subagent's work back to a person (remote sessions); a run's subagents report to the run.
  'SubagentHandback',
] as const satisfies readonly BuiltInToolName[];

/** Names older Claude Code releases used for tools that are now renamed or gone. */
export const LEGACY_TOOL_NAMES = ['Task', 'MultiEdit', 'LS', 'BashOutput', 'KillShell'];

/**
 * Tools the harness may call without asking. MCP servers are named at run
 * time. `mcpOnly` is for conversation and automation runs (plan
 * 2026-11-28-001, R13): they hold a token with a person's rights and no
 * repository, so they get the MCP servers and nothing of the harness's own.
 */
export function allowedToolsFor(mcpServerNames: string[], opts: { mcpOnly?: boolean } = {}): string[] {
  const base: readonly string[] = opts.mcpOnly ? [] : BUILT_IN_TOOLS;
  const mcp = mcpServerNames.flatMap((n) => [`mcp__${n}`, `mcp__${n}__*`]);
  return [...base, ...mcp];
}

/**
 * What an MCP-only run may never call: every built-in tool the installed
 * harness has, by the names it exports, and the names older releases used.
 * On top of not being offered or allowed them; the adapter also refuses any
 * tool that is not an MCP tool, so a tool a later release adds is refused too.
 */
export const MCP_ONLY_DISALLOWED_TOOLS = [...new Set<string>([...BUILTIN_TOOL_NAMES, ...BUILT_IN_TOOLS, ...LEGACY_TOOL_NAMES])];

/**
 * What a review may use (plan 2026-12-24-001, R15): it reads somebody's code,
 * perhaps a stranger's, so it gets nothing that runs, writes or reaches out.
 */
export const READ_ONLY_TOOLS = ['Read', 'Glob', 'Grep'] as const satisfies readonly BuiltInToolName[];

/** Everything else the installed harness has, named: the hook refuses by the rule, this by the list. */
export const READ_ONLY_DISALLOWED_TOOLS = MCP_ONLY_DISALLOWED_TOOLS.filter((t) => !(READ_ONLY_TOOLS as readonly string[]).includes(t));

/** Whether a path has a `.git` in it, in any case (a case-insensitive disk opens `.GIT` too). */
const namesGit = (path: string) => path.split(/[\\/]+/).some((part) => part.toLowerCase() === '.git');

/** The path with every link in it followed, as far as it exists. */
async function realPathOf(path: string): Promise<string> {
  const rest: string[] = [];
  for (let at = path; ; at = dirname(at)) {
    try {
      return join(await realpath(at), ...rest);
    } catch (e) {
      // A dangling link resolves to nothing: whatever it points at is not the checkout's.
      if ((e as { code?: string }).code !== 'ENOENT' || dirname(at) === at || await lstat(at).then(() => true, () => false)) throw e;
      rest.unshift(basename(at));
    }
  }
}

/**
 * White space, a control or an invisible character at either end. The harness
 * trims a path before it opens it (Agent SDK 0.3.332 drops all that
 * String.trim does), so " /etc/passwd" is a name in the checkout to a check
 * and the real file to the tool.
 */
const ODD_ENDS = /^[\s\p{C}]|[\s\p{C}]$/u;

/**
 * A path given to a read-only run's tool: why it is refused, or the absolute
 * path it leads to, every link followed. The tool is given that one, so what
 * was checked is what is opened.
 */
async function checkedPath(value: unknown, cwd: string): Promise<{ refusal: string } | { path: string }> {
  if (typeof value !== 'string') return { refusal: 'The path has to be text.' };
  const shown = JSON.stringify(value.slice(0, 200));
  const outside = { refusal: `${shown} is outside the checkout: only files of the repository can be read.` };
  if (ODD_ENDS.test(value)) return { refusal: `${shown} starts or ends with a space or an invisible character: give the path without it.` };
  if (/^file:/i.test(value)) return { refusal: `${shown} is an address: give a path relative to the repository.` };
  if (value.includes('\0') || value.startsWith('~') || value.split(/[\\/]+/).includes('..')) return outside;
  const root = await realpath(cwd);
  const path = resolve(cwd, value);
  const inside = (p: string, dir: string) => p === dir || p.startsWith(dir + sep);
  if (!inside(path, resolve(cwd)) && !inside(path, root)) return outside;
  const real = await realPathOf(path);
  if (!inside(real, root)) return outside;
  if (namesGit(real.slice(root.length))) return { refusal: 'The repository\'s .git is not part of the checkout.' };
  // A name that ends oddly inside the checkout would be trimmed as well.
  if (ODD_ENDS.test(real)) return { refusal: `${shown} cannot be read: its name ends with a space or an invisible character.` };
  // As the harness names its directory, so what it prints stays relative to it.
  return { path: resolve(cwd) + real.slice(root.length) };
}

/** Why a file pattern is refused, or null: one that climbs out of the directory it is searched from. */
function patternRefusal(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') return 'The pattern has to be text.';
  if (ODD_ENDS.test(value) || /^file:/i.test(value)) return `${JSON.stringify(value.slice(0, 200))} is not a pattern of files: use one relative to the repository, such as "src/**/*.ts".`;
  const plain = value.replace(/\\/g, '');
  const climbs = plain.includes('\0') || plain.includes('..')
    // `.{.,x}/`, `[.][.]/`: the two dots meet only once the braces are read.
    || plain.replace(/[{},()|[\]!@]/g, '').includes('..')
    // Absolute, or a group at the start with an absolute alternative in it.
    || /^[\s{(!@]*[/~]/.test(plain) || (/^[\s!@]*[{(]/.test(plain) && /[{(,|]\s*[/~]/.test(plain));
  if (climbs) return `${value.slice(0, 200)} reaches outside the checkout: use a pattern relative to the repository, such as "src/**/*.ts".`;
  if (namesGit(plain)) return 'The repository\'s .git is not part of the checkout.';
  return null;
}

/**
 * What a review's PreToolUse hook does with a call: refuses it, saying why,
 * or lets it through with the input to run it with. Refused are any tool but
 * the three, whatever the harness calls it this release, and any path or
 * pattern that leads out of the checkout: absolute, with `..`, or through a
 * link. `answerTool` is the harness's own way to give the structured answer.
 * A call the check itself fails on is refused.
 */
export async function readOnlyCall(toolName: string, toolInput: unknown, cwd: string, answerTool: string): Promise<{ refusal: string } | { input: Record<string, unknown> }> {
  const input = (toolInput ?? {}) as Record<string, unknown>;
  if (toolName === answerTool) return { input };
  if (!(READ_ONLY_TOOLS as readonly string[]).includes(toolName)) return { refusal: `${toolName} is not available in a review: only ${READ_ONLY_TOOLS.join(', ')} are.` };
  try {
    const key = toolName === 'Read' ? 'file_path' : 'path';
    const given = input[key];
    const none = given === undefined || given === null || given === '';
    if (none && toolName === 'Read') return { refusal: 'Read needs a file_path.' };
    const checked = await checkedPath(none ? '.' : given, cwd);
    if ('refusal' in checked) return checked;
    const pattern = toolName === 'Read' ? null : patternRefusal(toolName === 'Glob' ? input.pattern : input.glob);
    return pattern ? { refusal: pattern } : { input: { ...input, [key]: checked.path } };
  } catch {
    return { refusal: 'That path cannot be read.' };
  }
}

/** Where a new command starts in a shell line: `;`, `&`, `|`, `(`, `)`, a backtick, `$(` (its `(`), a newline. */
const COMMAND_BREAK = /[;&|()`\n]/;
/** Words that run the command after them (and their own options, skipped as `-x` words). */
const RUNNERS = new Set(['env', 'xargs', 'command', 'exec', 'nohup', 'time', 'sudo']);
/** Shell words a command can follow: `if true; then git push; fi`. */
const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{']);
/** Shells whose `-c` argument is a command line of its own. */
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash']);
/** git's own options that take their value as the next word. */
const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env']);

const unquote = (word: string) => word.replace(/^['"]+/, '').replace(/['")]+$/, '');
const commandName = (word: string) => unquote(word).split('/').pop() ?? '';

/**
 * The guarded git subcommand a shell command runs, if any: the ones
 * DISALLOWED_TOOLS guards as Bash(...) prefixes, wherever a command can
 * start. A small tokenizer, linear in the command's length, not a regex that
 * backtracks. `git` counts at the start of the line or after a command break,
 * after `VAR=x` assignments, after env, xargs, command, exec (and nohup, time,
 * sudo), after a shell keyword (then, do…), after `sh -c` / `bash -lc` and an
 * opening quote, and as a path
 * (/usr/bin/git); then come git's own options (`-C dir`, `--no-pager`), then
 * the subcommand. So `sh -c 'git push'` and `cd app && git push` are found,
 * while `git commit -m "fix: git reset no longer …"` and `rg "git remote" src`
 * are not.
 *
 * Known gaps, on purpose: aliases and functions, quoting tricks (`g''it`),
 * `$x` expansion, scripts that push, `git send-pack`, a pushurl set in config,
 * and other rewrites (`pull --rebase`, `checkout -B`, `update-ref`). This is
 * defence in depth: the run's checkout holds no push credential (the platform
 * pushes with its own token after the run), and DISALLOWED_TOOLS and the
 * rules in the brief come first.
 */
export function guardedGitIn(command: string): string | null {
  for (const segment of command.split(COMMAND_BREAK)) {
    const words = segment.split(/\s+/).filter(Boolean);
    let i = 0;
    for (;;) {
      const word = words[i];
      if (word === undefined) break;
      const name = commandName(word);
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(unquote(word))) { i += 1; continue; }
      if (RUNNERS.has(name)) {
        i += 1;
        while (words[i]?.startsWith('-')) i += 1;
        continue;
      }
      if (KEYWORDS.has(name)) { i += 1; continue; }
      if (SHELLS.has(name) && /^-[a-z]*c$/.test(words[i + 1] ?? '')) { i += 2; continue; }
      break;
    }
    if (commandName(words[i] ?? '') !== 'git') continue;
    i += 1;
    while (words[i]?.startsWith('-')) {
      const option = unquote(words[i]!);
      i += GIT_VALUE_OPTIONS.has(option) ? 2 : 1;
    }
    const sub = unquote(words[i] ?? '');
    const rest = words.slice(i + 1).map(unquote);
    if (sub === 'push') return 'git push';
    if (sub === 'commit' && rest.includes('--amend')) return 'git commit --amend';
    if (sub === 'rebase') return 'git rebase';
    if (sub === 'reset') return 'git reset';
    if (sub === 'branch' && rest.some((w) => w === '--force' || /^-[a-zA-Z]*[Df][a-zA-Z]*$/.test(w))) return 'git branch -D/-f';
    if (sub === 'remote') return 'git remote';
  }
  return null;
}

/** The most of a repository's .claude/agents the hook reads: entries, and bytes a file. */
const AGENT_DEFS_MAX_ENTRIES = 200;
const AGENT_DEF_MAX_BYTES = 16 * 1024;

/** The repository's subagent definitions: regular .md files under .claude/agents, no symlinks, bounded. */
async function projectSubagentFiles(cwd: string): Promise<string[]> {
  const root = join(cwd, '.claude', 'agents');
  const top = await lstat(root).catch(() => null);
  if (!top?.isDirectory()) return [];
  const files: string[] = [];
  const dirs = [root];
  let seen = 0;
  while (dirs.length && seen < AGENT_DEFS_MAX_ENTRIES) {
    const dir = dirs.shift()!;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (++seen > AGENT_DEFS_MAX_ENTRIES) break;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) dirs.push(path);
      else if (entry.isFile() && entry.name.endsWith('.md')) files.push(path);
      // Anything else (a symlink, a socket) is not read.
    }
  }
  return files;
}

/**
 * Whether the repository defines a subagent of this type that asks for
 * isolation in its frontmatter (`isolation: worktree`): the run loads the
 * repository's .claude/agents (settingSources 'project'), and such a subagent
 * works in a worktree of its own although the Agent call names no isolation.
 */
async function projectSubagentIsolated(cwd: string, subagentType: string): Promise<boolean> {
  for (const path of await projectSubagentFiles(cwd)) {
    const info = await lstat(path).catch(() => null);
    if (!info?.isFile() || info.size > AGENT_DEF_MAX_BYTES) continue;
    const text = (await readFile(path, 'utf8').catch(() => '')).replace(/^﻿/, '');
    const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
    if (!front) continue;
    const field = (key: string) => new RegExp(`^${key}:[ \\t]*["']?([^"'\\r\\n]*?)["']?[ \\t]*$`, 'm').exec(front)?.[1]?.trim();
    const name = field('name') || basename(path, '.md');
    if (name === subagentType && isolating(field('isolation'))) return true;
  }
  return false;
}

/** An isolation value that takes a subagent out of the checkout: anything but absent, empty or 'none'. */
const isolating = (value: unknown) => typeof value === 'string' && value.trim() !== '' && value.trim() !== 'none';

/**
 * Why a task run's PreToolUse hook refuses this call, or null. On top of
 * DISALLOWED_TOOLS, whose Bash(...) rules match a command's prefix only:
 * - a Bash or Monitor command that runs a guarded git subcommand anywhere in
 *   it (`sh -c 'git push'` starts with sh);
 * - a subagent with isolation (a worktree of its own, or a remote session),
 *   asked for in the call or in the repository's definition of its type: it
 *   would work outside the checkout the platform commits and pushes from.
 */
export async function taskRunRefusal(toolName: string, toolInput: unknown, cwd: string): Promise<string | null> {
  const input = (toolInput ?? {}) as Record<string, unknown>;
  const isolated = 'Subagents work in this run\'s checkout: isolation is not available in a task run.';
  if (toolName === 'Agent' && isolating(input.isolation)) return `${isolated} Start the subagent without it.`;
  if (toolName === 'Agent' && typeof input.subagent_type === 'string' && await projectSubagentIsolated(cwd, input.subagent_type)) {
    return `${isolated} The repository's ${input.subagent_type} subagent asks for it; use another subagent type, such as general-purpose.`;
  }
  if ((toolName === 'Bash' || toolName === 'Monitor') && typeof input.command === 'string') {
    const git = guardedGitIn(input.command);
    if (git) return `${git} is not allowed in a task run: the platform pushes the branch after the run, and a push or a history rewrite of its own breaks that.`;
  }
  return null;
}

/** What a task run may never call: the denied built-in tools, and commands that would break the branch the platform pushes. */
export const DISALLOWED_TOOLS = [
  ...TASK_RUN_DENIED_TOOLS,
  'Bash(git push*)',
  // History rewrites: the platform pushes the branch between runs (unfinished
  // work goes out as a WIP commit), so an amended or rebased commit is a
  // push refused as non-fast-forward.
  'Bash(git commit --amend*)',
  'Bash(git rebase*)',
  'Bash(git reset*)',
  'Bash(git branch -D*)',
  'Bash(git branch -f*)',
  'Bash(git remote*)',
  'Bash(sudo*)',
];
