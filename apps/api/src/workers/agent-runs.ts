/**
 * Agent run worker (plan 2026-09-05-001, R14, R16, R26-R35): claims due
 * runs, prepares a checkout, drives the runtime adapter, streams events,
 * publishes the branch and reports back. It runs inside the API process or
 * as a process of its own; the only difference is the RunBackend it is
 * given, and nothing here touches the database, the encryption key or any
 * other secret of the API's - this is the process that executes code the
 * model wrote, so it holds only what the run in front of it needs.
 */
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { join, sep } from 'node:path';
import { mkdir, realpath } from 'node:fs/promises';
import { MCP_PRELOAD_PARAM, MCP_PRELOAD_RUN } from '@ordi/shared';
import { env } from '../env';
import { logger } from '../lib/logger';
import { SERVER_VERSION } from '../version';
import {
  runSubjectOf, SUPPORTED_RUN_SUBJECTS, type ClaimedRun, type ClaimOptions, type PublishOutcome, type RunBackend, type RunBundle,
} from '../domains/agents/run-backend';
import { AUTOMATION_REPORT_SCHEMA, runtimeAdapter, type RuntimeCredential, type RuntimeEvent, type RuntimeMcpServer, type RuntimeOutcome, type RuntimeUsage } from '../domains/agents/runtime';
import { allowedToolsFor, DISALLOWED_TOOLS, MCP_ONLY_DISALLOWED_TOOLS, READ_ONLY_DISALLOWED_TOOLS, READ_ONLY_TOOLS } from '../domains/agents/runtime/tools';
import type { RunEventType } from '../domains/agents/run-events';
import { redactPastedSecrets } from '../domains/agents/pasted-secrets';
import { PRIVATE_RESULT_TEXT, isPrivateTool, privateToolLine } from '../domains/agents/private-tools';
import { reviewLogPayload } from '../domains/agents/review-log';
import { addUsage, NOTHING_LEFT_USD } from '../domains/agents/runtime/usage';
import { holdCheckout } from '../domains/agents/runtime/process-group';
import { sweepCodexCredentials } from '../domains/agents/runtime/codex';

/** A value replaced with [redacted] in every string of a report (the brief's block id). */
function withoutValue<T>(value: T, secret: string): T {
  if (typeof value === 'string') return value.split(secret).join('[redacted]') as T;
  if (Array.isArray(value)) return value.map((v) => withoutValue(v, secret)) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, withoutValue(v, secret)])) as T;
  }
  return value;
}

/** Paths under the given directories, made relative to them, in every string of a report. */
function withoutDirectory<T>(value: T, ...dirs: string[]): T {
  if (typeof value === 'string') return dirs.reduce((s, d) => s.split(`${d}${sep}`).join(''), value as string) as T;
  if (Array.isArray(value)) return value.map((v) => withoutDirectory(v, ...dirs)) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, withoutDirectory(v, ...dirs)])) as T;
  }
  return value;
}
import {
  agentBranchHandle, cleanupWorkspace, explainPushError, holdsUnpublished, legacyCheckoutWarning, prepareReviewCheckout, prepareScratch, prepareWorkspace, pruneTaskDirs,
  publishWorkspace, readPullRequestTemplate, removeReviewDir, resetReviewHarness, runDirs, SESSION_RETENTION_DAYS, touchSubjectDir, type PruneGuards, type RunSubjectRef, type Workspace,
} from '../domains/agents/workspace';

const POLL_MS = 3_000;
/**
 * How long one claim waits for a run to be queued (plan 2026-11-28-001,
 * KTD9): the in-process worker is woken through the broadcaster, a
 * standalone one long-polls the claim endpoint.
 */
const CLAIM_WAIT_SECONDS = 25;
const HEARTBEAT_MS = 15_000;
const QUOTA_RETRY_DEFAULT_MS = 30 * 60_000;
const PRUNE_MS = 6 * 60 * 60_000;

export const workerId = `${hostname()}:${process.pid}`;
/** Run id → its execution: a run re-claimed while its last execution still cleans up is a second entry's owner. */
const inFlight = new Map<string, symbol>();
/** Woken when a run ends, so a worker at its concurrency claims again at once. */
const slotWaiters = new Set<() => void>();

/**
 * The MCP servers a run connects to: ordi, and the connector gateway for each
 * connector the agent may use, all with the run's token.
 *
 * No server is loaded in full (ORD-65). The brief has the agent call get_task
 * first, so ordi's core tools must be in the prompt on turn 1: ordi's URL
 * asks for `?preload=run`, and that connection lists the run's core tools
 * (mcpRunCoreTools) with `_meta["anthropic/alwaysLoad"]` (packages/mcp
 * annotations.ts); Claude Code finds every other tool with its tool search
 * when the task needs it. A server-wide alwaysLoad would put all ~95 schemas
 * into every turn instead.
 */
export function runMcpServers(base: string, token: string, connectors: readonly string[]): Record<string, RuntimeMcpServer> {
  const headers = { Authorization: `Bearer ${token}` };
  const servers: Record<string, RuntimeMcpServer> = {
    ordi: { type: 'http', url: `${base}/mcp?${MCP_PRELOAD_PARAM}=${MCP_PRELOAD_RUN}`, headers },
  };
  for (const slug of connectors) {
    servers[slug] = { type: 'http', url: `${base}/mcp-connectors/${slug}/mcp`, headers: { ...headers } };
  }
  return servers;
}

/**
 * Directories a run holds from the moment it takes them until it has cleaned
 * them up, by directory. The end of a run can queue the next one in the same
 * directory (a follow-up, a retry after a cancel) and wakes the workers, so
 * that run may be claimed while this one is still preparing or deleting the
 * checkout: it waits here before it takes the directory. A directory has one
 * active run at a time (a task's checkout is per agent since ORD-75, with one
 * active run per task and agent; a conversation, or an automation's schedule,
 * has one active run; an event's run has a directory of its own), so the runs that wait here are the next of the same line: the
 * agent's follow-up or retry, the conversation's next turn. Another agent on
 * the same task has a directory of its own and never waits here.
 *
 * A queue in arrival order: each run takes its place at once, chained after
 * the one before it, so of two runs waiting on one holder only the first goes
 * when it lets go. `tail` settles when every place so far has been given up,
 * in order; `holder` is the run id of the last place.
 */
const heldDirs = new Map<string, { tail: Promise<void>; holder: string }>();

interface Place {
  /** Settles when every run before this one has given up its place. */
  ready: Promise<void>;
  /** The run id of the place just before this one, if any. */
  before: string | null;
  /** Gives this place up: the next run goes once everything before it has gone too. */
  release: () => void;
}

/** Take a place in the directory's queue, at once. */
function takePlace(key: string, runId: string): Place {
  let release!: () => void;
  const mine = new Promise<void>((resolve) => { release = resolve; });
  const previous = heldDirs.get(key);
  const ready = previous?.tail ?? Promise.resolve();
  const tail = ready.then(() => mine);
  heldDirs.set(key, { tail, holder: runId });
  void tail.then(() => { if (heldDirs.get(key)?.tail === tail) heldDirs.delete(key); });
  return { ready, before: previous?.holder ?? null, release };
}

/** The holder the pruner's place carries: no run has this id. */
const PRUNER = 'the pruner';

/**
 * The pruner's side of the queue: it takes a directory's place only when no
 * run is in or waiting for it, at once and with no await between the check
 * and the take, so a run that comes meanwhile waits until the pruner is done.
 */
const pruneGuards = (backend: Pick<RunBackend, 'prunableAgentDirs'>, olderThan: Date): PruneGuards => ({
  agentDirsPrunable: (dirs) => backend.prunableAgentDirs(dirs, olderThan.toISOString()),
  whileHeld: async (workDir, fn) => {
    if (heldDirs.has(workDir)) return undefined;
    const place = takePlace(workDir, PRUNER);
    try {
      return await fn();
    } finally {
      place.release();
    }
  },
  holdsUnder: (dir) => [...heldDirs.keys()].some((key) => key.startsWith(dir + sep)),
});

/** How long a run waits for the previous run's hold on its directory before it gives up. */
const HOLD_WAIT_MS = 2 * 60_000;

interface WorkerTestHooks {
  /** Replaces cleanupWorkspace. */
  cleanup: typeof cleanupWorkspace;
  holdWaitMs: number;
  /** Called when a run starts waiting for the previous run's hold. */
  waiting: (runId: string) => void;
}

const defaultHooks: WorkerTestHooks = { cleanup: cleanupWorkspace, holdWaitMs: HOLD_WAIT_MS, waiting: () => {} };
let hooks: WorkerTestHooks = defaultHooks;

/** Test seam: a cleanup, a wait limit and a wait observer the test controls. */
export function setWorkerTestHooks(next: Partial<WorkerTestHooks> | null): void {
  hooks = { ...defaultHooks, ...(next ?? {}) };
}

/** True when every run before this place let go in time. */
async function waitForTurn(place: Place, runId: string): Promise<boolean> {
  if (!place.before) return true;
  hooks.waiting(runId);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), hooks.holdWaitMs); });
  try {
    return await Promise.race([place.ready.then(() => true as const), late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A credential of the run's bundle as the runtime takes it. A credential the
 * runtime rotated (a Codex subscription's refreshed tokens, ORD-70) replaces
 * the bundle's, for the rest of this run, and the stored one, for the runs after.
 */
function runtimeCredentialOf(backend: RunBackend, runId: string, cred: RunBundle['credentials'][number]): RuntimeCredential {
  return {
    provider: cred.provider as RuntimeCredential['provider'], kind: cred.kind, secret: cred.secret, baseUrl: cred.baseUrl ?? null,
    onRotated: async (secret) => {
      cred.secret = secret;
      await backend.saveCredential(runId, cred.id, secret);
    },
  };
}

/** Execute one claimed run end to end. Exported for tests, which inject a runtime adapter and a git runner. */
export async function executeRun(backend: RunBackend, claimed: ClaimedRun): Promise<void> {
  const runId = claimed.id;
  const execution = Symbol(runId);
  inFlight.set(runId, execution);
  let ws: Workspace | null = null;
  // A checkout whose push failed holds commits nobody else has: keep it for the retry.
  let keepCheckout = false;
  // Until the run has published, what is in the directory may be an earlier run's: it stays when this one ends early.
  let settled = false;
  // Resolved inside the try, so a run that names no subject fails like any
  // other bad run instead of escaping and holding its slot in inFlight.
  let subject: RunSubjectRef | null = null;
  let mcpOnly = false;
  // A review of a pull request: reads a checkout, reaches nothing, publishes nothing.
  let review = false;
  let releaseCheckout = (): void => {};
  // The run's place in its directory's queue, and whether it took the
  // directory: only then does it clean it up.
  let place: Place | null = null;
  let tookDir = false;
  // Liveness from claim to finish: a slow clone or push must not look like a
  // dead worker to the stale-run sweep.
  const liveness = setInterval(() => { void backend.touch(runId).catch(() => {}); }, 30_000);
  const log = (message: string) => backend.event(runId, 'log', { message });
  try {
    // A conversation's or an automation's run (plan 2026-11-28-001, R12, R13)
    // has no repository: it starts in a scratch directory of its own, with the
    // ordi MCP server and its connectors as its only tools, and publishes nothing.
    subject = runSubjectOf(claimed);
    review = subject.kind === 'pull_request';
    mcpOnly = !review && subject.kind !== 'task';
    // The harness home is outside the checkout, so nothing of it ends up in
    // the agent's commits, and per subject (a task's per agent) rather than
    // per run: the session transcript written there is what a follow-up, a
    // retry or a conversation's next turn resumes. A task's checkout is the
    // agent's own too (ORD-75): another agent on the task has its own, and
    // neither's prepare or cleanup touches the other's.
    const { workDir, harnessDir: configDir } = runDirs(subject, claimed.agentUserId);
    // The previous run in this directory may still be preparing or deleting it.
    place = takePlace(workDir, runId);
    if (!await waitForTurn(place, runId)) {
      // Given up at once, so the runs behind it do not wait on this one too.
      place.release();
      if (place.before === runId) {
        // This run's own earlier execution (it was parked or lost and claimed
        // again) still holds the directory. Failing would end the run that
        // execution is still finishing: the claim is left as it is, and the
        // earlier execution's end or the stale-run sweep settles it.
        await log('This run\'s previous execution on this worker has not let go of its directory; leaving the claim to it');
        return;
      }
      await backend.fail(runId, `The previous run in this directory has not finished within ${Math.round(hooks.holdWaitMs / 1000)} seconds; retry the run`);
      return;
    }
    // Cancelled while it waited: nothing to prepare.
    if (place.before && await backend.cancelRequested(runId).catch(() => false)) return;
    tookDir = true;
    // While this run holds the directory (prepare, harness, publish,
    // cleanup), the end of an earlier execution of it still finishing there
    // ends no process by its directory in it (ORD-62).
    releaseCheckout = holdCheckout(workDir);
    const bundle = await backend.prepare(runId);
    const { profile, agent, task, project, credentials } = bundle;
    // Project secrets for the runtime's environment, by variable name (secrets/service resolveRunSecrets).
    const secretEnv = Object.fromEntries((bundle.secrets ?? []).map((s) => [s.variable, s.value]));
    const secretValues = (bundle.secrets ?? []).map((s) => ({ variable: s.variable, value: s.value }));
    if (!credentials.length) {
      await backend.fail(runId, 'No active Claude credential; connect one under Settings → Agents');
      return;
    }

    const runtime = runtimeAdapter(bundle.runtime);
    // Codex cannot be held to MCP alone: its shell is always there.
    if ((mcpOnly || review) && bundle.runtime !== 'claude_code') {
      await backend.fail(runId, `A ${review ? 'review' : subject.kind} run needs the Claude Code runtime; switch the agent's runtime under Settings → Agents`);
      return;
    }
    let title = '';
    if (review) {
      if (!bundle.repo || !bundle.checkout) throw new Error('The review came without its repository');
      ws = { dir: await prepareReviewCheckout(subject, bundle.repo, bundle.checkout), repo: bundle.repo, branch: null, projectId: project?.id ?? '' };
      await log(`Checked out ${bundle.repo.fullName} at ${bundle.checkout.sha.slice(0, 12)}, to read only`);
    } else if (mcpOnly || !task || !project) {
      if (!mcpOnly) throw new Error('The run came without its task');
      ws = { dir: await prepareScratch(subject), repo: null, branch: null, projectId: '' };
    } else {
      // A new branch gets an English name from the cheapest model, whatever
      // language the task is written in; transliteration is the fallback. The
      // model gets the task without pasted secrets, as the run's brief does:
      // redacted before the cut, so a secret across it leaves no part behind.
      // The same title names the fallback branch, the commit and the pull
      // request, which are pushed and read back from `git log`.
      title = redactPastedSecrets(task.title);
      let suggestedSlug: string | null = null;
      if (!claimed.branch) {
        await mkdir(configDir, { recursive: true });
        const firstCred = credentials[0]!;
        suggestedSlug = await runtime.suggestBranchSlug({
          title, description: redactPastedSecrets(task.description).slice(0, 1500),
          credential: runtimeCredentialOf(backend, runId, firstCred), configDir,
        }).catch(() => null);
      }
      ws = await prepareWorkspace({
        taskId: task.id, agentUserId: claimed.agentUserId, projectId: project.id, projectKey: project.key, taskNumber: task.number, taskTitle: title,
        existingBranch: claimed.branch ?? null, suggestedSlug, agentName: agent.name, agentEmail: agent.email, repo: bundle.repo,
        // Another agent on the task: a new branch carries this agent's handle, so the two never push to one branch.
        branchHandle: bundle.otherAgentsOnTask ? agentBranchHandle(agent) : null,
        runId, forgeBranch: bundle.forgeBranch ?? null,
        // A secret an older API sent without its mark is like no other: nobody continues in this checkout.
        secretMarks: (bundle.secrets ?? []).map((s) => s.mark ?? randomUUID()),
      });
      if (ws.setAside) await log(`Commits an earlier run could not push are not this run's to publish; they were moved to ${ws.setAside} on this worker`);
      await log(ws.repo ? `${ws.reused ? 'Continuing the previous run\'s unpushed checkout of' : 'Checked out'} ${ws.repo.fullName} on ${ws.branch}` : 'No repository linked; working in a scratch directory');
      // The task's checkout from before ORD-75 is left as it is; work in it is recovered by hand.
      const legacy = await legacyCheckoutWarning(task.id).catch(() => null);
      if (legacy) await backend.event(runId, 'error', { message: legacy });
    }

    const started = await backend.start(runId, {
      branch: ws.branch, reused: Boolean(ws.reused), repoFullName: ws.repo?.fullName ?? null,
      pullRequestTemplate: ws.repo && !review ? await readPullRequestTemplate(ws.dir) : null,
      ...(ws.headSha ? { headSha: ws.headSha } : {}),
    });
    if (!started) return; // cancelled during preparation, or nothing left to do
    const token = started.token;
    // The briefs' block ids (ORD-61): kept out of the report as a secret
    // value, and a branch whose commits carry one is not pushed.
    const blockIds = started.blockIds ?? [];
    const forbiddenValues = [...secretValues, ...blockIds.map((value) => ({ variable: 'the brief\'s block id', value }))];
    const ref = task && project ? `${project.key}-${task.number}` : '';
    const base = backend.apiBase();
    // A review has no token of ordi's, so no server to use it on.
    const mcpServers = review || started.noTools ? {} : runMcpServers(base, token, bundle.connectors);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('timeout')), profile.maxRunMinutes * 60_000);
    const cancelPoll = setInterval(async () => {
      if (await backend.cancelRequested(runId).catch(() => false)) controller.abort(new Error('cancelled'));
    }, 5_000);

    let outcome: RuntimeOutcome | null = null;
    let usedCredentialId: string | null = null;
    // A review starts afresh every time (R25).
    let resume = review ? null : claimed.sessionId ?? null;
    let prompt = started.prompt;
    let answerSchema = started.answerSchema;
    /**
     * The brand tools' calls in this run (private-tools.ts): their results
     * are not sent at all, and the API rewrites their arguments again.
     */
    const privateCalls = new Set<string>();
    /** One runtime event into the run log. */
    const recordEvent = async (event: RuntimeEvent): Promise<void> => {
      if (event.type === 'assistant') for (const t of event.toolUses) if (isPrivateTool(t.name)) privateCalls.add(t.id);
      if (event.type === 'tool_use' && isPrivateTool(event.name) && event.toolUseId) privateCalls.add(event.toolUseId);
      const record = (type: RunEventType, payload: Record<string, unknown>) => backend.event(runId, type, review ? reviewLogPayload(type, payload) : payload);
      switch (event.type) {
        case 'init':
          if (!review) await backend.progress(runId, { sessionId: event.sessionId });
          await record('init', { sessionId: event.sessionId, model: event.model, mcpServers: event.mcpServers });
          break;
        case 'assistant': if (event.text || event.toolUses.length) await record('assistant', { text: event.text.slice(0, 8000), toolUses: event.toolUses.map((t) => ({ id: t.id, name: t.name })) }); break;
        case 'partial': if (event.text) await backend.event(runId, 'partial', { text: event.text.slice(0, 8000) }); break;
        case 'tool_use': await record('tool_use', { toolUseId: event.toolUseId, name: event.name, input: privateToolLine(event.name, event.input) ?? truncate(event.input) }); break;
        case 'tool_result': await record('tool_result', {
          toolUseId: event.toolUseId, text: event.toolUseId && privateCalls.has(event.toolUseId) ? PRIVATE_RESULT_TEXT : event.text.slice(0, 2000), isError: event.isError,
        }); break;
        case 'rate_limit': await backend.event(runId, 'rate_limit', { status: event.status, resetsAt: epochToIso(event.resetsAt), limitType: event.limitType }); break;
        case 'log': await record('log', { message: event.message }); break;
      }
    };
    const workspace = ws;
    /** Try the credential chain once; the last outcome is returned. */
    const attempt = async (): Promise<RuntimeOutcome> => {
      let last: RuntimeOutcome | null = null;
      for (const cred of credentials) {
        // A review's limit is for all its attempts together (R38).
        const left = review && profile.maxBudgetUsd != null ? profile.maxBudgetUsd - (last?.usage.costUsd ?? 0) : null;
        if (last && left !== null && left < NOTHING_LEFT_USD) return { ...last, status: 'failed', failure: 'max_budget', error: 'max_budget' };
        if (review && subject) await resetReviewHarness(subject);
        const before: RuntimeUsage | null = review ? (last as RuntimeOutcome | null)?.usage ?? null : null;
        usedCredentialId = cred.id;
        await log(`Starting ${bundle.runtime} with credential ${cred.id === credentials[0]!.id ? '(primary)' : '(fallback)'}`);
        last = await runtime.run({
          prompt, systemAppend: started.systemAppend, cwd: workspace.dir, configDir, credential: runtimeCredentialOf(backend, runId, cred),
          ...(review ? {} : { extraEnv: secretEnv }),
          model: profile.model, mcpServers, maxTurns: profile.maxTurns,
          // A review's limit is the project's, whoever pays (R38); an agent's own is an API key's.
          maxBudgetUsd: left ?? (cred.kind === 'api_key' ? profile.maxBudgetUsd : null),
          resume, allowedTools: review ? [...READ_ONLY_TOOLS] : allowedToolsFor(Object.keys(mcpServers), { mcpOnly }),
          disallowedTools: review ? READ_ONLY_DISALLOWED_TOOLS : mcpOnly ? MCP_ONLY_DISALLOWED_TOOLS : DISALLOWED_TOOLS,
          ...(review ? { readOnly: true, reportSchema: started.reportSchema } : {}),
          // An assistant turn ends with free text; an automation with its
          // report, which its owner reads in the Inbox (R14).
          ...(mcpOnly ? { builtInTools: false, ...(subject?.kind === 'automation' ? { reportSchema: AUTOMATION_REPORT_SCHEMA } : { structuredReport: false, ...(answerSchema ? { answerSchema } : {}) }) } : {}),
          // A person watches a conversation's answer come: it streams.
          ...(subject?.kind === 'conversation' ? { streamText: true } : {}),
          // A failed log write (a DB blip, a payload Postgres rejects, the
          // API unreachable for a moment) must not end the agent's session:
          // the line is lost, the run goes on.
          onEvent: async (event) => {
            try {
              await recordEvent(event);
            } catch (e) {
              logger.warn({ err: e, runId, eventType: event.type }, 'run event not recorded');
            }
          },
          signal: controller.signal,
        });
        // A review starts over on the next credential: its answer is one
        // session's, and its cost the sum. A session another run resumes
        // already counts its earlier turns.
        if (before) last = { ...last, usage: addUsage(before, last.usage) };
        if (last.sessionId && !review) resume = last.sessionId;
        if (last.status !== 'rate_limited') break;
        await log(`Credential ${cred.id} is rate limited${credentials.indexOf(cred) < credentials.length - 1 ? ', switching to the fallback' : ''}`);
      }
      return last!;
    };
    try {
      outcome = await attempt();
      // The session to resume is gone (another worker's disk, a pruned or
      // rebuilt volume): start over on the branch instead of failing.
      if (sessionLost(outcome) && claimed.sessionId) {
        await log(`Session ${claimed.sessionId} is not on this worker; starting a fresh one on the same branch`);
        resume = null;
        prompt = started.promptIfSessionLost;
        outcome = await attempt();
      }
      // The model could not be held to the answer's shape: ask once more, in its own words.
      if (answerSchema && outcome.status === 'failed' && outcome.failure === 'answer_shape' && !controller.signal.aborted) {
        await log('The answer did not take the shape asked for; asking again without it');
        answerSchema = undefined;
        resume = null;
        prompt = started.promptIfSessionLost;
        const spent = outcome.usage;
        outcome = await attempt();
        outcome = { ...outcome, usage: addUsage(spent, outcome.usage) };
      }
      // The pull request carries the report: never a brief's block id.
      for (const id of blockIds) if (outcome) outcome = withoutValue(outcome, id);
      // A review names files by where they are in the repository, not on this worker.
      if (review && outcome) outcome = withoutDirectory(outcome, await realpath(workspace.dir).catch(() => workspace.dir), workspace.dir);
    } finally {
      clearTimeout(timer);
      clearInterval(cancelPoll);
    }

    const refreshRepo = () => backend.repository(runId);
    const beforePush = (headSha: string) => backend.progress(runId, { headSha });
    // A run that stops early (limit, timeout, cancel, error) or pauses for
    // an answer (needs_input) must not lose what the agent already did: the
    // branch is pushed without a pull request, and the retry or the
    // follow-up continues on it with the same session. The checkout itself
    // is deleted when the run ends, so an unpushed commit would be gone by
    // the time the person replies.
    const preserveWork = async (): Promise<PublishOutcome> => {
      try {
        const kept = await publishWorkspace(workspace, { ref, title, summary: '', existingPrUrl: claimed.prUrl ?? null, openPullRequest: false, refreshRepo, forbiddenValues, beforePush });
        settled = true;
        if (kept.pushed) await log(`Pushed ${kept.commits ?? 'the'} commit(s) of unfinished work to ${workspace.branch}`);
        return { pushed: kept.pushed, prUrl: kept.prUrl, commits: kept.commits, error: null };
      } catch (e) {
        keepCheckout = true;
        const why = explainPushError((e as Error).message);
        await backend.event(runId, 'error', { message: `Could not push unfinished work: ${why}` });
        return { pushed: false, prUrl: null, commits: null, error: why };
      }
    };
    const aborted = controller.signal.aborted
      ? ((controller.signal.reason as Error | undefined)?.message === 'timeout' ? 'timeout' : 'cancelled')
      : null;

    let publish: PublishOutcome | null = null;
    if (mcpOnly || review) {
      // Nothing to publish: the run had no checkout of its own to change.
    } else if (aborted || outcome.status !== 'succeeded') {
      publish = await preserveWork();
    } else {
      const summary = outcome.report?.summary?.trim() || outcome.message?.trim() || 'Done.';
      try {
        const published = await publishWorkspace(workspace, {
          ref, title, summary, existingPrUrl: outcome.report?.prUrl ?? claimed.prUrl ?? null,
          verification: outcome.report?.verification ?? null, risks: outcome.report?.risks ?? null,
          taskUrl: bundle.taskUrl, refreshRepo, forbiddenValues, beforePush,
        });
        settled = true;
        if (published.pushed) await log(`Pushed ${published.commits ?? 'the'} commit(s) to ${workspace.branch}${published.prUrl ? `; pull request ${published.prUrl}` : ''}`);
        else if (workspace.repo) await log('No commits to push');
        publish = { pushed: published.pushed, prUrl: published.prUrl, commits: published.commits, error: null };
      } catch (e) {
        keepCheckout = true;
        const why = explainPushError((e as Error).message);
        await backend.event(runId, 'error', { message: `Publishing the branch failed: ${why}` });
        publish = { pushed: false, prUrl: null, commits: null, error: why };
      }
    }

    if (!aborted && outcome.status === 'rate_limited') {
      // The parked run resumes the same session on the same branch when the window resets.
      const retryAt = new Date(outcome.retryAt ?? Date.now() + QUOTA_RETRY_DEFAULT_MS);
      await backend.park(runId, {
        retryAt: retryAt.toISOString(), reason: outcome.error ?? 'Provider rate limit',
        // A review's transcript goes with its directory: it starts over.
        sessionId: review ? null : outcome.sessionId, branch: publish?.pushed ? workspace.branch : null,
        ...(review ? { usage: outcome.usage } : {}),
      });
      return;
    }
    // An assistant conversation's first exchange names it (R21), with the cheapest model.
    let conversationTitle: string | null = null;
    if (started.titleSource && !aborted && outcome.status === 'succeeded' && runtime.suggestConversationTitle) {
      const cred = credentials.find((c) => c.id === usedCredentialId) ?? credentials[0]!;
      conversationTitle = await runtime.suggestConversationTitle({
        message: started.titleSource, answer: outcome.message,
        credential: { provider: (cred as { provider?: string }).provider as RuntimeCredential['provider'], kind: cred.kind, secret: cred.secret, baseUrl: (cred as { baseUrl?: string | null }).baseUrl ?? null }, configDir,
      }).catch(() => null);
    }
    await backend.finish(runId, { outcome, usedCredentialId, aborted, publish, branch: workspace.branch, ...(conversationTitle ? { title: conversationTitle } : {}) });
  } catch (e) {
    logger.error({ err: e, runId }, 'agent run crashed');
    await backend.fail(runId, (e as Error).message).catch((err) => logger.error({ err, runId }, 'could not report the crashed run'));
  } finally {
    clearInterval(liveness);
    // Cleaned up before anything learns the run is over: the next run in
    // this directory, and a worker waiting for a free slot.
    if (subject && tookDir) {
      const ref = { taskId: subject.id, agentUserId: claimed.agentUserId };
      if (!review && !mcpOnly && !settled) keepCheckout ||= await holdsUnpublished(ref).catch(() => true);
      await (review ? removeReviewDir(subject) : mcpOnly ? touchSubjectDir(subject) : hooks.cleanup(ref, { keepCheckout })).catch(() => {});
    }
    place?.release();
    releaseCheckout();
    if (inFlight.get(runId) === execution) inFlight.delete(runId);
    for (const wake of slotWaiters) wake();
  }
}

/** The runtime could not find the transcript it was asked to resume (each adapter knows its runtime's words). */
export function sessionLost(outcome: RuntimeOutcome): boolean {
  return outcome.status === 'failed' && outcome.failure === 'session_lost';
}

/** The SDK reports reset times in epoch seconds; the log wants an instant it can format. */
function epochToIso(value: number | null): string | null {
  if (!value) return null;
  return new Date(value < 1e12 ? value * 1000 : value).toISOString();
}

function truncate(value: unknown): unknown {
  const text = JSON.stringify(value ?? null);
  if (text.length <= 2000) return value;
  return { truncated: text.slice(0, 2000) };
}

/** One poll: claim what fits, start it in the background. With `waitSeconds`, the claim waits for a run to be queued. */
export async function pollOnce(backend: RunBackend, opts: ClaimOptions = {}): Promise<number> {
  const free = env.agentWorkerConcurrency - inFlight.size;
  if (free <= 0) return 0;
  const claimed = await backend.claim(workerId, free, { subjects: SUPPORTED_RUN_SUBJECTS, ...opts });
  for (const run of claimed) void executeRun(backend, run);
  return claimed.length;
}

/** Resolves after `ms`, when a run ends, or when the signal aborts – whichever comes first. */
function pause(ms: number, signal: AbortSignal, untilSlot = false): Promise<void> {
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); slotWaiters.delete(done); signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    if (untilSlot) slotWaiters.add(done);
    signal.addEventListener('abort', done);
  });
}

/**
 * Claim, run, claim again. Each claim waits up to CLAIM_WAIT_SECONDS for a
 * run to be queued, so a queued conversation turn starts within a moment
 * without a tight poll. An API from before the long poll answers at once:
 * the loop then keeps the old pace.
 */
async function claimLoop(backend: RunBackend, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    if (env.agentWorkerConcurrency - inFlight.size <= 0) {
      await pause(POLL_MS, signal, true);
      continue;
    }
    const began = Date.now();
    try {
      const claimed = await pollOnce(backend, { waitSeconds: CLAIM_WAIT_SECONDS, signal });
      if (!claimed && Date.now() - began < 1_000) await pause(POLL_MS, signal);
    } catch (e) {
      if (signal.aborted) return;
      logger.error({ err: e }, 'agent worker poll failed');
      await pause(POLL_MS, signal);
    }
  }
}

export function startAgentRunsWorker(backend: RunBackend): () => void {
  let stopped = false;
  let runtimeAvailable = false;
  const beat = () => backend.heartbeat({
    workerId, concurrency: env.agentWorkerConcurrency, running: inFlight.size, runtimeAvailable, version: SERVER_VERSION,
  });
  void Promise.all([runtimeAdapter('claude_code').available(), runtimeAdapter('codex').available()]).then(([a, b]) => {
    runtimeAvailable = a.ok || b.ok;
    if (!a.ok) logger.warn({ error: a.error }, 'claude runtime unavailable');
    if (!b.ok) logger.warn({ error: b.error }, 'codex runtime unavailable');
  });
  void mkdir(env.agentWorkDir, { recursive: true }).catch((e) => logger.warn({ err: e, dir: env.agentWorkDir }, 'agent work dir unavailable'));
  // A worker that went down mid-call (a redeploy) left the Codex credential
  // in that call's harness home (ORD-70).
  void sweepCodexCredentials(join(env.agentWorkDir, 'tasks'))
    .then((n) => { if (n) logger.info({ removed: n }, 'removed Codex credentials left by a stopped worker'); })
    .catch((e) => logger.warn({ err: e }, 'codex credential sweep failed'));
  const stop = new AbortController();
  void claimLoop(backend, stop.signal);
  const heartbeat = setInterval(() => { if (!stopped) beat().catch((e) => logger.warn({ err: e }, 'agent worker heartbeat failed')); }, HEARTBEAT_MS);
  const prune = setInterval(() => { if (!stopped) pruneSessions(backend).catch(() => {}); }, PRUNE_MS);
  void beat().catch((e) => logger.warn({ err: e }, 'agent worker heartbeat failed'));
  void pruneSessions(backend).catch(() => {});
  logger.info({ workerId, concurrency: env.agentWorkerConcurrency, api: backend.apiBase() }, 'agent run worker started');
  return () => {
    stopped = true;
    stop.abort();
    clearInterval(heartbeat);
    clearInterval(prune);
  };
}

/**
 * Directories (checkout leftovers and session transcripts) whose last run is
 * SESSION_RETENTION_DAYS old go, on the database's word and never with
 * unpushed work (pruneTaskDirs).
 */
export async function pruneSessions(backend: Pick<RunBackend, 'prunableAgentDirs'>): Promise<number> {
  const olderThan = new Date(Date.now() - SESSION_RETENTION_DAYS * 86_400_000);
  const removed = await pruneTaskDirs(olderThan, pruneGuards(backend, olderThan));
  if (removed) logger.info({ removed }, 'agent task dirs pruned');
  return removed;
}

/** For tests and the status endpoint. */
export function inFlightRunIds(): string[] {
  return [...inFlight.keys()];
}
