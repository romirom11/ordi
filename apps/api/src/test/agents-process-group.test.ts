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
 *
 * Every checkout here is a scratch directory inside AGENT_WORK_DIR, which the
 * tests point at their own temporary directory: the directory match refuses
 * any checkout outside it.
 */
import { afterEach, beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { query as sdkQuery, type Options, type SDKMessage, type SpawnedProcess } from '@anthropic-ai/claude-agent-sdk';
import { CODEX_SHELL_EXCLUDE, createCodexAdapter } from '../domains/agents/runtime/codex';
import { createClaudeCodeAdapter, type QueryFn } from '../domains/agents/runtime/claude-code';
import {
  GROUP_GRACE_MS, RUN_MARKER_ENV, createSweep, holdCheckout, newRunMarker, trackGroup, withRunMarker,
  type Kill, type ProcReader,
} from '../domains/agents/runtime/process-group';
import { env } from '../env';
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
let savedWorkDir: string;
/** Starts `sleep 300` detached (a session of its own), writes its pid to argv[2] and the marker it saw to argv[3]. */
let detachScript: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ordi-ord62-'));
  binDir = join(dir, 'bin');
  await mkdir(binDir, { recursive: true });
  savedPath = process.env.PATH;
  savedWorkDir = env.agentWorkDir;
  env.agentWorkDir = dir;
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
  env.agentWorkDir = savedWorkDir;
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
    const group = trackGroup(child, { marker });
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

describe.skipIf(!hasProc)('a daemon that erased its environment (Linux only: the sweep reads /proc)', () => {
  /**
   * As nginx or `redis-server --daemonize yes` do: start under the run's
   * marker, setsid, then run on with an empty environment (here a re-exec
   * with env {}), in `daemonCwd`. Writes the daemon's pid to `pidFile`.
   * The harness is tracked right after the spawn, as the adapters do, with
   * `checkout` when given: the directory match needs the leader's start time.
   */
  async function startDaemon(name: string, marker: string, daemonCwd: string, checkout?: string) {
    const { cwd, pidFile } = await scratch(name);
    const script = join(cwd, 'daemon.cjs');
    await writeFile(script, [
      "const { spawn } = require('node:child_process');",
      "const fs = require('node:fs');",
      "const sleep = ['/bin/sleep', '/usr/bin/sleep'].find((p) => fs.existsSync(p));",
      "const c = spawn(sleep, ['300'], { detached: true, stdio: 'ignore', env: {}, cwd: process.argv[3] });",
      "fs.appendFileSync(process.argv[2], c.pid + '\\n');",
      'c.unref();',
    ].join('\n'), 'utf8');
    const child = spawn(process.execPath, [script, pidFile, daemonCwd], {
      env: withRunMarker({ PATH: savedPath ?? '/usr/bin:/bin' }, marker), stdio: 'ignore', detached: true, cwd: daemonCwd,
    });
    const group = trackGroup(child, { marker, checkout });
    const exited = new Promise<void>((r) => child.once('exit', () => r()));
    const [pid] = await pidsIn(pidFile, 1);
    await exited;
    // The daemon really has no marker left to find it by.
    expect(readFileSync(`/proc/${pid}/environ`, 'utf8')).not.toContain(RUN_MARKER_ENV);
    return { group, pid: pid! };
  }

  it('survives the marker sweep alone: its environment no longer says whose it is', async () => {
    const marker = newRunMarker();
    const { cwd: checkout } = await scratch('daemon-control');
    const { group, pid } = await startDaemon('daemon-control-run', marker, checkout);
    await group.terminate();
    expect(alive(pid), 'the control case: only the directory gives the daemon away').toBe(true);
  });

  it('is ended when it works inside the run\'s checkout', async () => {
    const marker = newRunMarker();
    const { cwd: checkout } = await scratch('daemon-in');
    const sub = join(checkout, 'deep', 'er');
    await mkdir(sub, { recursive: true });
    const top = await startDaemon('daemon-in-run', marker, checkout, checkout);
    const deep = await startDaemon('daemon-in-run-deep', marker, sub);
    // The daemon below started after the first harness: the first run's end reaches it.
    await deep.group.terminate();
    await top.group.terminate();
    expect(alive(top.pid), 'a daemon in the checkout survived the sweep').toBe(false);
    expect(alive(deep.pid), 'a daemon below the checkout survived the sweep').toBe(false);
  });

  it('is left alone in a directory that only starts like the checkout, or when it carries another run\'s marker', async () => {
    const marker = newRunMarker();
    const { cwd: checkout } = await scratch('daemon-prefix');
    const sibling = `${checkout}c`;
    await mkdir(sibling, { recursive: true });
    const outside = await startDaemon('daemon-prefix-run', marker, sibling);
    // Another run's process in the same directory, environment intact: its marker says it is not ours.
    const { pidFile } = await scratch('daemon-other-run');
    const other = spawn(process.execPath, [detachScript, pidFile], {
      env: withRunMarker({ PATH: savedPath ?? '/usr/bin:/bin' }, newRunMarker()), stdio: 'ignore', detached: true, cwd: checkout,
    });
    const otherExited = new Promise<void>((r) => other.once('exit', () => r()));
    const [otherPid] = await pidsIn(pidFile, 1);
    await otherExited;
    const { group } = await startDaemon('daemon-prefix-mine', marker, sibling, checkout);
    await group.terminate();
    expect(alive(outside.pid), `${sibling} is not inside ${checkout}`).toBe(true);
    expect(alive(otherPid!), 'the sweep ended another run\'s process').toBe(true);
  });

  it("leaves the worker's own commands in the checkout alone, while it ends the daemon there", async () => {
    const marker = newRunMarker();
    const { cwd: checkout, pidFile } = await scratch('worker-own');
    // As workspace.ts runs git (another run's push on the same task): a
    // plain execFile child, not detached, in the checkout, with no marker,
    // and a helper of its own (git-remote-https, ssh) below it.
    const git = spawn('/bin/sh', ['-c', `sleep 300 & echo $! >> '${pidFile}'; echo $$ >> '${pidFile}'; wait`], {
      cwd: checkout, env: { PATH: savedPath ?? '/usr/bin:/bin' }, stdio: 'ignore',
    });
    try {
      const own = await pidsIn(pidFile, 2);
      const daemon = await startDaemon('worker-own-run', marker, checkout, checkout);
      await daemon.group.terminate();
      expect(alive(daemon.pid), 'the control case: the directory match was on').toBe(false);
      for (const pid of own) expect(alive(pid), `the worker's own command ${pid} was ended`).toBe(true);
    } finally {
      git.kill('SIGKILL');
    }
  });

  it('leaves alone a process that was already working in the checkout before the run began, while it ends the daemon there', async () => {
    const marker = newRunMarker();
    const { cwd: checkout } = await scratch('older');
    // As `docker exec <c> sh -c 'cd …/checkout && pnpm test'`: a session of
    // its own, no terminal, no run marker, in the checkout: it looks like a
    // daemon in every way but its start time.
    const sleep = ['/bin/sleep', '/usr/bin/sleep'].find((p) => existsSync(p))!;
    const older = spawn(sleep, ['300'], { detached: true, stdio: 'ignore', env: {}, cwd: checkout });
    older.unref();
    const olderPid = older.pid!;
    seen.add(olderPid);
    const olderStat = readFileSync(`/proc/${olderPid}/stat`, 'utf8');
    const olderInfo = olderStat.slice(olderStat.lastIndexOf(')') + 2).split(' ');
    expect(olderInfo[4], 'the control case: no controlling terminal').toBe('0');
    expect(olderInfo[2], 'the control case: a group of its own').toBe(String(olderPid));
    // Clock ticks are 10 ms: the harness must start in a later tick.
    await new Promise((r) => setTimeout(r, 50));
    const daemon = await startDaemon('older-run', marker, checkout, checkout);
    await daemon.group.terminate();
    expect(alive(daemon.pid), 'the control case: the directory match was on').toBe(false);
    expect(alive(olderPid), 'a process started before the run was ended by directory').toBe(true);
  });
});

/** A /proc of plain objects: `stat` lines, environments and directories per pid. */
interface FakeProc {
  state: string;
  pgrp: number;
  ppid?: number;
  /** tty_nr: 0 when the process has no controlling terminal. */
  tty?: number;
  start?: string;
  uid?: number;
  env?: string[];
  cwd?: string;
  tasks?: number[];
}

function fakeProc(procs: Map<number, FakeProc>) {
  const reads = { stat: 0, uid: 0, environ: 0, cwd: 0, tasks: 0, inFlight: 0, maxInFlight: 0 };
  const environRead: number[] = [];
  const get = (pid: number) => {
    const p = procs.get(pid);
    if (!p) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
    return p;
  };
  const timed = async <T>(fn: () => T): Promise<T> => {
    reads.inFlight++;
    reads.maxInFlight = Math.max(reads.maxInFlight, reads.inFlight);
    await new Promise((r) => setImmediate(r));
    reads.inFlight--;
    return fn();
  };
  const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
  const reader: ProcReader = {
    pids: async () => [...procs.keys()],
    stat: (pid) => timed(() => {
      reads.stat++;
      const p = get(pid);
      // Fields after comm: state ppid pgrp session tty tpgid flags minflt cminflt majflt cmajflt utime stime cutime cstime priority nice threads itreal starttime
      return `${pid} (fake (comm)) ${p.state} ${p.ppid ?? 1} ${p.pgrp} ${p.pgrp} ${p.tty ?? 0} -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${p.start ?? '100'} 0 0\n`;
    }),
    tasks: (pid) => timed(() => { reads.tasks++; return get(pid).tasks ?? [pid]; }),
    uid: (pid) => timed(() => { reads.uid++; return get(pid).uid ?? uid; }),
    environ: (pid, tid) => timed(() => {
      reads.environ++;
      environRead.push(tid ?? pid);
      const p = get(pid);
      // A process whose main thread exited reads empty through the main thread.
      if (p.state === 'Z' && tid === undefined) return Buffer.alloc(0);
      return Buffer.from((p.env ?? []).join('\0'));
    }),
    cwd: (pid) => timed(() => { reads.cwd++; const c = get(pid).cwd; if (!c) throw new Error('no cwd'); return c; }),
  };
  return { reader, reads, environRead };
}

/** Signals recorded, with what each does to the fake processes. */
function fakeKill(procs: Map<number, FakeProc>, effect: (pid: number, signal: NodeJS.Signals | 0) => void = () => {}) {
  const sent: Array<[number, NodeJS.Signals | 0]> = [];
  const kill: Kill = (pid, signal) => {
    if (signal !== 0) sent.push([pid, signal]);
    const alive = pid < 0
      ? [...procs.values()].some((p) => p.pgrp === -pid && p.state !== 'Z')
      : procs.has(pid);
    if (!alive) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
    effect(pid, signal);
  };
  return { kill, sent };
}

describe('the sweep, on a fake /proc', () => {
  const marker = newRunMarker();
  const entry = `${RUN_MARKER_ENV}=${marker}`;
  /** Ids above Linux's PID_MAX_LIMIT (2^22): no real process or group ever has one. */
  const PGID = 6_000_000;

  it('reads each process\'s environment and directory once, skips zombies on their stat line, and reads in parallel', async () => {
    const procs = new Map<number, FakeProc>();
    for (let i = 0; i < 200; i++) procs.set(5_000_000 + i, { state: 'S', pgrp: 1, env: ['PATH=/bin'], cwd: '/srv' });
    procs.set(5_000_500, { state: 'S', pgrp: 1, env: [entry], cwd: '/srv' });
    procs.set(5_000_501, { state: 'Z', pgrp: PGID });
    const { reader, reads } = fakeProc(procs);
    const scan = createSweep({ pgid: PGID, marker, checkoutRoot: '/work/checkout', leaderStart: 100 }, reader);
    const first = await scan();
    expect(first).toEqual({ group: false, marked: [5_000_500] });
    const afterFirst = { ...reads };
    // 201 live processes judged; the zombie only had its stat and task list read.
    expect(afterFirst.environ).toBe(201);
    expect(afterFirst.uid).toBe(201);
    expect(afterFirst.tasks).toBe(1);
    expect(reads.maxInFlight).toBeGreaterThan(1);
    expect(reads.maxInFlight).toBeLessThanOrEqual(16);
    await scan();
    await scan();
    expect(reads.environ).toBe(afterFirst.environ);
    expect(reads.cwd).toBe(afterFirst.cwd);
    expect(reads.uid).toBe(afterFirst.uid);
    // A new process under a reused pid (another start time) is judged afresh.
    procs.set(5_000_000, { state: 'S', pgrp: 1, env: [entry], start: '999' });
    expect((await scan()).marked).toEqual([5_000_000, 5_000_500]);
    expect(reads.environ).toBe(afterFirst.environ + 1);
  });

  it('counts a process whose main thread exited as alive, and reads it through a live thread', async () => {
    const procs = new Map<number, FakeProc>([
      [5_100_000, { state: 'Z', pgrp: 1, env: [entry], tasks: [5_100_000, 5_100_001] }],
      [5_100_010, { state: 'Z', pgrp: PGID, tasks: [5_100_010, 5_100_011] }],
      [5_100_020, { state: 'Z', pgrp: PGID, env: [entry] }],
    ]);
    const { reader, environRead } = fakeProc(procs);
    const left = await createSweep({ pgid: PGID, marker }, reader)();
    expect(left).toEqual({ group: true, marked: [5_100_000] });
    expect(environRead).toContain(5_100_001);
    // The plain zombie's environment was never read.
    expect(environRead).not.toContain(5_100_020);
  });

  it('matches an unmarked process by its directory, only inside the checkout', async () => {
    const procs = new Map<number, FakeProc>([
      [5_200_000, { state: 'S', pgrp: 1, env: ['nginx: master process'], cwd: '/work/checkout' }],
      [5_200_001, { state: 'S', pgrp: 1, env: [], cwd: '/work/checkout/app' }],
      [5_200_002, { state: 'S', pgrp: 1, env: [], cwd: '/work/checkoutx' }],
      [5_200_003, { state: 'S', pgrp: 1, env: [`${RUN_MARKER_ENV}=${newRunMarker()}`], cwd: '/work/checkout' }],
      [5_200_004, { state: 'S', pgrp: 1, env: [], cwd: '/', }],
      [5_200_005, { state: 'S', pgrp: 1, env: [], cwd: '/work/checkout', uid: 123_456 }],
    ]);
    const { reader } = fakeProc(procs);
    expect((await createSweep({ pgid: PGID, marker, checkoutRoot: '/work/checkout', leaderStart: 100 }, reader)()).marked).toEqual([5_200_000, 5_200_001]);
    expect((await createSweep({ pgid: PGID, marker }, reader)()).marked).toEqual([]);
  });

  it("never matches the worker's own group or its ancestors by directory", async () => {
    const workerGroup = 5_210_000;
    const parent = 5_210_001;
    const procs = new Map<number, FakeProc>([
      [process.pid, { state: 'S', pgrp: workerGroup, ppid: parent, env: [], cwd: '/work/checkout' }],
      [parent, { state: 'S', pgrp: 5_210_002, ppid: 1, env: [], cwd: '/work/checkout' }],
      // The worker's git and the helper git started: in the worker's group.
      [5_210_010, { state: 'S', pgrp: workerGroup, ppid: process.pid, env: ['PATH=/bin'], cwd: '/work/checkout' }],
      [5_210_011, { state: 'S', pgrp: workerGroup, ppid: 5_210_010, env: ['PATH=/bin'], cwd: '/work/checkout/.git' }],
      // The control: a daemon in a session of its own.
      [5_210_020, { state: 'S', pgrp: 5_210_020, env: [], cwd: '/work/checkout' }],
    ]);
    const { reader } = fakeProc(procs);
    expect((await createSweep({ pgid: PGID, marker, checkoutRoot: '/work/checkout', leaderStart: 100 }, reader)()).marked).toEqual([5_210_020]);
  });

  it('never matches a process with a controlling terminal by directory: a shell or an editor someone opened there', async () => {
    const procs = new Map<number, FakeProc>([
      [5_220_000, { state: 'S', pgrp: 5_220_000, tty: 34_816, env: [], cwd: '/work/checkout' }],
      [5_220_001, { state: 'S', pgrp: 5_220_001, tty: 34_817, env: ['HOME=/root'], cwd: '/work/checkout/src' }],
      [5_220_002, { state: 'S', pgrp: 5_220_002, tty: 0, env: [], cwd: '/work/checkout' }],
      // The marker still decides on its own: a marked process with a terminal is the run's.
      [5_220_003, { state: 'S', pgrp: 5_220_003, tty: 34_818, env: [entry], cwd: '/srv' }],
    ]);
    const { reader } = fakeProc(procs);
    expect((await createSweep({ pgid: PGID, marker, checkoutRoot: '/work/checkout', leaderStart: 100 }, reader)()).marked).toEqual([5_220_002, 5_220_003]);
  });

  it('never matches by directory a process that started before the harness leader', async () => {
    const procs = new Map<number, FakeProc>([
      // An operator's non-interactive `docker exec … pnpm test`, or the worker's git, already running.
      [5_225_000, { state: 'S', pgrp: 5_225_000, start: '99', env: [], cwd: '/work/checkout' }],
      [5_225_001, { state: 'S', pgrp: 5_225_001, start: '100', env: [], cwd: '/work/checkout' }],
      [5_225_002, { state: 'S', pgrp: 5_225_002, start: '101', env: [], cwd: '/work/checkout/app' }],
      // The marker still decides on its own, whatever the start time.
      [5_225_003, { state: 'S', pgrp: 5_225_003, start: '1', env: [entry], cwd: '/srv' }],
    ]);
    const { reader } = fakeProc(procs);
    expect((await createSweep({ pgid: PGID, marker, checkoutRoot: '/work/checkout', leaderStart: 100 }, reader)()).marked)
      .toEqual([5_225_001, 5_225_002, 5_225_003]);
    // Without the leader's start time there is no directory match at all.
    expect((await createSweep({ pgid: PGID, marker, checkoutRoot: '/work/checkout' }, reader)()).marked).toEqual([5_225_003]);
  });

  it("turns the directory match off when the leader's start time cannot be read", async () => {
    const checkout = realpathSync((await scratch('no-leader')).cwd);
    const daemon = 5_226_000;
    const procs = new Map<number, FakeProc>([[daemon, { state: 'S', pgrp: daemon, start: '500', env: [], cwd: join(checkout, 'app') }]]);
    const { reader } = fakeProc(procs);
    const { kill, sent } = fakeKill(procs, (pid, signal) => { if (pid === daemon && signal !== 0) procs.delete(daemon); });
    // The leader is gone before its stat line is read.
    await trackGroup({ pid: PGID + 40, kill: () => true }, { marker: newRunMarker(), checkout, proc: reader, kill }).terminate(100);
    expect(sent.some(([pid]) => pid === daemon), 'swept by directory with no start time to compare').toBe(false);
    // The control: with the leader readable, the same daemon is the run's.
    procs.set(PGID + 41, { state: 'Z', pgrp: PGID + 41, start: '50' });
    await trackGroup({ pid: PGID + 41, kill: () => true }, { marker: newRunMarker(), checkout, proc: reader, kill }).terminate(100);
    expect(sent).toContainEqual([daemon, 'SIGTERM']);
  });

  it("resolves terminate() with the directory match off when the worker's own directory is gone", async () => {
    const checkout = realpathSync((await scratch('cwd-gone')).cwd);
    const daemon = 5_227_000;
    const procs = new Map<number, FakeProc>([
      [PGID + 50, { state: 'Z', pgrp: PGID + 50, start: '50' }],
      [daemon, { state: 'S', pgrp: daemon, start: '500', env: [], cwd: join(checkout, 'app') }],
    ]);
    const { kill, sent } = fakeKill(procs, (pid, signal) => { if (pid === daemon && signal !== 0) procs.delete(daemon); });
    const group = trackGroup({ pid: PGID + 50, kill: () => true }, { marker: newRunMarker(), checkout, proc: fakeProc(procs).reader, kill });
    const cwd = vi.spyOn(process, 'cwd').mockImplementation(() => {
      throw Object.assign(new Error('ENOENT: no such file or directory, uv_cwd'), { code: 'ENOENT' });
    });
    try {
      await expect(group.terminate(100)).resolves.toBeUndefined();
    } finally {
      cwd.mockRestore();
    }
    expect(sent.some(([pid]) => pid === daemon), 'swept by directory with the check unfinished').toBe(false);
  });

  it('reads a process again on the next scan when judging it failed', async () => {
    const pid = 5_230_000;
    const procs = new Map<number, FakeProc>([[pid, { state: 'S', pgrp: 1, env: [entry] }]]);
    const { reader } = fakeProc(procs);
    let refuse = true;
    const flaky: ProcReader = {
      ...reader,
      environ: async (p, tid) => {
        if (refuse) { refuse = false; throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); }
        return reader.environ(p, tid);
      },
    };
    const scan = createSweep({ pgid: PGID, marker }, flaky);
    expect((await scan()).marked).toEqual([]);
    expect((await scan()).marked).toEqual([pid]);
  });

  it('does not match by directory in a checkout outside AGENT_WORK_DIR, nor in AGENT_WORK_DIR itself', async () => {
    const elsewhere = realpathSync(await mkdtemp(join(tmpdir(), 'ordi-ord62-outside-')));
    try {
      for (const checkout of ['/', realpathSync('/tmp'), elsewhere, realpathSync(env.agentWorkDir)]) {
        const daemon = 5_240_000;
        const procs = new Map<number, FakeProc>([
          // The leader, exited already (a zombie): its start time is still read.
          [PGID + 30, { state: 'Z', pgrp: PGID + 30, start: '50' }],
          [daemon, { state: 'S', pgrp: daemon, env: [], cwd: join(checkout, 'app') }],
        ]);
        const { kill, sent } = fakeKill(procs);
        await trackGroup({ pid: PGID + 30, kill: () => true }, { marker: newRunMarker(), checkout, proc: fakeProc(procs).reader, kill }).terminate(100);
        expect(sent.some(([pid]) => pid === daemon), `${checkout} was swept by directory`).toBe(false);
      }
    } finally {
      await rm(elsewhere, { recursive: true, force: true });
    }
  });

  it('leaves the directory match off while another run of this worker holds the checkout, with no harness of its own live', async () => {
    // Run B is preparing or publishing (its git in the checkout), so it has no group; run A ends.
    const shared = realpathSync((await scratch('held-checkout')).cwd);
    const daemon = 5_260_000;
    const procs = new Map<number, FakeProc>([
      [PGID + 20, { state: 'Z', pgrp: PGID + 20, start: '50' }],
      [PGID + 21, { state: 'Z', pgrp: PGID + 21, start: '50' }],
      [daemon, { state: 'S', pgrp: daemon, env: [], cwd: join(shared, 'app') }],
    ]);
    const { reader } = fakeProc(procs);
    const { kill, sent } = fakeKill(procs, (pid, signal) => { if (pid === daemon && signal !== 0) procs.delete(daemon); });
    const releaseA = holdCheckout(shared);
    const releaseB = holdCheckout(shared);
    try {
      await trackGroup({ pid: PGID + 20, kill: () => true }, { marker: newRunMarker(), checkout: shared, proc: reader, kill }).terminate(100);
      expect(sent.some(([pid]) => pid === daemon), 'a run ended a process that may be the other run\'s').toBe(false);
      releaseB();
      releaseB(); // a second release changes nothing
      await trackGroup({ pid: PGID + 21, kill: () => true }, { marker: newRunMarker(), checkout: shared, proc: reader, kill }).terminate(100);
      expect(sent).toContainEqual([daemon, 'SIGTERM']);
    } finally {
      releaseA();
      releaseB();
    }
  });

  it('leaves the directory match off while another run of this worker shares the checkout', async () => {
    const shared = realpathSync((await scratch('shared-checkout')).cwd);
    const daemon = 5_250_000;
    const procs = new Map<number, FakeProc>([
      [PGID + 10, { state: 'Z', pgrp: PGID + 10, start: '50' }],
      [PGID + 11, { state: 'Z', pgrp: PGID + 11, start: '50' }],
      [daemon, { state: 'S', pgrp: 1, env: [], cwd: join(shared, 'app') }],
    ]);
    const { reader } = fakeProc(procs);
    const { kill, sent } = fakeKill(procs, (pid, signal) => { if (pid === daemon && signal !== 0) procs.delete(daemon); });
    const a = trackGroup({ pid: PGID + 10, kill: () => true }, { marker: newRunMarker(), checkout: shared, proc: reader, kill });
    const b = trackGroup({ pid: PGID + 11, kill: () => true }, { marker: newRunMarker(), checkout: shared, proc: reader, kill });
    await a.terminate(100);
    expect(sent.some(([pid]) => pid === daemon), 'a run ended a process that may be the other run\'s').toBe(false);
    // Once it is the only run there, the checkout is its own again.
    await b.terminate(100);
    expect(sent).toContainEqual([daemon, 'SIGTERM']);
  });

  it('does not report the run ended on one empty scan: a child forked during it is still found', async () => {
    // The leader exits on SIGTERM; its trap starts a child that the next scan sees.
    const leader = 5_300_000;
    const child = 5_300_001;
    const procs = new Map<number, FakeProc>([[leader, { state: 'S', pgrp: PGID, env: [entry] }]]);
    const { reader } = fakeProc(procs);
    // The child is forked while scan 1 reads /proc: that scan does not list it, scan 2 does.
    let scans = 0;
    const counting: ProcReader = {
      ...reader,
      pids: async () => {
        scans++;
        if (scans === 1) { procs.set(child, { state: 'S', pgrp: 1, env: [entry] }); return [...procs.keys()].filter((p) => p !== child); }
        return reader.pids();
      },
    };
    const { kill, sent } = fakeKill(procs, (pid, signal) => {
      if (signal === 'SIGTERM' && pid === -PGID) procs.delete(leader);
      if (signal === 'SIGTERM' && pid === child) procs.delete(child);
    });
    await trackGroup({ pid: PGID, kill: () => true }, { marker, proc: counting, kill }).terminate(1_000);
    expect(sent).toContainEqual([child, 'SIGTERM']);
    expect(procs.has(child)).toBe(false);
  });

  it('sends the group SIGKILL only when the last scan saw the group alive', async () => {
    // The group ends on SIGTERM; a marked process that left it shrugs SIGTERM off.
    const stubborn = 5_400_000;
    const procs = new Map<number, FakeProc>([
      [PGID, { state: 'S', pgrp: PGID, env: [entry] }],
      [stubborn, { state: 'S', pgrp: 1, env: [entry] }],
    ]);
    const { reader } = fakeProc(procs);
    const { kill, sent } = fakeKill(procs, (pid, signal) => {
      if (pid === -PGID && signal === 'SIGTERM') procs.delete(PGID);
      if (pid === stubborn && signal === 'SIGKILL') procs.delete(stubborn);
    });
    await trackGroup({ pid: PGID, kill: () => true }, { marker, proc: reader, kill }).terminate(200);
    expect(sent).toContainEqual([stubborn, 'SIGKILL']);
    expect(sent).not.toContainEqual([-PGID, 'SIGKILL']);

    // The control: a group member that ignores SIGTERM gets the group SIGKILL.
    const PGID2 = PGID + 1;
    const procs2 = new Map<number, FakeProc>([[PGID2, { state: 'S', pgrp: PGID2 }]]);
    const fake2 = fakeKill(procs2, (pid, signal) => { if (pid === -PGID2 && signal === 'SIGKILL') procs2.delete(PGID2); });
    await trackGroup({ pid: PGID2, kill: () => true }, { marker, proc: fakeProc(procs2).reader, kill: fake2.kill }).terminate(200);
    expect(fake2.sent).toContainEqual([-PGID2, 'SIGKILL']);
  });

  it('keeps the group gone once a scan saw it empty: a new group under the same id never gets SIGKILL', async () => {
    const PGID3 = PGID + 3;
    // A marked process that left the group and shrugs SIGTERM off keeps the run open past the grace.
    const stubborn = 5_410_000;
    const procs = new Map<number, FakeProc>([
      [PGID3, { state: 'S', pgrp: PGID3, env: [entry] }],
      [stubborn, { state: 'S', pgrp: 1, env: [entry] }],
    ]);
    const { reader } = fakeProc(procs);
    // After a scan has seen the group empty, the leader's pid comes back as the leader of a new group, of someone else.
    let scans = 0;
    let reused = false;
    const reusing: ProcReader = {
      ...reader,
      pids: async () => {
        if (++scans >= 2 && !reused && !procs.has(PGID3)) { reused = true; procs.set(PGID3, { state: 'S', pgrp: PGID3, env: ['PATH=/bin'], start: '777' }); }
        return reader.pids();
      },
    };
    const { kill, sent } = fakeKill(procs, (pid, signal) => {
      if (pid === -PGID3 && signal === 'SIGTERM') procs.delete(PGID3);
      if (pid === stubborn && signal === 'SIGKILL') procs.delete(stubborn);
    });
    await trackGroup({ pid: PGID3, kill: () => true }, { marker, proc: reusing, kill }).terminate(200);
    expect(reused, 'the control case: the id was reused while the run was ending').toBe(true);
    expect(sent).toContainEqual([stubborn, 'SIGKILL']);
    expect(sent).not.toContainEqual([-PGID3, 'SIGKILL']);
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
