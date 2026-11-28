/**
 * A harness runs in a process group of its own (ORD-62), so whatever the
 * agent started in the background – a dev server, a watcher, a test runner
 * left behind – ends with the run instead of holding ports and files in the
 * checkout after it.
 *
 * The child is spawned with `detached: true`, which on POSIX makes it the
 * leader of a new session and process group whose id is its pid. Ending the
 * run signals `-pid`: the whole group, never a process found by name. Only
 * groups this code created are ever signalled.
 *
 * A group is not enough on its own: a process may leave it. The Claude Code
 * CLI starts its Bash commands detached (a session of their own), and a
 * command may call setsid itself. So every run also carries a marker in its
 * environment, `ORDI_RUN_MARKER=<128 random bits>`, which every descendant
 * inherits across setsid and detach. Ending the run also signals each process
 * of the worker's own user whose environment holds exactly that entry: a
 * token unique to the run, never a name or a pattern. The worker's own pid is
 * never among them.
 *
 * The sweep reads /proc, so it works where the worker runs: a Linux container.
 * Where there is no /proc (macOS in development) only the group is ended, and
 * a process that left the group survives the run there. /proc also tells a
 * zombie from a live process: a group whose only members are zombies (nobody
 * reaps orphans when the container has no init) counts as gone.
 *
 * Where a group cannot be signalled (Windows, a fake child in a test) the
 * direct child is signalled instead.
 */
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';

/** How long a group has after SIGTERM before SIGKILL. */
export const GROUP_GRACE_MS = 5_000;
/** How long SIGKILL is given to take effect before the run moves on. */
const KILL_WAIT_MS = 1_000;
const POLL_MS = 50;

/** The environment variable that marks every process of one run. Not a secret: an identifier. */
export const RUN_MARKER_ENV = 'ORDI_RUN_MARKER';

/** A fresh marker for one harness process: 128 random bits, hex. */
export function newRunMarker(): string {
  return randomBytes(16).toString('hex');
}

/** The harness environment with the run's marker in it (it wins over any value already there). */
export function withRunMarker(env: Record<string, string | undefined>, marker: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) out[k] = v;
  out[RUN_MARKER_ENV] = marker;
  return out;
}

let procChecked: boolean | undefined;
/** True where processes can be read from /proc (Linux). */
export function procAvailable(): boolean {
  procChecked ??= process.platform === 'linux' && existsSync('/proc/self/stat') && existsSync('/proc/self/environ');
  return procChecked;
}

const myUid = typeof process.getuid === 'function' ? process.getuid() : -1;

/** State and group of a process from its /proc stat line; null when it is unreadable. */
function parseStat(text: string): { state: string; pgrp: number } | null {
  // `pid (comm) state ppid pgrp …`; comm may hold spaces and parentheses.
  const close = text.lastIndexOf(')');
  if (close < 0) return null;
  const fields = text.slice(close + 2).split(' ');
  const pgrp = Number(fields[2]);
  if (!fields[0] || !Number.isInteger(pgrp)) return null;
  return { state: fields[0], pgrp };
}

/** A zombie (Z) or dead (X) process holds nothing: it only waits to be reaped. */
function isDead(state: string): boolean {
  return state === 'Z' || state === 'X';
}

function hasEntry(environ: Buffer, entry: string): boolean {
  // Entries are NUL-separated; the marker must be a whole entry, not a substring.
  return environ.toString('utf8').split('\0').includes(entry);
}

function otherPids(names: string[]): number[] {
  const pids: number[] = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid !== process.pid) pids.push(pid);
  }
  return pids;
}

interface Survivors {
  /** Some process in the group is alive (zombies do not count). */
  group: boolean;
  /** Live processes of this user that carry the run's marker. */
  marked: number[];
}

/**
 * What is left of a run, read from /proc. Every read may race with a process
 * exiting (ENOENT, ESRCH) or be refused (EACCES): that process is skipped,
 * never an error.
 */
async function survivorsFromProc(pgid: number, marker: string | undefined): Promise<Survivors> {
  const entry = marker ? `${RUN_MARKER_ENV}=${marker}` : null;
  let names: string[];
  try { names = await readdir('/proc'); } catch { return { group: false, marked: [] }; }
  let group = false;
  const marked: number[] = [];
  for (const pid of otherPids(names)) {
    try {
      const info = parseStat(await readFile(`/proc/${pid}/stat`, 'utf8'));
      if (!info || isDead(info.state)) continue;
      if (info.pgrp === pgid) group = true;
      if (!entry) continue;
      if ((await stat(`/proc/${pid}`)).uid !== myUid) continue;
      if (hasEntry(await readFile(`/proc/${pid}/environ`), entry)) marked.push(pid);
    } catch { /* gone or not ours to read */ }
  }
  return { group, marked };
}

/** The same sweep, synchronous, for the worker's exit hook. */
function markedPidsSync(marker: string): number[] {
  const entry = `${RUN_MARKER_ENV}=${marker}`;
  let names: string[];
  try { names = readdirSync('/proc'); } catch { return []; }
  const marked: number[] = [];
  for (const pid of otherPids(names)) {
    try {
      const info = parseStat(readFileSync(`/proc/${pid}/stat`, 'utf8'));
      if (!info || isDead(info.state)) continue;
      if (statSync(`/proc/${pid}`).uid !== myUid) continue;
      if (hasEntry(readFileSync(`/proc/${pid}/environ`), entry)) marked.push(pid);
    } catch { /* gone or not ours to read */ }
  }
  return marked;
}

function signalPid(pid: number, signal: NodeJS.Signals): void {
  try { process.kill(pid, signal); } catch { /* gone */ }
}

/** Groups started and not yet seen gone, with their marker: killed if the worker itself exits. */
const live = new Map<number, string | undefined>();
let exitHookInstalled = false;

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  // Detached groups do not get the terminal's or the container's signal with
  // the worker, so a worker that exits takes its runs' processes with it.
  process.on('exit', () => {
    for (const [pgid, marker] of live) {
      try { process.kill(-pgid, 'SIGKILL'); } catch { /* gone, or not a group here */ }
      if (marker && procAvailable()) for (const pid of markedPidsSync(marker)) signalPid(pid, 'SIGKILL');
    }
  });
}

/**
 * Signal every process in the group. 'gone' when the group has no process
 * left (ESRCH), 'unsupported' when this platform cannot signal a group.
 */
function signalGroup(pgid: number, signal: NodeJS.Signals | 0): 'sent' | 'gone' | 'unsupported' {
  try {
    process.kill(-pgid, signal);
    return 'sent';
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return 'gone';
    // Something in the group we may not signal (a setuid binary): it is
    // still there, so the group counts as alive.
    if (code === 'EPERM') return 'sent';
    return 'unsupported';
  }
}

/** What is left of the run: from /proc where there is one, else from the group signal alone. */
async function survivors(pgid: number, marker: string | undefined): Promise<Survivors> {
  if (procAvailable()) return survivorsFromProc(pgid, marker);
  return { group: signalGroup(pgid, 0) === 'sent', marked: [] };
}

export interface ProcessGroup {
  /** The group id: the leader's pid, or undefined when the spawn gave none. */
  readonly pgid: number | undefined;
  /**
   * SIGTERM to the group and to every process carrying the run's marker,
   * SIGKILL after `graceMs` to whatever is left. Resolves once nothing is
   * left (or SIGKILL had its moment). Called again, it returns the same
   * promise: a group is ended once.
   */
  terminate(graceMs?: number): Promise<void>;
}

/**
 * Track a child spawned with `detached: true` as the leader of its own group.
 * `marker` is the ORDI_RUN_MARKER value the child was spawned with; without
 * one only the group is ended.
 */
export function trackGroup(child: Pick<ChildProcess, 'pid' | 'kill'>, marker?: string): ProcessGroup {
  const pgid = typeof child.pid === 'number' && child.pid > 0 ? child.pid : undefined;
  if (pgid !== undefined) {
    installExitHook();
    live.set(pgid, marker);
  }
  const killChild = (signal: NodeJS.Signals) => {
    try { child.kill(signal); } catch { /* already gone */ }
  };
  let ending: Promise<void> | null = null;

  /** Wait until nothing is left; SIGTERM what turns up meanwhile. True when nothing is left. */
  const waitGone = async (ms: number, signal: NodeJS.Signals, signalled: Set<number>): Promise<boolean> => {
    const deadline = Date.now() + ms;
    for (;;) {
      const left = await survivors(pgid!, marker);
      for (const pid of left.marked) {
        if (!signalled.has(pid)) { signalled.add(pid); signalPid(pid, signal); }
      }
      if (!left.group && left.marked.length === 0) return true;
      if (Date.now() >= deadline) return false;
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  };

  return {
    pgid,
    terminate(graceMs = GROUP_GRACE_MS) {
      ending ??= (async () => {
        if (pgid === undefined) {
          killChild('SIGTERM');
          return;
        }
        try {
          const sent = signalGroup(pgid, 'SIGTERM');
          if (sent === 'unsupported') {
            // No groups here: the direct child is all that can be reached.
            killChild('SIGTERM');
            const timer = setTimeout(() => killChild('SIGKILL'), graceMs);
            timer.unref();
            return;
          }
          // Without a sweep, a group already gone leaves nothing to wait for.
          if (sent === 'gone' && !(marker && procAvailable())) return;
          if (await waitGone(graceMs, 'SIGTERM', new Set())) return;
          signalGroup(pgid, 'SIGKILL');
          await waitGone(KILL_WAIT_MS, 'SIGKILL', new Set());
        } finally {
          live.delete(pgid);
        }
      })();
      return ending;
    },
  };
}
