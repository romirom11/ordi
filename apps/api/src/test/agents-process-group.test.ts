/**
 * A run leaves no processes behind (ORD-62). Real processes, no fakes: a
 * stand-in `codex` on PATH, and for Claude a stand-in CLI started through
 * the SDK's spawn hook, each start a background `sleep 300` and write its
 * pid. The run must not return while that sleep is alive, whether the
 * harness exited by itself or the run was cancelled.
 *
 * Only pids these scripts wrote are ever checked or killed.
 */
import { afterEach, beforeAll, afterAll, describe, expect, it } from 'vitest';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Options, SDKMessage, SpawnedProcess } from '@anthropic-ai/claude-agent-sdk';
import { createCodexAdapter } from '../domains/agents/runtime/codex';
import { createClaudeCodeAdapter, type QueryFn } from '../domains/agents/runtime/claude-code';
import type { RuntimeRunInput } from '../domains/agents/runtime/types';

const posix = process.platform !== 'win32';

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** Every pid a script wrote, so a failing test still cleans up after itself. */
const started: number[] = [];

async function pidsIn(file: string, count: number, timeoutMs = 10_000): Promise<number[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const text = await readFile(file, 'utf8').catch(() => '');
    const pids = text.split(/\s+/).filter(Boolean).map(Number).filter((n) => Number.isInteger(n) && n > 0);
    if (pids.length >= count) { started.push(...pids); return pids; }
    if (Date.now() > deadline) throw new Error(`${file} never held ${count} pids (had: ${text})`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

let dir: string;
let binDir: string;
let savedPath: string | undefined;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ordi-ord62-'));
  binDir = join(dir, 'bin');
  await mkdir(binDir, { recursive: true });
  savedPath = process.env.PATH;
});

afterAll(async () => {
  process.env.PATH = savedPath;
  await rm(dir, { recursive: true, force: true }).catch(() => {});
});

afterEach(() => {
  for (const pid of started.splice(0)) {
    if (alive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  }
});

/** A stand-in `codex` on PATH running `body` with PID_FILE set. */
async function fakeCodex(name: string, body: string): Promise<{ cwd: string; pidFile: string; configDir: string }> {
  const cwd = await mkdtemp(join(dir, `${name}-`));
  const pidFile = join(cwd, 'pids');
  const configDir = join(cwd, 'home');
  await mkdir(configDir, { recursive: true });
  const bin = join(binDir, name);
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, 'codex'), `#!/bin/sh\nPID_FILE='${pidFile}'\n${body}\n`, 'utf8');
  await chmod(join(bin, 'codex'), 0o755);
  process.env.PATH = `${bin}:${savedPath}`;
  return { cwd, pidFile, configDir };
}

function codexInput(cwd: string, configDir: string, signal: AbortSignal): RuntimeRunInput {
  return {
    prompt: 'Fix it', systemAppend: '', cwd, configDir,
    credential: { kind: 'api_key', secret: 'sk-test', provider: 'openai' } as never,
    mcpServers: {}, maxTurns: 5, maxBudgetUsd: null, resume: null, allowedTools: [], disallowedTools: [],
    signal, onEvent: () => {},
  };
}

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
    const outcome = await createCodexAdapter({ prepareHome: async () => {} }).run(codexInput(cwd, configDir, new AbortController().signal));
    const pids = await pidsIn(pidFile, 2, 0);
    expect(outcome.status).toBe('succeeded');
    expect(outcome.message).toContain('background sleep pids');
    for (const pid of pids) expect(alive(pid), `sleep ${pid} outlived the run`).toBe(false);
    // SIGTERM ends a sleep at once: no grace period was waited out.
    expect(Date.now() - t0).toBeLessThan(4_000);
  });

  it('ends Codex and its background commands at once when the run is cancelled', async () => {
    const { cwd, pidFile, configDir } = await fakeCodex('cancel', [
      'echo $$ >> "$PID_FILE"',
      'sleep 300 &',
      'echo $! >> "$PID_FILE"',
      'wait',
    ].join('\n'));
    const controller = new AbortController();
    const pending = createCodexAdapter({ prepareHome: async () => {} }).run(codexInput(cwd, configDir, controller.signal));
    const pids = await pidsIn(pidFile, 2);
    for (const pid of pids) expect(alive(pid)).toBe(true);
    const t0 = Date.now();
    controller.abort(new Error('cancelled'));
    const outcome = await pending;
    expect(outcome.status).toBe('failed');
    expect(outcome.error).toBe('aborted');
    for (const pid of pids) expect(alive(pid), `${pid} outlived the cancelled run`).toBe(false);
    expect(Date.now() - t0).toBeLessThan(4_000);
  });

  it('kills what ignores SIGTERM once the grace period is over', async () => {
    const { cwd, pidFile, configDir } = await fakeCodex('stubborn', [
      // An ignored signal stays ignored across exec: this sleep shrugs off SIGTERM.
      "(trap '' TERM; exec sleep 300) > /dev/null 2>&1 &",
      'echo $! >> "$PID_FILE"',
      'exit 0',
    ].join('\n'));
    const t0 = Date.now();
    await createCodexAdapter({ prepareHome: async () => {} }).run(codexInput(cwd, configDir, new AbortController().signal));
    const [pid] = await pidsIn(pidFile, 1, 0);
    expect(alive(pid!)).toBe(false);
    // SIGKILL came after the grace period, not before.
    expect(Date.now() - t0).toBeGreaterThanOrEqual(4_500);
  }, 15_000);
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
    const cwd = await mkdtemp(join(dir, 'claude-exit-'));
    const pidFile = join(cwd, 'pids');
    const outcome = await createClaudeCodeAdapter(queryStarting(`sleep 300 & echo $! >> '${pidFile}'; exit 0`))
      .run(claudeInput(cwd, new AbortController().signal));
    const pids = await pidsIn(pidFile, 1, 0);
    expect(outcome.status).toBe('succeeded');
    expect(alive(pids[0]!), 'the background sleep outlived the run').toBe(false);
  });

  it('ends the CLI and its background commands at once when the run is cancelled', async () => {
    const cwd = await mkdtemp(join(dir, 'claude-cancel-'));
    const pidFile = join(cwd, 'pids');
    const controller = new AbortController();
    const pending = createClaudeCodeAdapter(queryStarting(`echo $$ >> '${pidFile}'; sleep 300 & echo $! >> '${pidFile}'; wait`))
      .run(claudeInput(cwd, controller.signal));
    const pids = await pidsIn(pidFile, 2);
    for (const pid of pids) expect(alive(pid)).toBe(true);
    const t0 = Date.now();
    controller.abort(new Error('cancelled'));
    const outcome = await pending;
    expect(outcome.status).toBe('failed');
    for (const pid of pids) expect(alive(pid), `${pid} outlived the cancelled run`).toBe(false);
    expect(Date.now() - t0).toBeLessThan(4_000);
  });
});
