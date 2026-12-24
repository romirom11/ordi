/**
 * What a run that reads a stranger's code can reach (plan 2026-12-24-001,
 * R14-R15): the harness it gets, the paths its three tools may open, and
 * the checkout they open them in, made by real git from a real repository.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ulid } from 'ulid';
import type { Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { env } from '../env';
import { createClaudeCodeAdapter } from '../domains/agents/runtime/claude-code';
import { readOnlyCall, READ_ONLY_DISALLOWED_TOOLS } from '../domains/agents/runtime/tools';
import type { RuntimeEvent, RuntimeRunInput } from '../domains/agents/runtime';
import { prepareReviewCheckout, pruneTaskDirs, removeReviewDir, subjectDir, type RepoBinding } from '../domains/agents/workspace';

const ANSWER = 'StructuredOutput';
let root: string;
let workDir: string;
const before = env.agentWorkDir;

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'ordi-review-boundary-')));
  workDir = join(root, 'work');
  env.agentWorkDir = workDir;
});
afterAll(async () => {
  env.agentWorkDir = before;
  await rm(root, { recursive: true, force: true });
});

describe('the paths a review may open', () => {
  let cwd: string;
  const call = (tool: string, input: unknown) => readOnlyCall(tool, input, cwd, ANSWER);
  const refusal = async (tool: string, input: unknown) => { const c = await call(tool, input); return 'refusal' in c ? c.refusal : null; };

  beforeAll(async () => {
    cwd = join(root, 'plain');
    await mkdir(join(cwd, 'src'), { recursive: true });
    await mkdir(join(root, 'plain-too'), { recursive: true });
    await writeFile(join(cwd, 'src/a.ts'), 'a');
    await writeFile(join(root, 'secret.txt'), 'secret');
    // No checkout has links (core.symlinks=false); the check does not lean on that.
    await symlink(join(root, 'secret.txt'), join(cwd, 'link.txt'));
    await symlink(root, join(cwd, 'src/up'));
    await symlink(join(root, 'not-there'), join(cwd, 'dangling'));
    await symlink('a.ts', join(cwd, 'src/alias.ts'));
  });

  it('are the repository\'s own, however they are written', async () => {
    for (const file_path of ['src/a.ts', './src/a.ts', join(cwd, 'src/a.ts'), 'src/not-yet.ts', 'src/alias.ts', '.github/workflows/ci.yml', 'a..b.ts']) expect(await refusal('Read', { file_path }), file_path).toBeNull();
    expect(await refusal('Glob', { pattern: '**/*.ts' })).toBeNull();
    expect(await refusal('Glob', { pattern: 'src/{a,b}/*.ts', path: 'src' })).toBeNull();
    expect(await refusal('Glob', { pattern: '.*.yml' })).toBeNull();
    // What Grep looks for is text, not a path.
    expect(await refusal('Grep', { pattern: '\\.\\./|/etc/passwd', path: cwd, glob: '*.{ts,tsx}' })).toBeNull();
    expect(await refusal(ANSWER, { summary: 'x' })).toBeNull();
  });

  it('lead nowhere else: absolute, up, home, through a link, or by a name that only starts the same', async () => {
    for (const file_path of ['/etc/passwd', '../secret.txt', 'src/../../secret.txt', '~/.ssh/id_rsa', 'link.txt', 'src/up/secret.txt', 'src/up/not-there', 'dangling', `${cwd}-too/x`, '/proc/self/environ', 'a\0b', '', undefined, 7]) {
      expect(await refusal('Read', { file_path }), String(file_path)).toBeTruthy();
    }
    for (const path of ['/', '..', 'src/up', join(root, 'plain-too')]) {
      expect(await refusal('Grep', { pattern: 'x', path }), path).toBeTruthy();
      expect(await refusal('Glob', { pattern: '*', path }), path).toBeTruthy();
    }
    for (const pattern of ['/etc/*', '../*', 'src/../../*', '~/*', '{/etc,src}/*', '{a,../b}/*', '.{.,x}/*', '[.][.]/*', '\\.\\./*', '{src,~}/*']) {
      expect(await refusal('Glob', { pattern }), pattern).toBeTruthy();
      expect(await refusal('Grep', { pattern: 'x', glob: pattern }), pattern).toBeTruthy();
    }
  });

  it('are refused with anything around them that the harness would trim, or that cannot be seen', async () => {
    // The first five were opened outside the checkout by the harness of Agent SDK 0.3.332.
    for (const odd of [' ', '\t', '\n', '\u00a0', '\ufeff', '\r', '\v', '\f', '\u2003', '\u2028', '\u3000', '\u200b', '\u202e', '\u0001', '\u0085']) {
      for (const path of [`${odd}/etc/passwd`, `${odd}~/.ssh/id_rsa`, `${odd}../secret.txt`, `${odd}${root}`, `src/a.ts${odd}`, `src${odd}`, odd]) {
        expect(await refusal('Read', { file_path: path }), JSON.stringify(path)).toBeTruthy();
        expect(await refusal('Grep', { pattern: 'x', path }), JSON.stringify(path)).toBeTruthy();
        expect(await refusal('Glob', { pattern: '*', path }), JSON.stringify(path)).toBeTruthy();
      }
      for (const pattern of [`${odd}/etc/*`, `${odd}~/*`, `${odd}src/*`, `src/*${odd}`]) {
        expect(await refusal('Glob', { pattern }), JSON.stringify(pattern)).toBeTruthy();
        expect(await refusal('Grep', { pattern: 'x', glob: pattern }), JSON.stringify(pattern)).toBeTruthy();
      }
    }
    for (const address of ['file:///etc/passwd', 'FILE:/etc/passwd']) {
      expect(await refusal('Read', { file_path: address }), address).toBeTruthy();
      expect(await refusal('Grep', { pattern: 'x', path: address }), address).toBeTruthy();
      expect(await refusal('Glob', { pattern: address }), address).toBeTruthy();
    }
    // A space within a name, or around the text looked for, is nobody's trick.
    expect(await refusal('Read', { file_path: 'src/my file.ts' })).toBeNull();
    expect(await refusal('Grep', { pattern: ' return ' })).toBeNull();
  });

  it('reach the tool as they were checked: absolute, with every link followed', async () => {
    expect(await call('Read', { file_path: './src//alias.ts', limit: 5 })).toEqual({ input: { file_path: join(cwd, 'src/a.ts'), limit: 5 } });
    expect(await call('Read', { file_path: join(await realpath(cwd), 'src/a.ts') })).toEqual({ input: { file_path: join(cwd, 'src/a.ts') } });
    expect(await call('Glob', { pattern: '*.ts', path: 'src' })).toEqual({ input: { pattern: '*.ts', path: join(cwd, 'src') } });
    expect(await call('Grep', { pattern: 'x', glob: '*.ts' })).toEqual({ input: { pattern: 'x', glob: '*.ts', path: cwd } });
    expect(await call('Grep', { pattern: 'x', path: '' })).toEqual({ input: { pattern: 'x', path: cwd } });
  });

  it('are not git\'s own files', async () => {
    for (const file_path of ['.git/config', 'sub/.GIT/config']) expect(await refusal('Read', { file_path }), file_path).toBeTruthy();
    expect(await refusal('Glob', { pattern: '.git/**' })).toBeTruthy();
  });

  it('and there is no other tool, by any name', async () => {
    for (const tool of ['Bash', 'Write', 'Edit', 'WebFetch', 'WebSearch', 'Agent', 'Task', 'Skill', 'ToolSearch', 'mcp__ordi__get_task', 'read', 'SomethingNew']) expect(await refusal(tool, { file_path: 'src/a.ts' }), tool).toBeTruthy();
  });
});

describe('the harness of a review', () => {
  const structured = { summary: 'Fine', findings: [], resolved: [], comparison: null };
  const result = (over: Record<string, unknown> = {}) => ({
    type: 'result', subtype: 'success', is_error: false, uuid: 'u', session_id: 's', num_turns: 2, duration_ms: 1, duration_api_ms: 1, total_cost_usd: 0.3, result: '', stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, modelUsage: {}, permission_denials: [], ...over,
  }) as unknown as SDKMessage;
  async function runWith(message: SDKMessage) {
    const cwd = join(root, 'plain');
    const events: RuntimeEvent[] = [];
    let options: Options | undefined;
    const adapter = createClaudeCodeAdapter(({ options: o }) => { options = o; return (async function* () { yield message; })(); });
    const input: RuntimeRunInput = {
      prompt: 'Review', systemAppend: 'The rules.', cwd, configDir: join(root, 'cfg'), credential: { kind: 'api_key', secret: 'sk-ant-secret' },
      // Handed more than a review gets: the adapter still gives it none of that.
      mcpServers: { ordi: { type: 'http', url: 'http://localhost/mcp', headers: { Authorization: 'Bearer t' } } }, extraEnv: { PROJECT_SECRET: 'hunter2hunter2' },
      maxTurns: 10, maxBudgetUsd: 2, resume: null, readOnly: true, allowedTools: ['Read', 'Glob', 'Grep'], disallowedTools: READ_ONLY_DISALLOWED_TOOLS,
      reportSchema: { type: 'object' }, signal: new AbortController().signal, onEvent: (e) => { events.push(e); },
    };
    return { outcome: await adapter.run(input), options: options!, events, cwd };
  }

  it('has three tools, its own system prompt, and no servers, settings, skills or secrets', async () => {
    const { options, outcome, cwd } = await runWith(result({ structured_output: structured }));
    expect(options).toMatchObject({
      tools: ['Read', 'Glob', 'Grep'], mcpServers: {}, strictMcpConfig: true, settingSources: [], skills: [], plugins: [], persistSession: false, permissionMode: 'dontAsk', maxBudgetUsd: 2,
      systemPrompt: { type: 'custom', prompt: `The rules.\n\nThe checkout is ${cwd}. Give paths in your answer relative to it.` },
      outputFormat: { type: 'json_schema', schema: { type: 'object' } },
    });
    expect(options.env).toMatchObject({ CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' });
    expect(options.env!.PROJECT_SECRET).toBeUndefined();
    expect(JSON.stringify(options.env)).not.toContain('sk-ant-secret');
    // The answer comes back as it was given; it is no task run's report.
    expect(outcome).toMatchObject({ status: 'succeeded', structured, report: null });
  });

  it('refuses a call in the hook, before the harness runs it', async () => {
    const { options } = await runWith(result({ structured_output: structured }));
    const hook = options.hooks!.PreToolUse![0]!.hooks[0]!;
    const ask = (tool_name: string, tool_input: unknown) => hook({ hook_event_name: 'PreToolUse', tool_name, tool_input, tool_use_id: 't' } as never, 't', { signal: new AbortController().signal }) as Promise<any>;
    expect((await ask('Read', { file_path: '/etc/passwd' })).hookSpecificOutput.permissionDecision).toBe('deny');
    expect((await ask('Bash', { command: 'ls' })).hookSpecificOutput.permissionDecision).toBe('deny');
    expect((await ask('Read', { file_path: ' /etc/passwd' })).hookSpecificOutput.permissionDecision).toBe('deny');
    // What it lets through runs with the path it checked.
    expect((await ask('Read', { file_path: 'src/a.ts', limit: 3 })).hookSpecificOutput).toMatchObject({ permissionDecision: 'allow', updatedInput: { file_path: join(root, 'plain/src/a.ts'), limit: 3 } });
    expect((await ask(ANSWER, structured)).hookSpecificOutput?.permissionDecision).not.toBe('deny');
  });

  it('without an answer the run has not succeeded with one', async () => {
    const { outcome } = await runWith(result({ result: 'Looks fine to me' }));
    expect(outcome.structured ?? null).toBeNull();
  });
});

describe('the checkout of a review', () => {
  let binding: RepoBinding;
  let first: string;
  let head: string;
  let marker: string;
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).trim();
  const checkout = (sha: string, refs: string[] = []) => {
    const subject = { kind: 'pull_request' as const, id: ulid() };
    return { subject, dir: prepareReviewCheckout(subject, binding, { sha, refs }) };
  };

  beforeAll(async () => {
    const source = join(root, 'forge/acme/site.git');
    marker = join(root, 'executed');
    await mkdir(join(source, 'src'), { recursive: true });
    git(source, 'init', '--quiet', '--initial-branch=main');
    await writeFile(join(source, 'src/a.ts'), 'one');
    git(source, 'add', '-A'); git(source, 'commit', '--quiet', '-m', 'one');
    first = git(source, 'rev-parse', 'HEAD');
    git(source, 'checkout', '--quiet', '-b', 'change');
    await writeFile(join(source, 'src/a.ts'), 'two');
    await symlink(join(root, 'secret.txt'), join(source, 'link.txt'));
    await symlink('../..', join(source, 'up'));
    // Everything a repository can bring to make git run or fetch something.
    await writeFile(join(source, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs\n*.ts filter=evil\n');
    await writeFile(join(source, 'model.bin'), 'version https://git-lfs.github.com/spec/v1\noid sha256:00\nsize 1\n');
    await writeFile(join(source, '.gitmodules'), `[submodule "x"]\n\tpath = x\n\turl = ${join(root, 'nowhere')}\n`);
    await writeFile(join(source, '.lfsconfig'), '[lfs]\n\turl = http://127.0.0.1:1/\n');
    await mkdir(join(source, 'hooks'));
    await writeFile(join(source, 'hooks/post-checkout'), `#!/bin/sh\ntouch ${marker}\n`);
    await chmod(join(source, 'hooks/post-checkout'), 0o755);
    git(source, 'add', '-A'); git(source, 'commit', '--quiet', '-m', 'two');
    head = git(source, 'rev-parse', 'HEAD');
    git(source, 'update-ref', 'refs/pull/7/head', head);
    git(source, 'checkout', '--quiet', 'main');
    binding = { repositoryId: 'r', fullName: 'acme/site', defaultBranch: 'main', provider: 'github', instanceUrl: null, token: 'ghs_read_only', htmlUrl: `file://${join(root, 'forge')}` };
  });

  it('is that commit\'s files, with links as text, nothing run, and no .git', async () => {
    const { subject, dir } = checkout(head, ['refs/pull/7/head']);
    const at = await dir;
    expect(at).toBe(join(workDir, 'reviews', subject.id, 'checkout'));
    expect(await readFile(join(at, 'src/a.ts'), 'utf8')).toBe('two');
    for (const link of ['link.txt', 'up']) expect((await lstat(join(at, link))).isSymbolicLink(), link).toBe(false);
    expect(await readFile(join(at, 'link.txt'), 'utf8')).toBe(join(root, 'secret.txt'));
    expect(await readOnlyCall('Read', { file_path: 'link.txt' }, at, ANSWER)).toEqual({ input: { file_path: join(at, 'link.txt') } });
    expect(await readFile(join(at, 'model.bin'), 'utf8')).toContain('git-lfs');
    expect(await readdir(at)).not.toContain('.git');
    await expect(stat(marker)).rejects.toMatchObject({ code: 'ENOENT' });
    await removeReviewDir(subject);
    await expect(stat(subjectDir(subject))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('is the commit asked for even when the branch has moved, and a short hash comes with its branch', async () => {
    expect(await readFile(join(await checkout(first, ['refs/pull/7/head']).dir, 'src/a.ts'), 'utf8')).toBe('one');
    expect(await readFile(join(await checkout(head.slice(0, 12), ['refs/heads/change']).dir, 'src/a.ts'), 'utf8')).toBe('two');
  });

  it('is refused when the commit is not there, and never another one instead', async () => {
    await expect(checkout('1'.repeat(40), ['refs/pull/7/head']).dir).rejects.toThrow(/could not be fetched/);
    await expect(checkout(head.slice(0, 12), ['refs/heads/main']).dir).rejects.toThrow(/could not be fetched/);
    await expect(checkout('--upload-pack=x', []).dir).rejects.toThrow(/no usable hash/);
  });

  it('left by a worker that stopped, goes after two days; a run\'s own is held', async () => {
    const [old, held, fresh] = [ulid(), ulid(), ulid()].map((id) => ({ kind: 'pull_request' as const, id })) as [any, any, any];
    for (const s of [old, held, fresh]) await mkdir(join(subjectDir(s), 'checkout'), { recursive: true });
    const threeDays = new Date(Date.now() - 3 * 86_400_000);
    for (const s of [old, held]) await utimes(subjectDir(s), threeDays, threeDays);
    await pruneTaskDirs(new Date(Date.now() - 30 * 86_400_000), {
      whileHeld: async (dir: string, fn: () => Promise<unknown>) => (dir.includes(held.id) ? false : fn()),
    } as never);
    await expect(stat(subjectDir(old))).rejects.toMatchObject({ code: 'ENOENT' });
    for (const s of [held, fresh]) expect((await stat(subjectDir(s))).isDirectory()).toBe(true);
  });
});
