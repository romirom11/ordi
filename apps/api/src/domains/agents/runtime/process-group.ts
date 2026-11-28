/**
 * A harness runs in a process group of its own (ORD-62), so whatever the
 * agent started in the background – a dev server, a watcher, a test runner
 * left behind – ends with the run instead of holding ports and files in the
 * checkout after it.
 *
 * The child is spawned with `detached: true`, which on POSIX makes it the
 * leader of a new session and process group whose id is its pid. Ending the
 * run signals `-pid`: the whole group, never a process found by name. Only
 * groups this code created are ever signalled, and the group gets SIGKILL
 * only while the last look saw it alive: a group id gone for seconds may
 * belong to another run's leader by then.
 *
 * A group is not enough on its own: a process may leave it. The Claude Code
 * CLI starts its Bash commands detached (a session of their own), and a
 * command may call setsid itself. So every run also carries a marker in its
 * environment, `ORDI_RUN_MARKER=<128 random bits>`, which every descendant
 * inherits across setsid and detach. Ending the run also signals each process
 * of the worker's own user whose environment holds exactly that entry: a
 * token unique to the run, never a name or a pattern.
 *
 * Some daemons erase that environment: nginx, redis, PostgreSQL and php-fpm
 * copy it to the heap and reuse its area for their process title, and their
 * daemon mode calls setsid too. For those there is a second, narrower match:
 * a process of the worker's user that carries no run marker at all and whose
 * working directory (`/proc/<pid>/cwd`, real path) is inside this run's own
 * checkout. It is partial: many daemons chdir to `/`, and those still escape.
 * It is off when another live run in this worker uses the same checkout (two
 * agents on one task). The full answer is a cgroup per run, which is a
 * separate security task.
 *
 * The worker itself and its ancestors are never matched.
 *
 * The sweep reads /proc, so it works where the worker runs: a Linux container.
 * Where there is no /proc (macOS in development) only the group is ended, and
 * a process that left the group survives the run there. /proc also tells a
 * zombie from a live process: a group whose only members are zombies (nobody
 * reaps orphans when the container has no init) counts as gone. A process
 * whose main thread exited while other threads run also shows as a zombie;
 * it counts as alive, and its environment is read through a live thread.
 *
 * The image runs as root, so "the worker's user" is every process. A scan is
 * kept cheap: zombies are skipped on their stat line alone, each process's
 * verdict is kept by (pid, start time) so its environment and directory are
 * read once, and reads run sixteen at a time. Nothing is reported gone until
 * two scans in a row, 50 ms apart, find nothing: a process that forks and
 * exits during one scan (a `trap '… &' TERM` handler) can hide its child.
 *
 * Where a group cannot be signalled (Windows, a fake child in a test) the
 * direct child is signalled instead.
 */
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { resolve, sep } from 'node:path';

/** How long a group has after SIGTERM before SIGKILL. */
export const GROUP_GRACE_MS = 5_000;
/** How long SIGKILL is given to take effect before the run moves on. */
const KILL_WAIT_MS = 1_000;
const POLL_MS = 50;
/** Scans in a row that must find nothing before the run counts as ended. */
const CLEAN_SCANS = 2;
/** /proc reads in flight at once. */
const READ_CONCURRENCY = 16;

/** The environment variable that marks every process of one run. Not a secret: an identifier. */
export const RUN_MARKER_ENV = 'ORDI_RUN_MARKER';
const MARKER_PREFIX = `${RUN_MARKER_ENV}=`;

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

/**
 * How the sweep reads processes: /proc in production, a fake in tests. Every
 * call may throw (the process exited, or is not ours to read); the sweep
 * skips that process. `tid` reads through one thread of the process.
 */
export interface ProcReader {
  pids(): Promise<number[]>;
  /** The raw stat line. */
  stat(pid: number): Promise<string>;
  /** Thread ids in /proc/<pid>/task. */
  tasks(pid: number): Promise<number[]>;
  uid(pid: number): Promise<number>;
  environ(pid: number, tid?: number): Promise<Buffer>;
  /** The real path of the working directory. */
  cwd(pid: number, tid?: number): Promise<string>;
}

const procPath = (pid: number, tid?: number) => (tid === undefined ? `/proc/${pid}` : `/proc/${pid}/task/${tid}`);
const numericNames = (names: string[]) => names.filter((n) => /^\d+$/.test(n)).map(Number);

export const realProc: ProcReader = {
  pids: async () => numericNames(await readdir('/proc')),
  stat: (pid) => readFile(`/proc/${pid}/stat`, 'utf8'),
  tasks: async (pid) => numericNames(await readdir(`/proc/${pid}/task`)),
  uid: async (pid) => (await stat(`/proc/${pid}`)).uid,
  environ: (pid, tid) => readFile(`${procPath(pid, tid)}/environ`),
  cwd: (pid, tid) => realpath(`${procPath(pid, tid)}/cwd`),
};

interface StatInfo { state: string; ppid: number; pgrp: number; start: string }

/** State, parent, group and start time of a process from its /proc stat line; null when it is unreadable. */
function parseStat(text: string): StatInfo | null {
  // `pid (comm) state ppid pgrp …`; comm may hold spaces and parentheses.
  // After comm, field 3 (state) is index 0, so field 22 (starttime) is 19.
  const close = text.lastIndexOf(')');
  if (close < 0) return null;
  const fields = text.slice(close + 2).trim().split(' ');
  const ppid = Number(fields[1]);
  const pgrp = Number(fields[2]);
  const start = fields[19];
  if (!fields[0] || !Number.isInteger(pgrp) || !Number.isInteger(ppid) || !start) return null;
  return { state: fields[0], ppid, pgrp, start };
}

/** Zombie (Z) or dead (X): it holds nothing unless other threads still run. */
function looksDead(state: string): boolean {
  return state === 'Z' || state === 'X';
}

function environEntries(environ: Buffer): string[] {
  return environ.toString('utf8').split('\0');
}

/** `dir` is `root` or inside it; `/a/b` is not inside `/a/bc`. */
function isInside(dir: string, root: string): boolean {
  return dir === root || dir.startsWith(root.endsWith(sep) ? root : root + sep);
}

/** Run `fn` over `items`, at most `limit` at once. */
async function eachLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const item = items[next++]!;
      await fn(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
}

/** The worker and its ancestors, read once: never matched by the sweep. */
async function workerLineage(proc: ProcReader): Promise<Set<number>> {
  const out = new Set<number>([process.pid]);
  let pid = process.pid;
  for (let i = 0; i < 64 && pid > 1; i++) {
    let info: StatInfo | null;
    try { info = parseStat(await proc.stat(pid)); } catch { break; }
    if (!info || info.ppid <= 0 || out.has(info.ppid)) break;
    out.add(info.ppid);
    pid = info.ppid;
  }
  return out;
}

export interface SweepTarget {
  /** The run's group id. */
  pgid: number;
  /** The run's ORDI_RUN_MARKER value. */
  marker?: string;
  /** Real path of the run's checkout: matches unmarked processes working in it. */
  checkoutRoot?: string;
}

export interface Survivors {
  /** Some process in the group is alive (zombies do not count). */
  group: boolean;
  /** Live processes of this user that belong to the run: its marker, or no marker and a directory in its checkout. */
  marked: number[];
}

/**
 * What is left of one run, read through `proc`. Keeps each process's verdict
 * by (pid, start time), so repeated scans read only stat lines for processes
 * already judged. Every read may race with a process exiting (ENOENT, ESRCH)
 * or be refused (EACCES): that process is skipped, never an error.
 */
export function createSweep(target: SweepTarget, proc: ProcReader = realProc) {
  const entry = target.marker ? `${MARKER_PREFIX}${target.marker}` : null;
  const root = target.checkoutRoot && target.checkoutRoot !== sep ? target.checkoutRoot : null;
  const verdicts = new Map<number, { start: string; match: boolean }>();
  let lineage: Promise<Set<number>> | null = null;

  /** Does a live process of this user belong to the run? Read once per process. */
  const judge = async (pid: number, tid: number | undefined): Promise<boolean> => {
    if (!entry && !root) return false;
    if ((await proc.uid(pid)) !== myUid) return false;
    const env = environEntries(await proc.environ(pid, tid));
    if (entry && env.includes(entry)) return true;
    if (!root) return false;
    // Another run's process, or one of ours that kept its environment: the marker decides, not the directory.
    if (env.some((e) => e.startsWith(MARKER_PREFIX))) return false;
    return isInside(await proc.cwd(pid, tid), root);
  };

  return async function scan(): Promise<Survivors> {
    lineage ??= workerLineage(proc);
    const skip = await lineage;
    let pids: number[];
    try { pids = await proc.pids(); } catch { return { group: false, marked: [] }; }
    const seen = new Set<number>();
    let group = false;
    const marked: number[] = [];
    await eachLimit(pids.filter((p) => !skip.has(p)), READ_CONCURRENCY, async (pid) => {
      try {
        const info = parseStat(await proc.stat(pid));
        if (!info) return;
        // A thread other than the main one: environment and directory are read through it.
        let tid: number | undefined;
        if (looksDead(info.state)) {
          const others = (await proc.tasks(pid)).filter((t) => t !== pid);
          if (!others.length) return;
          tid = others[0];
        }
        seen.add(pid);
        if (info.pgrp === target.pgid) group = true;
        let v = verdicts.get(pid);
        if (!v || v.start !== info.start) {
          let match = false;
          try { match = await judge(pid, tid); } catch { /* gone or not ours to read */ }
          v = { start: info.start, match };
          verdicts.set(pid, v);
        }
        if (v.match) marked.push(pid);
      } catch { /* gone or not ours to read */ }
    });
    for (const pid of verdicts.keys()) if (!seen.has(pid)) verdicts.delete(pid);
    return { group, marked: marked.sort((a, b) => a - b) };
  };
}

/** The same sweep, synchronous and uncached, for the worker's exit hook. */
function sweepSync(target: SweepTarget): number[] {
  const entry = target.marker ? `${MARKER_PREFIX}${target.marker}` : null;
  const root = target.checkoutRoot && target.checkoutRoot !== sep ? target.checkoutRoot : null;
  if (!entry && !root) return [];
  let names: string[];
  try { names = readdirSync('/proc'); } catch { return []; }
  const marked: number[] = [];
  for (const pid of numericNames(names)) {
    if (pid === process.pid || pid === process.ppid) continue;
    try {
      const info = parseStat(readFileSync(`/proc/${pid}/stat`, 'utf8'));
      if (!info) continue;
      let tid: number | undefined;
      if (looksDead(info.state)) {
        tid = numericNames(readdirSync(`/proc/${pid}/task`)).find((t) => t !== pid);
        if (tid === undefined) continue;
      }
      if (statSync(`/proc/${pid}`).uid !== myUid) continue;
      const env = environEntries(readFileSync(`${procPath(pid, tid)}/environ`));
      if (entry && env.includes(entry)) { marked.push(pid); continue; }
      if (!root || env.some((e) => e.startsWith(MARKER_PREFIX))) continue;
      if (isInside(realpathSync(`${procPath(pid, tid)}/cwd`), root)) marked.push(pid);
    } catch { /* gone or not ours to read */ }
  }
  return marked;
}

export type Kill = (pid: number, signal: NodeJS.Signals | 0) => void;
const realKill: Kill = (pid, signal) => { process.kill(pid, signal); };

function signalPid(kill: Kill, pid: number, signal: NodeJS.Signals): void {
  try { kill(pid, signal); } catch { /* gone */ }
}

interface LiveGroup { marker?: string; checkout?: string }
/** Groups started and not yet seen gone: killed if the worker itself exits. */
const live = new Map<number, LiveGroup>();
let exitHookInstalled = false;

/** True when another live group, of another run, works in the same checkout. */
function checkoutShared(pgid: number, g: LiveGroup): boolean {
  if (!g.checkout) return false;
  for (const [other, o] of live) {
    if (other !== pgid && o.checkout === g.checkout && o.marker !== g.marker) return true;
  }
  return false;
}

function realRoot(checkout: string | undefined, sync: true): string | undefined;
function realRoot(checkout: string | undefined, sync: false): Promise<string | undefined>;
function realRoot(checkout: string | undefined, sync: boolean): string | undefined | Promise<string | undefined> {
  if (!checkout) return sync ? undefined : Promise.resolve(undefined);
  // The worker's own directory inside the checkout would make the worker's
  // other children look like the run's: no directory match then.
  const usable = (root: string) => (isInside(process.cwd(), root) ? undefined : root);
  if (sync) {
    try { return usable(realpathSync(checkout)); } catch { return undefined; }
  }
  return realpath(checkout).then(usable, () => undefined);
}

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  // Detached groups do not get the terminal's or the container's signal with
  // the worker, so a worker that exits takes its runs' processes with it.
  process.on('exit', () => {
    const groups = [...live];
    for (const [pgid, g] of groups) {
      try { process.kill(-pgid, 'SIGKILL'); } catch { /* gone, or not a group here */ }
      if (!procAvailable()) continue;
      const checkoutRoot = checkoutShared(pgid, g) ? undefined : realRoot(g.checkout, true);
      for (const pid of sweepSync({ pgid, marker: g.marker, checkoutRoot })) signalPid(realKill, pid, 'SIGKILL');
    }
  });
}

/**
 * Signal every process in the group. 'gone' when the group has no process
 * left (ESRCH), 'unsupported' when this platform cannot signal a group.
 */
function signalGroup(kill: Kill, pgid: number, signal: NodeJS.Signals | 0): 'sent' | 'gone' | 'unsupported' {
  try {
    kill(-pgid, signal);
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

export interface ProcessGroup {
  /** The group id: the leader's pid, or undefined when the spawn gave none. */
  readonly pgid: number | undefined;
  /**
   * SIGTERM to the group and to every process of the run found by the sweep,
   * SIGKILL after `graceMs` to whatever is left. Resolves once nothing is
   * left (or SIGKILL had its moment). Called again, it returns the same
   * promise: a group is ended once.
   */
  terminate(graceMs?: number): Promise<void>;
}

export interface TrackOptions {
  /** The ORDI_RUN_MARKER value the child was spawned with. */
  marker?: string;
  /** The run's checkout: unmarked processes working inside it are the run's too. */
  checkout?: string;
  /** For tests: how processes are read. Given, the sweep runs on any platform. */
  proc?: ProcReader;
  /** For tests: how signals are sent. */
  kill?: Kill;
}

/**
 * Track a child spawned with `detached: true` as the leader of its own group.
 * Without a marker or a checkout only the group is ended.
 */
export function trackGroup(child: Pick<ChildProcess, 'pid' | 'kill'>, opts: TrackOptions = {}): ProcessGroup {
  const pgid = typeof child.pid === 'number' && child.pid > 0 ? child.pid : undefined;
  const kill = opts.kill ?? realKill;
  const proc = opts.proc ?? (procAvailable() ? realProc : null);
  const checkout = opts.checkout ? resolve(opts.checkout) : undefined;
  const liveGroup: LiveGroup = { marker: opts.marker, checkout };
  if (pgid !== undefined) {
    installExitHook();
    live.set(pgid, liveGroup);
  }
  const canSweep = Boolean(proc && (opts.marker || checkout));
  const killChild = (signal: NodeJS.Signals) => {
    try { child.kill(signal); } catch { /* already gone */ }
  };
  let ending: Promise<void> | null = null;

  return {
    pgid,
    terminate(graceMs = GROUP_GRACE_MS) {
      ending ??= (async () => {
        if (pgid === undefined) {
          killChild('SIGTERM');
          return;
        }
        try {
          const sent = signalGroup(kill, pgid, 'SIGTERM');
          if (sent === 'unsupported') {
            // No groups here: the direct child is all that can be reached.
            killChild('SIGTERM');
            const timer = setTimeout(() => killChild('SIGKILL'), graceMs);
            timer.unref();
            return;
          }
          // Without a sweep, a group already gone leaves nothing to wait for.
          if (sent === 'gone' && !canSweep) return;

          let survivors: () => Promise<Survivors>;
          if (proc) {
            // Decided now, while this group is still in `live`: off when another run shares the checkout.
            const checkoutRoot = checkoutShared(pgid, liveGroup) ? undefined : await realRoot(checkout, false);
            survivors = createSweep({ pgid, marker: opts.marker, checkoutRoot }, proc);
          } else {
            survivors = async () => ({ group: signalGroup(kill, pgid, 0) === 'sent', marked: [] });
          }

          /** Wait until nothing is left; signal what turns up meanwhile. */
          const waitGone = async (ms: number, signal: NodeJS.Signals): Promise<{ gone: boolean; groupAlive: boolean }> => {
            const deadline = Date.now() + ms;
            const signalled = new Set<number>();
            let clean = 0;
            for (;;) {
              const left = await survivors();
              for (const pid of left.marked) {
                if (!signalled.has(pid)) { signalled.add(pid); signalPid(kill, pid, signal); }
              }
              if (!left.group && left.marked.length === 0) {
                if (++clean >= CLEAN_SCANS) return { gone: true, groupAlive: false };
              } else {
                clean = 0;
              }
              if (Date.now() >= deadline) return { gone: false, groupAlive: left.group };
              await new Promise((r) => setTimeout(r, POLL_MS));
            }
          };

          const afterTerm = await waitGone(graceMs, 'SIGTERM');
          if (afterTerm.gone) return;
          // A group seen gone may have an id that is another run's by now.
          if (afterTerm.groupAlive) signalGroup(kill, pgid, 'SIGKILL');
          await waitGone(KILL_WAIT_MS, 'SIGKILL');
        } finally {
          live.delete(pgid);
        }
      })();
      return ending;
    },
  };
}
