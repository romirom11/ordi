/**
 * A run leaves no processes behind (ORD-62). Real processes, no fakes: a
 * stand-in `codex` on PATH, and for Claude a stand-in CLI started through
 * the SDK's spawn hook (by a stand-in query() and by the real SDK), each
 * start background commands and write their pids. The run must not return
 * while one is alive, whether the harness exited by itself or the run was
 * cancelled.
 *
 * Some commands leave the harness's process group (a detached spawn, as the
 * Claude CLI starts Bash): only the ORDI_RUN_MARKER sweep reaches those, and
 * it reads /proc, so those tests run on Linux only.
 *
 * Only pids these scripts wrote are ever checked or killed, and teardown
 * kills them itself, not through the code under test.
 */
import { afterEach, beforeAll, afterAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { query as sdkQuery, type Options, type SDKMessage, type SpawnedProcess } from '@anthropic-ai/claude-agent-sdk';
import { CODEX_SHELL_EXCLUDE, createCodexAdapter } from '../domains/agents/runtime/codex';
import { createClaudeCodeAdapter, type QueryFn } from '../domains/agents/runtime/claude-code';
import {
  GROUP_GRACE_MS, RUN_MARKER_ENV, newRunMarker, trackGroup, withRunMarker,
} from '../domains/agents/runtime/process-group';
import type { RuntimeRunInput } from '../domains/agents/runtime/types';

const posix = process.platform !== 'win32';
const hasProc = process.platform === 'linux' && existsSync('/proc/self/environ');

/** Alive and not a zombie: an orphan nobody reaped holds nothing (no init in a test container). */
function alive(pid: number): boolean {
  try { process.kill(pid, 0); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EPERM') return false; }
  if (!hasProc) return true;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const state = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0];
    return state !== 'Z' && state !== 'X';
  } catch { return false; }
}

/** Every pid a script wrote, registered the moment it is read. */
const seen = new Set<number>();
/** Every pid file a test handed a script, read once more at teardown. */
const pidFiles: string[] = [];
/** Runs a test started: aborted at teardown, so a hung run does not outlive its test. */
const controllers: AbortController[] = [];

function pidsOf(text: string): number[] {
  return text.split(/\s+/).filter(Boolean).map(Number).filter((n) => Number.isInteger(n) && n > 0);
}

async function pidsIn(file: string, count: number, timeoutMs = 10_000): Promise<number[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const text = await readFile(file, 'utf8').catch(() => '');
    const pids = pidsOf(text);
    for (const pid of pids) seen.add(pid);
    if (pids.length >= count) return pids;
    if (Date.now() > deadline) throw new Error(`${file} never held ${count} pids (had: ${text})`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function waitFor(file: string, timeoutMs = 10_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const text = (await readFile(file, 'utf8').catch(() => '')).trim();
    if (text) return text;
    if (Date.now() > deadline) throw new Error(`${file} stayed empty`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

function controller(): AbortController {
  const c = new AbortController();
  controllers.push(c);
  return c;
}

let dir: string;
let binDir: string;
let savedPath: string | undefined;
/** Starts `sleep 300` detached (a session of its own), writes its pid to argv[2] and the marker it saw to argv[3]. */
let detachScript: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ordi-ord62-'));
  binDir = join(dir, 'bin');
  await mkdir(binDir, { recursive: true });
  savedPath = process.env.PATH;
  detachScript = join(dir, 'detach.cjs');
  await writeFile(detachScript, [
    "const { spawn } = require('node:child_process');",
    "const fs = require('node:fs');",
    "const c = spawn('sleep', ['300'], { detached: true, stdio: 'ignore' });",
    "fs.appendFileSync(process.argv[2], c.pid + '\\n');",
    `if (process.argv[3]) fs.writeFileSync(process.argv[3], process.env.${RUN_MARKER_ENV} || 'none');`,
    'c.unref();',
  ].join('\n'), 'utf8');
});

afterAll(async () => {
  process.env.PATH = savedPath;
  await rm(dir, { recursive: true, force: true }).catch(() => {});
});

afterEach(() => {
  for (const c of controllers.splice(0)) c.abort(new Error('test over'));
  for (const file of pidFiles.splice(0)) {
    try { for (const pid of pidsOf(readFileSync(file, 'utf8'))) seen.add(pid); } catch { /* never written */ }
  }
  for (const pid of seen) {
    if (alive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  }
  seen.clear();
});

/** A fresh directory with a pid file registered for teardown. */
async function scratch(name: string): Promise<{ cwd: string; pidFile: string; markerFile: string; readyFile: string }> {
  const cwd = await mkdtemp(join(dir, `${name}-`));
  const pidFile = join(cwd, 'pids');
  pidFiles.push(pidFile);
  return { cwd, pidFile, markerFile: join(cwd, 'marker'), readyFile: join(cwd, 'ready') };
}

/** A stand-in `codex` on PATH running `body` with PID_FILE, READY, MARKER_FILE, NODE and DETACH set. */
async function fakeCodex(name: string, body: string) {
  const s = await scratch(name);
  const configDir = join(s.cwd, 'home');
  await mkdir(configDir, { recursive: true });
  const bin = join(binDir, name);
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, 'codex'), [
    '#!/bin/sh',
    `PID_FILE='${s.pidFile}'`, `READY='${s.readyFile}'`, `MARKER_FILE='${s.markerFile}'`,
    `NODE='${process.execPath}'`, `DETACH='${detachScript}'`,
    body, '',
  ].join('\n'), 'utf8');
  await chmod(join(bin, 'codex'), 0o755);
  process.env.PATH = `${bin}:${savedPath}`;
  return { ...s, configDir };
}

function codexInput(cwd: string, configDir: string, signal: AbortSignal): RuntimeRunInput {
  return {
    prompt: 'Fix it', systemAppend: '', cwd, configDir,
    credential: { kind: 'api_key', secret: 'sk-test', provider: 'openai' } as never,
    mcpServers: {}, maxTurns: 5, maxBudgetUsd: null, resume: null, allowedTools: [], disallowedTools: [],
    signal, onEvent: () => {},
  };
}

const codexAdapter = () => createCodexAdapter({ prepareHome: async () => {} });

describe('the run marker', () => {
  it('is 128 random bits and wins over any value already in the environment', () => {
    const marker = newRunMarker();
    expect(marker).toMatch(/^[0-9a-f]{32}$/);
    expect(newRunMarker()).not.toBe(marker);
    expect(withRunMarker({ PATH: '/bin', [RUN_MARKER_ENV]: 'forged', GONE: undefined }, marker))
      .toEqual({ PATH: '/bin', [RUN_MARKER_ENV]: marker });
  });

  it("reaches Codex's commands: no shell_environment_policy exclusion matches it", () => {
    const glob = (p: string) => new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i');
    for (const pattern of CODEX_SHELL_EXCLUDE) expect(glob(pattern).test(RUN_MARKER_ENV), pattern).toBe(false);
    // Codex's default excludes drop names containing KEY, SECRET or TOKEN.
    expect(RUN_MARKER_ENV).not.toMatch(/KEY|SECRET|TOKEN/i);
  });
});

describe.skipIf(!posix)('a Codex run leaves no processes behind', () => {
  it('ends the background commands when Codex exits by itself', async () => {
    // One sleep holds Codex's stdout and stderr, one does not: neither may
    // keep the run open, and neither may outlive it.
    const { cwd, pidFile, configDir } = await fakeCodex('exit', [
      'sleep 300 &',
      'echo $! >> "$PID_FILE"',
      'sleep 300 > /dev/null 2>&1 < /dev/null &',
      'echo $! >> "$PID_FILE"',
      'echo "background sleep pids: $(cat "$PID_FILE" | tr \'\\n\' \' \')"',
      'exit 0',
    ].join('\n'));
    const t0 = Date.now();
    const outcome = await codexAdapter().run(codexInput(cwd, configDir, controller().signal));
    const pids = await pidsIn(pidFile, 2, 0);
    expect(outcome.status).toBe('succeeded');
    expect(outcome.message).toContain('background sleep pids');
    for (const pid of pids) expect(alive(pid), `sleep ${pid} outlived the run`).toBe(false);
    // SIGTERM ends a sleep at once: the grace period was not waited out.
    expect(Date.now() - t0).toBeLessThan(GROUP_GRACE_MS);
  });

  it('ends Codex and its background commands at once when the run is cancelled', async () => {
    const { cwd, pidFile, configDir } = await fakeCodex('cancel', [
      'echo $$ >> "$PID_FILE"',
      'sleep 300 &',
      'echo $! >> "$PID_FILE"',
      'wait',
    ].join('\n'));
    const c = controller();
    const pending = codexAdapter().run(codexInput(cwd, configDir, c.signal));
    try {
      const pids = await pidsIn(pidFile, 2);
      for (const pid of pids) expect(alive(pid)).toBe(true);
      const t0 = Date.now();
      c.abort(new Error('cancelled'));
      const outcome = await pending;
      expect(outcome.status).toBe('failed');
      expect(outcome.error).toBe('aborted');
      for (const pid of pids) expect(alive(pid), `${pid} outlived the cancelled run`).toBe(false);
      expect(Date.now() - t0).toBeLessThan(GROUP_GRACE_MS);
    } finally {
      c.abort(new Error('test over'));
      await pending.catch(() => {});
    }
  });

  it('kills what ignores SIGTERM once the grace period is over', async () => {
    const { cwd, pidFile, configDir } = await fakeCodex('stubborn', [
      // An ignored signal stays ignored across exec: this sleep shrugs off
      // SIGTERM. READY is written once the trap is set, and Codex waits for
      // it, so SIGTERM cannot arrive before the trap does.
      "(trap '' TERM; echo ready > \"$READY\"; exec sleep 300) > /dev/null 2>&1 &",
      'echo $! >> "$PID_FILE"',
      'while [ ! -s "$READY" ]; do sleep 0.05; done',
      'exit 0',
    ].join('\n'));
    const t0 = Date.now();
    await codexAdapter().run(codexInput(cwd, configDir, controller().signal));
    const elapsed = Date.now() - t0;
    const [pid] = await pidsIn(pidFile, 1, 0);
    expect(alive(pid!), 'the SIGTERM-proof sleep outlived the run').toBe(false);
    // SIGKILL came after the grace period, not before, and not long after.
    expect(elapsed).toBeGreaterThanOrEqual(GROUP_GRACE_MS - 500);
    expect(elapsed).toBeLessThan(GROUP_GRACE_MS + 5_000);
  }, 25_000);

  it.skipIf(!hasProc)('ends a command that left the group, when Codex exits by itself (Linux only: the sweep reads /proc)', async () => {
    const { cwd, pidFile, markerFile, configDir } = await fakeCodex('detached-exit', [
      '"$NODE" "$DETACH" "$PID_FILE" "$MARKER_FILE"',
      'exit 0',
    ].join('\n'));
    const outcome = await codexAdapter().run(codexInput(cwd, configDir, controller().signal));
    const [pid] = await pidsIn(pidFile, 1, 0);
    expect(outcome.status).toBe('succeeded');
    expect(readFileSync(markerFile, 'utf8')).toMatch(/^[0-9a-f]{32}$/);
    expect(alive(pid!), 'the detached sleep outlived the run').toBe(false);
  }, 15_000);

  it.skipIf(!hasProc)('ends a command that left the group, when the run is cancelled (Linux only: the sweep reads /proc)', async () => {
    const { cwd, pidFile, configDir } = await fakeCodex('detached-cancel', [
      '"$NODE" "$DETACH" "$PID_FILE"',
      'echo $$ >> "$PID_FILE"',
      'exec sleep 300',
    ].join('\n'));
    const c = controller();
    const pending = codexAdapter().run(codexInput(cwd, configDir, c.signal));
    try {
      const pids = await pidsIn(pidFile, 2);
      for (const pid of pids) expect(alive(pid)).toBe(true);
      c.abort(new Error('cancelled'));
      const outcome = await pending;
      expect(outcome.status).toBe('failed');
      for (const pid of pids) expect(alive(pid), `${pid} outlived the cancelled run`).toBe(false);
    } finally {
      c.abort(new Error('test over'));
      await pending.catch(() => {});
    }
  }, 15_000);
});

describe.skipIf(!posix)('a process that left the group', () => {
  /** Starts the detach script as a group leader, with the marker when one is given. */
  async function startDetaching(name: string, marker?: string) {
    const { pidFile } = await scratch(name);
    const env = { PATH: savedPath ?? '/usr/bin:/bin' };
    const child = spawn(process.execPath, [detachScript, pidFile], {
      env: marker ? withRunMarker(env, marker) : env, stdio: 'ignore', detached: true,
    });
    const group = trackGroup(child, marker);
    const exited = new Promise<void>((r) => child.once('exit', () => r()));
    const [pid] = await pidsIn(pidFile, 1);
    await exited;
    return { group, pid: pid! };
  }

  it('survives the group kill alone: the group cannot reach it', async () => {
    const { group, pid } = await startDetaching('no-marker');
    await group.terminate();
    expect(alive(pid), 'the control case: a detached sleep is out of the group').toBe(true);
  });

  it.skipIf(!hasProc)('is ended by the marker sweep (Linux only: the sweep reads /proc)', async () => {
    const { group, pid } = await startDetaching('marker', newRunMarker());
    await group.terminate();
    expect(alive(pid), 'the detached sleep survived the sweep').toBe(false);
  });

  it.skipIf(!hasProc)('is not touched by the sweep of another run (Linux only: the sweep reads /proc)', async () => {
    const mine = await startDetaching('mine', newRunMarker());
    const other = await startDetaching('other', newRunMarker());
    await other.group.terminate();
    expect(alive(other.pid)).toBe(false);
    expect(alive(mine.pid), 'a sweep ended a process of another run').toBe(true);
    await mine.group.terminate();
    expect(alive(mine.pid)).toBe(false);
  });
});

/**
 * A stand-in for the SDK's query(): it starts "the CLI" (a shell script)
 * through spawnClaudeCodeProcess as the real SDK does, waits for it to exit
 * or for the abort, and answers with a result.
 */
function queryStarting(script: string): QueryFn {
  return ({ options }) => (async function* () {
    const o = options as Options;
    const signal = o.abortController!.signal;
    const child: SpawnedProcess = o.spawnClaudeCodeProcess!({
      command: '/bin/sh', args: ['-c', script], cwd: o.cwd, env: { PATH: savedPath ?? '/usr/bin:/bin' }, signal: new AbortController().signal,
    });
    child.stdout.resume();
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once('exit', () => resolve());
    });
    if (signal.aborted) throw new Error('Claude Code process aborted by user');
    yield {
      type: 'result', subtype: 'success', is_error: false, num_turns: 1, duration_ms: 1, duration_api_ms: 1,
      total_cost_usd: 0, result: 'done', stop_reason: 'end_turn', session_id: 'sess', uuid: 'u',
      usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {}, permission_denials: [],
      structured_output: { status: 'done', summary: 'done' },
    } as unknown as SDKMessage;
  })();
}

/** The real SDK query(), with a stand-in script in place of the bundled CLI. */
function realSdkWith(cli: string): QueryFn {
  return ({ prompt, options }) => sdkQuery({ prompt, options: { ...options, pathToClaudeCodeExecutable: cli } });
}

async function standInCli(cwd: string, body: string): Promise<string> {
  const cli = join(cwd, 'claude');
  await writeFile(cli, `#!/bin/sh\n${body}\n`, 'utf8');
  await chmod(cli, 0o755);
  return cli;
}

function claudeInput(cwd: string, signal: AbortSignal): RuntimeRunInput {
  return {
    prompt: 'Fix it', systemAppend: '', cwd, configDir: cwd,
    credential: { kind: 'subscription', secret: 'oat' },
    mcpServers: {}, maxTurns: 5, maxBudgetUsd: null, resume: null, allowedTools: [], disallowedTools: [],
    signal, onEvent: () => {},
  };
}

describe.skipIf(!posix)('a Claude Code run leaves no processes behind', () => {
  it('ends the background commands when the CLI exits by itself', async () => {
    const { cwd, pidFile } = await scratch('claude-exit');
    const outcome = await createClaudeCodeAdapter(queryStarting(`sleep 300 & echo $! >> '${pidFile}'; exit 0`))
      .run(claudeInput(cwd, controller().signal));
    const pids = await pidsIn(pidFile, 1, 0);
    expect(outcome.status).toBe('succeeded');
    expect(alive(pids[0]!), 'the background sleep outlived the run').toBe(false);
  });

  it('ends the CLI and its background commands at once when the run is cancelled', async () => {
    const { cwd, pidFile } = await scratch('claude-cancel');
    const c = controller();
    const pending = createClaudeCodeAdapter(queryStarting(`echo $$ >> '${pidFile}'; sleep 300 & echo $! >> '${pidFile}'; wait`))
      .run(claudeInput(cwd, c.signal));
    try {
      const pids = await pidsIn(pidFile, 2);
      for (const pid of pids) expect(alive(pid)).toBe(true);
      const t0 = Date.now();
      c.abort(new Error('cancelled'));
      const outcome = await pending;
      expect(outcome.status).toBe('failed');
      for (const pid of pids) expect(alive(pid), `${pid} outlived the cancelled run`).toBe(false);
      expect(Date.now() - t0).toBeLessThan(GROUP_GRACE_MS);
    } finally {
      c.abort(new Error('test over'));
      await pending.catch(() => {});
    }
  });

  it('ends what the CLI started when the real SDK spawns it through the hook', async () => {
    const { cwd, pidFile } = await scratch('claude-sdk-exit');
    const cli = await standInCli(cwd, `sleep 300 > /dev/null 2>&1 < /dev/null &\necho $! >> '${pidFile}'\nexit 0`);
    const outcome = await createClaudeCodeAdapter(realSdkWith(cli)).run(claudeInput(cwd, controller().signal));
    const [pid] = await pidsIn(pidFile, 1, 0);
    // The stand-in answers nothing, so the run fails; what matters is what is left.
    expect(outcome.status).toBe('failed');
    expect(alive(pid!), 'the background sleep outlived the run').toBe(false);
  }, 15_000);

  it.skipIf(!hasProc)('ends a detached grandchild of the real SDK\'s CLI when the CLI exits (Linux only: the sweep reads /proc)', async () => {
    const { cwd, pidFile, markerFile } = await scratch('claude-sdk-detached');
    // As the bundled CLI starts Bash: detached, out of the CLI's group.
    const cli = await standInCli(cwd, `'${process.execPath}' '${detachScript}' '${pidFile}' '${markerFile}'\nexit 0`);
    await createClaudeCodeAdapter(realSdkWith(cli)).run(claudeInput(cwd, controller().signal));
    const [pid] = await pidsIn(pidFile, 1, 0);
    expect(readFileSync(markerFile, 'utf8')).toMatch(/^[0-9a-f]{32}$/);
    expect(alive(pid!), 'the detached sleep outlived the run').toBe(false);
  }, 15_000);

  it.skipIf(!hasProc)('ends a detached grandchild of the real SDK\'s CLI when the run is cancelled (Linux only: the sweep reads /proc)', async () => {
    const { cwd, pidFile } = await scratch('claude-sdk-detached-cancel');
    const cli = await standInCli(cwd, `'${process.execPath}' '${detachScript}' '${pidFile}'\necho $$ >> '${pidFile}'\nexec sleep 300`);
    const c = controller();
    const pending = createClaudeCodeAdapter(realSdkWith(cli)).run(claudeInput(cwd, c.signal));
    try {
      const pids = await pidsIn(pidFile, 2);
      for (const pid of pids) expect(alive(pid)).toBe(true);
      c.abort(new Error('cancelled'));
      const outcome = await pending;
      expect(outcome.status).toBe('failed');
      for (const pid of pids) expect(alive(pid), `${pid} outlived the cancelled run`).toBe(false);
    } finally {
      c.abort(new Error('test over'));
      await pending.catch(() => {});
    }
  }, 15_000);
});
