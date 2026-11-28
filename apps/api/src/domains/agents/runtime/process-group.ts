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
 * The worker runs in a Linux container. Where a group cannot be signalled
 * (Windows, a fake child in a test) the direct child is signalled instead.
 */
import type { ChildProcess } from 'node:child_process';

/** How long a group has after SIGTERM before SIGKILL. */
export const GROUP_GRACE_MS = 5_000;
/** How long SIGKILL is given to take effect before the run moves on. */
const KILL_WAIT_MS = 1_000;
const POLL_MS = 50;

/** Groups started and not yet seen gone: killed if the worker itself exits. */
const live = new Set<number>();
let exitHookInstalled = false;

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  // Detached groups do not get the terminal's or the container's signal with
  // the worker, so a worker that exits takes its runs' groups with it.
  process.on('exit', () => {
    for (const pgid of live) {
      try { process.kill(-pgid, 'SIGKILL'); } catch { /* gone, or not a group here */ }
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

/** Resolves true once the group is gone, false when `ms` passed first. */
async function waitGone(pgid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (signalGroup(pgid, 0) !== 'sent') return true;
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

export interface ProcessGroup {
  /** The group id: the leader's pid, or undefined when the spawn gave none. */
  readonly pgid: number | undefined;
  /**
   * SIGTERM to the group now, SIGKILL after `graceMs` if anything is left.
   * Resolves once the group is gone (or SIGKILL had its moment). Called again,
   * it returns the same promise: a group is ended once.
   */
  terminate(graceMs?: number): Promise<void>;
}

/** Track a child spawned with `detached: true` as the leader of its own group. */
export function trackGroup(child: Pick<ChildProcess, 'pid' | 'kill'>): ProcessGroup {
  const pgid = typeof child.pid === 'number' && child.pid > 0 ? child.pid : undefined;
  if (pgid !== undefined) {
    installExitHook();
    live.add(pgid);
  }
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
          const sent = signalGroup(pgid, 'SIGTERM');
          if (sent === 'gone') return;
          if (sent === 'unsupported') {
            // No groups here: the direct child is all that can be reached.
            killChild('SIGTERM');
            const timer = setTimeout(() => killChild('SIGKILL'), graceMs);
            timer.unref();
            return;
          }
          if (await waitGone(pgid, graceMs)) return;
          signalGroup(pgid, 'SIGKILL');
          await waitGone(pgid, KILL_WAIT_MS);
        } finally {
          live.delete(pgid);
        }
      })();
      return ending;
    },
  };
}

