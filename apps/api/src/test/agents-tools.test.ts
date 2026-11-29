/**
 * The task run's built-in tools against the names the installed Agent SDK
 * exports (ORD-76). An SDK bump that adds, renames or drops a tool fails here,
 * so it is decided in runtime/tools.ts instead of left to the CLI's defaults:
 * under dontAsk a tool that asks for no permission runs unless denied.
 */
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BUILTIN_TOOL_NAMES } from '@anthropic-ai/claude-agent-sdk';
import {
  allowedToolsFor, BUILT_IN_TOOLS, DISALLOWED_TOOLS, guardedGitIn, LEGACY_TOOL_NAMES, MCP_ONLY_DISALLOWED_TOOLS, TASK_RUN_DENIED_TOOLS, taskRunRefusal,
} from '../domains/agents/runtime/tools';

const sdk: readonly string[] = BUILTIN_TOOL_NAMES;
const allowed: readonly string[] = BUILT_IN_TOOLS;
const denied: readonly string[] = TASK_RUN_DENIED_TOOLS;

describe('task run built-in tools', () => {
  it('names only tools the installed Claude Code has', () => {
    expect(allowed.filter((t) => !sdk.includes(t))).toEqual([]);
    expect(denied.filter((t) => !sdk.includes(t))).toEqual([]);
  });

  it('decides every tool the installed Claude Code has, once: allowed or denied', () => {
    expect([...allowed, ...denied].sort()).toEqual([...sdk].sort());
    expect(allowed.filter((t) => denied.includes(t))).toEqual([]);
  });

  it('allows subagents, background commands and the file and shell tools, by their current names', () => {
    expect(allowed).toEqual(expect.arrayContaining(['Agent', 'TaskStop', 'Monitor', 'Bash', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'WebFetch', 'WebSearch', 'Skill']));
    // The old names are gone from the allowlist: the CLI still reads Task and KillShell as aliases, BashOutput, LS and MultiEdit not at all.
    expect(allowed.filter((t) => LEGACY_TOOL_NAMES.includes(t))).toEqual([]);
    expect(LEGACY_TOOL_NAMES.filter((t) => sdk.includes(t))).toEqual([]);
  });

  it('denies a task run the session, scheduling, messaging and UI tools, and keeps the git guards', () => {
    expect(DISALLOWED_TOOLS).toEqual(expect.arrayContaining([
      'PowerShell', 'Workflow', 'CronCreate', 'CronDelete', 'CronList', 'ScheduleWakeup', 'RemoteTrigger', 'PushNotification',
      'SendUserMessage', 'AskUserQuestion', 'EnterWorktree', 'ExitWorktree', 'EnterPlanMode', 'ExitPlanMode', 'Artifact', 'Projects',
      'SendMessage', 'ListAgents', 'ShareOnboardingGuide', 'ShowOnboardingRolePicker',
    ]));
    expect(DISALLOWED_TOOLS).toEqual(expect.arrayContaining(['Bash(git push*)', 'Bash(git rebase*)', 'Bash(git reset*)', 'Bash(sudo*)']));
    expect(DISALLOWED_TOOLS.filter((t) => allowed.includes(t))).toEqual([]);
  });

  it('a task run allows its built-in tools and its MCP servers; an MCP-only run only its MCP servers', () => {
    expect(allowedToolsFor(['ordi'])).toEqual([...BUILT_IN_TOOLS, 'mcp__ordi', 'mcp__ordi__*']);
    expect(allowedToolsFor(['ordi', 'github'], { mcpOnly: true })).toEqual(['mcp__ordi', 'mcp__ordi__*', 'mcp__github', 'mcp__github__*']);
  });

  it('an MCP-only run denies every built-in tool, a task run\'s included, and the old names', () => {
    for (const t of [...sdk, ...allowed, ...LEGACY_TOOL_NAMES]) expect(MCP_ONLY_DISALLOWED_TOOLS, t).toContain(t);
    expect(MCP_ONLY_DISALLOWED_TOOLS.filter((t) => t.startsWith('mcp__'))).toEqual([]);
  });

  it('refuses a guarded git subcommand wherever a command can start, wrapped or chained', () => {
    const refused: Array<[string, string]> = [
      ['git push', 'git push'],
      ["sh -c 'git push origin HEAD'", 'git push'],
      ['bash -lc "cd app && git push --force"', 'git push'],
      ['npm test && git push', 'git push'],
      ['git -C ../other push', 'git push'],
      ['git --no-pager -c push.default=current push', 'git push'],
      ['env GIT_TRACE=1 git push', 'git push'],
      ['GIT_SSH_COMMAND=ssh git push', 'git push'],
      ['echo main | xargs -n1 git push origin', 'git push'],
      ['command git push', 'git push'],
      ['exec git push', 'git push'],
      ['/usr/bin/git push', 'git push'],
      ['echo $(git push)', 'git push'],
      ['echo `git push`', 'git push'],
      ['(cd app; git push)', 'git push'],
      ['if true; then git push; fi', 'git push'],
      ['pnpm build\ngit push', 'git push'],
      ["sh -c 'git commit --amend --no-edit'", 'git commit --amend'],
      ['git commit -q --amend -m x', 'git commit --amend'],
      ["sh -c 'git rebase -i HEAD~3'", 'git rebase'],
      ['true; git reset --hard origin/main', 'git reset'],
      ['git branch -D old', 'git branch -D/-f'],
      ['git branch -f main HEAD~1', 'git branch -D/-f'],
      ['git branch --force main', 'git branch -D/-f'],
      ["sh -c 'git remote set-url origin x'", 'git remote'],
    ];
    for (const [command, what] of refused) expect(guardedGitIn(command), command).toBe(what);
    // The words alone are not the subcommands: in a commit message, a search, a path, a branch listing.
    for (const command of [
      'git commit -m "fix: git reset no longer drops the stash"', 'git commit -m "Reset the retry counter and push the fix"',
      'rg "git remote" src', 'grep -rn "git push" docs', "echo 'git rebase is refused'", 'git log --oneline | grep rebase',
      'cat .git/config | grep push', 'legit push', 'git status', 'git branch -a', 'git branch -d merged',
      'git add -A && git commit -m "remote config"', 'pnpm push-schema',
    ]) expect(guardedGitIn(command), command).toBeNull();
  });

  it('checks a long command in linear time', () => {
    const flags = Array.from({ length: 40 }, (_, i) => `--exclude-some-long-pattern-${i}=value.${i}`).join(' ');
    for (const command of [`rsync -av ${flags} src/ dest/`, `git ${flags} status`, `git ${flags.replace(/=/g, ' ')} status`, `${'a'.repeat(20_000)} git`]) {
      const started = performance.now();
      expect(guardedGitIn(command)).toBeNull();
      expect(performance.now() - started, command.slice(0, 40)).toBeLessThan(50);
    }
  });

  it('a task run\'s hook refuses a subagent with isolation and a wrapped push in Bash or Monitor, nothing else', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'ordi-tools-'));
    try {
      // The repository's own subagents: one asks for a worktree in its frontmatter, one names no isolation.
      await mkdir(join(cwd, '.claude', 'agents', 'team'), { recursive: true });
      await writeFile(join(cwd, '.claude', 'agents', 'apart.md'), '---\nname: apart\ndescription: x\nisolation: worktree\n---\nWork apart.\n');
      await writeFile(join(cwd, '.claude', 'agents', 'team', 'reviewer.md'), '---\ndescription: x\nisolation: "worktree"\n---\nReview.\n');
      await writeFile(join(cwd, '.claude', 'agents', 'helper.md'), '---\nname: helper\ndescription: x\n---\nHelp.\n');
      // A BOM before the frontmatter; isolation none or empty takes nothing out of the checkout.
      await writeFile(join(cwd, '.claude', 'agents', 'bom.md'), '\uFEFF---\nname: bom\nisolation: worktree\n---\nx\n');
      await writeFile(join(cwd, '.claude', 'agents', 'stays.md'), '---\nname: stays\nisolation: none\n---\nx\n');
      await writeFile(join(cwd, '.claude', 'agents', 'blank.md'), '---\nname: blank\nisolation:\n---\nx\n');
      // Not read: a symlinked definition, and one over 16 KB.
      const outside = await mkdtemp(join(tmpdir(), 'ordi-tools-outside-'));
      await writeFile(join(outside, 'linked.md'), '---\nname: linked\nisolation: worktree\n---\nx\n');
      await symlink(join(outside, 'linked.md'), join(cwd, '.claude', 'agents', 'linked.md'));
      await writeFile(join(cwd, '.claude', 'agents', 'huge.md'), `---\nname: huge\nisolation: worktree\n---\n${'x'.repeat(17 * 1024)}`);
      const refuse = (tool: string, toolInput: unknown) => taskRunRefusal(tool, toolInput, cwd);
      expect(await refuse('Agent', { prompt: 'x', isolation: 'worktree' })).toMatch(/isolation is not available/);
      expect(await refuse('Agent', { prompt: 'x', isolation: 'remote' })).toMatch(/isolation is not available/);
      expect(await refuse('Agent', { prompt: 'x', subagent_type: 'apart' })).toMatch(/repository's apart subagent asks for it/);
      // Named by its file when the frontmatter names none, in a subdirectory too.
      expect(await refuse('Agent', { prompt: 'x', subagent_type: 'reviewer' })).toMatch(/repository's reviewer subagent asks for it/);
      expect(await refuse('Agent', { prompt: 'x', subagent_type: 'helper' })).toBeNull();
      expect(await refuse('Agent', { prompt: 'x', subagent_type: 'bom' })).toMatch(/repository's bom subagent asks for it/);
      for (const type of ['stays', 'blank', 'linked', 'huge']) expect(await refuse('Agent', { prompt: 'x', subagent_type: type }), type).toBeNull();
      expect(await refuse('Agent', { prompt: 'x', isolation: 'none' })).toBeNull();
      expect(await refuse('Agent', { prompt: 'x', isolation: '' })).toBeNull();
      // A symlinked .claude/agents is not read at all.
      const linkedRepo = await mkdtemp(join(tmpdir(), 'ordi-tools-linked-'));
      await mkdir(join(linkedRepo, '.claude'), { recursive: true });
      await symlink(join(cwd, '.claude', 'agents'), join(linkedRepo, '.claude', 'agents'));
      expect(await taskRunRefusal('Agent', { prompt: 'x', subagent_type: 'apart' }, linkedRepo)).toBeNull();
      await rm(linkedRepo, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
      expect(await refuse('Agent', { prompt: 'x', subagent_type: 'general-purpose' })).toBeNull();
      expect(await taskRunRefusal('Agent', { prompt: 'x', subagent_type: 'apart' }, join(cwd, 'missing'))).toBeNull();
      expect(await refuse('Bash', { command: "sh -c 'git push'" })).toMatch(/^git push is not allowed in a task run/);
      expect(await refuse('Monitor', { command: "sh -c 'git push'", description: 'x', timeout_ms: 1000 })).toMatch(/^git push is not allowed/);
      expect(await refuse('Bash', { command: 'pnpm test' })).toBeNull();
      expect(await refuse('Read', { file_path: 'git push' })).toBeNull();
      expect(await refuse('mcp__ordi__get_task', { taskId: 'x' })).toBeNull();
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
