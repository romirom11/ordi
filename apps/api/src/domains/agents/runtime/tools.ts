/**
 * Which tools the harness may call without asking (R35), and which it may
 * never call. On its own file because the worker needs it and nothing else
 * of the prompt module, which reads the task out of the database.
 */
import { BUILTIN_TOOL_NAMES } from '@anthropic-ai/claude-agent-sdk';

/** The harness's own tools a task run may use: files, shell, web, subagents. */
export const BUILT_IN_TOOLS = ['Read', 'Edit', 'Write', 'MultiEdit', 'Glob', 'Grep', 'LS', 'Bash', 'BashOutput', 'KillShell', 'WebFetch', 'WebSearch', 'TodoWrite', 'Task', 'NotebookEdit', 'Skill'];

/**
 * Tools the harness may call without asking. MCP servers are named at run
 * time. `mcpOnly` is for conversation and automation runs (plan
 * 2026-11-28-001, R13): they hold a token with a person's rights and no
 * repository, so they get the MCP servers and nothing of the harness's own.
 */
export function allowedToolsFor(mcpServerNames: string[], opts: { mcpOnly?: boolean } = {}): string[] {
  // dontAsk denies anything not listed: background Bash needs BashOutput/KillShell to be usable at all.
  const base = opts.mcpOnly ? [] : BUILT_IN_TOOLS;
  const mcp = mcpServerNames.flatMap((n) => [`mcp__${n}`, `mcp__${n}__*`]);
  return [...base, ...mcp];
}

/**
 * What an MCP-only run may never call: every built-in tool the installed
 * harness has, by the names it exports, and the names older releases used.
 * On top of not being offered or allowed them; the adapter also refuses any
 * tool that is not an MCP tool, so a tool a later release adds is refused too.
 */
export const MCP_ONLY_DISALLOWED_TOOLS = [...new Set([...BUILTIN_TOOL_NAMES, ...BUILT_IN_TOOLS])];

export const DISALLOWED_TOOLS = [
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
