/**
 * Codex runtime (plan 2026-09-05-001, KTD3). Drives `codex exec --json` as a
 * child process, one per run, with a rebuilt environment (R34).
 *
 * Three credential modes in one adapter:
 *  - api_key  + baseUrl=null  → native OpenAI (env OPENAI_API_KEY)
 *  - api_key  + baseUrl=URL   → custom OpenAI-compatible proxy via
 *    CODEX_HOME/config.toml [model_providers.ordi_custom] (docs: config-advanced)
 *  - subscription             → ChatGPT plan via CODEX_HOME/auth.json
 *    (produced by `codex login` on an admin machine; the UI pastes its content)
 *
 * Per-run isolation: CODEX_HOME and HOME both point at the agent's harness
 * dir on the task (tasks/<taskId>/agents/<agentUserId>/harness, sibling of
 * its checkout), the same place claude-code.ts uses for CLAUDE_CONFIG_DIR. Never replay env secrets into the agent's commits.
 * A subscription's auth.json is there only while a call runs (ORD-70): see
 * removeCodexCredential.
 */
import { execFile as execFileCb } from 'node:child_process';
import { rmSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rename, stat, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { RULES_UPDATE_HEADING } from '@ordi/shared';
import { promisify } from 'node:util';
import { spawn } from 'node:child_process';
import { logger } from '../../../lib/logger';
import { newRunMarker, trackGroup, withRunMarker } from './process-group';
import { createCodexEventReader, jsonFromAnswer, readCodexEvents } from './codex-events';
import {
  AGENT_REPORT_SCHEMA, parseReport, withExtraEnv,
  type RuntimeAdapter, type RuntimeCredential, type RuntimeOutcome, type RuntimeRunInput, type RuntimeUsage,
} from './types';

const execFile = promisify(execFileCb);

/** Custom provider id used in the generated config.toml. */
export const CODEX_CUSTOM_PROVIDER_ID = 'ordi_custom';
/** Env var that carries the custom provider's token. */
export const CODEX_CUSTOM_TOKEN_ENV = 'ORDI_CODEX_TOKEN';

/** Build a minimal env for the codex child. Caller writes files into configDir before spawn. */
export function buildCodexEnv(credential: RuntimeCredential, configDir: string): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: configDir,
    CODEX_HOME: configDir,
    LANG: process.env.LANG ?? 'C.UTF-8',
    TERM: 'dumb',
    NO_COLOR: '1',
    CI: '1',
  };
  if (process.env.TMPDIR) env.TMPDIR = process.env.TMPDIR;

  if (credential.kind === 'subscription') {
    // Subscription: auth.json is written by prepareCodexHome(); force file store.
    env.CODEX_AUTH_FILE = join(configDir, CODEX_AUTH_FILE);
  } else if (credential.baseUrl) {
    env[CODEX_CUSTOM_TOKEN_ENV] = credential.secret;
  } else {
    env.OPENAI_API_KEY = credential.secret;
  }
  return env;
}

/** Write CODEX_HOME files for this run: config.toml for custom baseUrl, auth.json for subscription. */
export async function prepareCodexHome(
  credential: RuntimeCredential,
  configDir: string,
  model?: string | null,
): Promise<void> {
  await mkdir(configDir, { recursive: true });

  if (credential.kind === 'subscription') {
    // The secret is the JSON content of ~/.codex/auth.json (after `codex login`).
    // Validate it is JSON before writing; codex expects an object with tokens.
    let parsed: unknown;
    try {
      parsed = JSON.parse(credential.secret);
    } catch {
      throw new Error('Subscription secret must be valid JSON (the content of ~/.codex/auth.json)');
    }
    if (!parsed || typeof parsed !== 'object') throw new Error('Subscription secret must be a JSON object');
    await writePrivateFile(join(configDir, CODEX_AUTH_FILE), JSON.stringify(parsed));
    credentialHomes.add(configDir);
    // Force file-based store so codex reads the file we just wrote.
    await writeFile(join(configDir, 'config.toml'), 'cli_auth_credentials_store = "file"\n', 'utf8');
    return;
  }

  if (credential.baseUrl) {
    // Custom OpenAI-compatible gateway via [model_providers.ordi_custom]
    // Reserved ids openai/ollama/lmstudio cannot be overridden, so use ordi_custom.
    const modelLine = model ? `model = ${tomlString(model)}\n` : '';
    const config = [
      modelLine ? modelLine.trimEnd() : null,
      `model_provider = ${tomlString(CODEX_CUSTOM_PROVIDER_ID)}`,
      ``,
      `[model_providers.${CODEX_CUSTOM_PROVIDER_ID}]`,
      `name = "Ordi Custom"`,
      `base_url = ${tomlString(credential.baseUrl)}`,
      `env_key = ${tomlString(CODEX_CUSTOM_TOKEN_ENV)}`,
      `wire_api = "responses"`,
      `requires_openai_auth = true`,
    ].filter((l): l is string => l !== null).join('\n') + '\n';
    await writeFile(join(configDir, 'config.toml'), config, 'utf8');
    return;
  }

  // Native OpenAI via OPENAI_API_KEY: no config.toml needed, but ensure no stale
  // custom provider file interferes (a retried run may switch credential).
  await rm(join(configDir, 'config.toml'), { force: true }).catch(() => {});
  await rm(join(configDir, CODEX_AUTH_FILE), { force: true }).catch(() => {});
}

/** The subscription credential's file in CODEX_HOME. */
export const CODEX_AUTH_FILE = 'auth.json';

/** The harness homes this process wrote a credential into and has not removed it from yet. */
const credentialHomes = new Set<string>();

/**
 * Writes `content` readable by its owner alone: to a new 0600 file beside
 * `path`, renamed over it, so a file already there never keeps a wider mode.
 */
export async function writePrivateFile(path: string, content: string): Promise<void> {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await rename(tmp, path);
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

/** A JSON value with its object keys sorted: what is the same credential however Codex orders it. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * The auth.json Codex left, when it is not the credential it was given: it
 * refreshed the tokens and wrote the new ones back. Null when it is the same,
 * or not a credential at all.
 */
export function rotatedCodexCredential(given: string, left: string): string | null {
  let now: unknown;
  try { now = JSON.parse(left); } catch { return null; }
  if (!now || typeof now !== 'object' || Array.isArray(now)) return null;
  let before: unknown = null;
  try { before = JSON.parse(given); } catch { /* not JSON: anything valid is new */ }
  return canonicalJson(now) === canonicalJson(before) ? null : JSON.stringify(now);
}

/**
 * Removes a subscription's auth.json from CODEX_HOME once the call that
 * needed it is over – a run, however it ended, a verify or a branch name –
 * so a later command in that harness home, or anything that reads the volume,
 * finds no credential there (ORD-70). Every call writes it afresh from the
 * stored credential (prepareCodexHome); tokens Codex refreshed during the
 * call are handed to `credential.onRotated` first, so the stored one is
 * current.
 *
 * Not sooner: Codex reads it again before it refreshes a token (it reloads
 * the stored auth and refuses the refresh when it is gone, as for a sign-out)
 * and writes the new tokens back to it, so a run that outlived its access
 * token would fail. While the run goes on, its own commands can still read
 * the file: only Codex's sandbox could deny them a path, and in the worker's
 * container that sandbox does not start (bubblewrap gets no user namespace).
 */
export async function removeCodexCredential(configDir: string, credential?: RuntimeCredential): Promise<void> {
  const path = join(configDir, CODEX_AUTH_FILE);
  // A refresh during the call rotated the tokens: the stored credential
  // gets the new ones first, or the next call replays a spent refresh token.
  if (credential?.kind === 'subscription' && credential.onRotated) {
    const left = await readFile(path, 'utf8').catch(() => null);
    const rotated = left === null ? null : rotatedCodexCredential(credential.secret, left);
    if (rotated) {
      await credential.onRotated(rotated).catch((e) => {
        logger.warn({ err: e, configDir }, 'codex rotated its subscription tokens and they could not be saved; the next call may need the credential reconnected');
      });
    }
  }
  await rm(path, { force: true }).then(() => { credentialHomes.delete(configDir); }, (e) => {
    logger.warn({ err: e, configDir }, 'codex credential not removed');
  });
}

/**
 * At once, for a worker that is going down: every credential this process
 * wrote and a call has not removed yet. Runs still going lose theirs; the
 * process is exiting with them.
 */
export function removeCodexCredentialsNow(): void {
  for (const dir of credentialHomes) {
    try { rmSync(join(dir, CODEX_AUTH_FILE), { force: true }); } catch { /* the start sweep has it */ }
  }
  credentialHomes.clear();
}

/**
 * How old an auth.json under the work dir must be before a worker starting
 * up removes it: past the longest run a profile allows (maxRunMinutes, at
 * most 24 h) and a margin. A younger one may be a live run's on another
 * worker that shares the volume.
 */
export const CODEX_CREDENTIAL_SWEEP_AGE_MS = (24 * 60 + 60) * 60_000;

/**
 * Removes the auth.json files a worker that went down mid-call left in the
 * harness homes under `tasksRoot` (ORD-70): each agent's on a task
 * (tasks/<id>/agents/<agent>/harness) and the one every agent shared before
 * ORD-75 (tasks/<id>/harness). Only files older than `olderThanMs`: every
 * call writes its own afresh. Returns how many went.
 */
export async function sweepCodexCredentials(tasksRoot: string, olderThanMs = CODEX_CREDENTIAL_SWEEP_AGE_MS, now = Date.now()): Promise<number> {
  const names = (dir: string) => readdir(dir).catch(() => [] as string[]);
  let removed = 0;
  for (const task of await names(tasksRoot)) {
    const agents = join(tasksRoot, task, 'agents');
    const homes = [join(tasksRoot, task, 'harness'), ...(await names(agents)).map((a) => join(agents, a, 'harness'))];
    for (const home of homes) {
      const path = join(home, CODEX_AUTH_FILE);
      const info = await stat(path).catch(() => null);
      if (!info?.isFile() || info.mtimeMs > now - olderThanMs) continue;
      await rm(path, { force: true }).then(() => { removed += 1; }, (e) => logger.warn({ err: e, path }, 'codex credential not swept'));
    }
  }
  return removed;
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

// ---------------------------------------------------------------------------
// Invocation
// ---------------------------------------------------------------------------

/** Environment variables a model-run command never sees (glob patterns, as Codex reads them). */
export const CODEX_SHELL_EXCLUDE: readonly string[] = ['OPENAI_API_KEY', 'CODEX_API_KEY', CODEX_CUSTOM_TOKEN_ENV, 'ORDI_MCP_*'];

/**
 * The run policy, as config keys rather than shortcut flags. The image
 * installs the latest Codex CLI on purpose, and shortcuts come and go between
 * releases (`--full-auto` did); config keys are what the CLI documents and
 * what `exec resume` accepts as well. codexPreflight() proves this host's CLI
 * still takes every one of them before a run depends on it.
 */
export const CODEX_POLICY: readonly string[] = [
  // Nobody is there to approve a command mid-run.
  '-c', 'approval_policy="never"',
  // Writes stay in the checkout. Reads do not: a command may read the whole
  // filesystem, CODEX_HOME included. That is why the MCP bearers are not in
  // config.toml (appendMcpServers); a subscription's auth.json is, for as
  // long as the run lasts (removeCodexCredential). Where Codex's sandbox
  // cannot start, as in the worker's container, CODEX_NO_SANDBOX takes this
  // key's place and the container is the boundary (codexPolicy, ORD-77).
  '-c', 'sandbox_mode="workspace-write"',
  // The network, as Claude Code has in the same container: installing
  // dependencies and running the project's checks are part of the work. The
  // container is the boundary for both runtimes (docs/architecture-decisions.md).
  '-c', 'sandbox_workspace_write.network_access=true',
  // Commands inherit the run's environment – which is how the project secrets
  // an agent may use (SECRET_<NAME>) reach them – minus the platform's own
  // credentials: the provider key and the MCP bearers. Codex itself still
  // reads them; the shell it runs for the model does not.
  // ORDI_RUN_MARKER is not excluded: the commands must carry it, or a
  // command that leaves Codex's process group would outlive the run (ORD-62).
  '-c', `shell_environment_policy.exclude=${JSON.stringify(CODEX_SHELL_EXCLUDE)}`,
];

/**
 * The policy of the helper calls – credential verify and branch naming. They
 * read text people wrote (a task title and description) and run beside the
 * credential in CODEX_HOME, so they get the least: read-only, no network, and
 * an empty working directory of their own. Same config keys as the run policy,
 * so one preflight covers both. Where the sandbox cannot start, neither
 * read-only nor the network can be held (codexPolicy): what is left is the
 * empty directory and the container.
 */
export const CODEX_HELPER_POLICY: readonly string[] = [
  '-c', 'approval_policy="never"',
  '-c', 'sandbox_mode="read-only"',
  '-c', `shell_environment_policy.exclude=${JSON.stringify(CODEX_SHELL_EXCLUDE)}`,
];

type CodexPolicy = 'run' | 'helper';

/**
 * What runs and helper calls get in place of their sandbox_mode where Codex's
 * sandbox cannot start (ORD-77). On Linux that sandbox is bubblewrap, which
 * needs an unprivileged user namespace, and Docker's default seccomp profile
 * refuses one: every command the model ran failed with "bwrap: No permissions
 * to create a new namespace". There the worker's container is the sandbox,
 * as it is for Claude Code. The other keys stay: approval_policy, the
 * environment exclusions, and network access as runs have it today.
 */
export const CODEX_NO_SANDBOX = 'sandbox_mode="danger-full-access"';

/** The policy one call gets: the sandboxed one, or the same with CODEX_NO_SANDBOX where the sandbox cannot start. */
export function codexPolicy(policy: CodexPolicy, sandbox: boolean): string[] {
  const keys = policy === 'run' ? CODEX_POLICY : CODEX_HELPER_POLICY;
  return sandbox ? [...keys] : keys.map((k) => (k.startsWith('sandbox_mode=') ? CODEX_NO_SANDBOX : k));
}

/**
 * The namespaces bubblewrap sets up for a command – user (mapped to root),
 * mount and pid – created once, as an unprivileged process. That is what
 * Docker's default seccomp profile and a host that forbids unprivileged user
 * namespaces refuse.
 */
export const CODEX_SANDBOX_PROBE: readonly string[] = ['unshare', '--user', '--map-root-user', '--mount', '--pid', '--fork', 'true'];

export interface CodexSandboxCheck { sandbox: boolean; reason: string }

/**
 * Whether Codex's own sandbox can start on this host. Off Linux it is the
 * platform's (Seatbelt on macOS) and always used. On Linux the probe answers;
 * a host without `unshare` to ask keeps the sandbox, as before.
 */
export async function checkCodexSandbox(
  run: (cmd: string, args: string[], opts: { timeout: number }) => Promise<unknown> = execFile,
  platform: NodeJS.Platform = process.platform,
): Promise<CodexSandboxCheck> {
  if (platform !== 'linux') return { sandbox: true, reason: `the ${platform} sandbox needs no user namespace` };
  const [cmd, ...args] = CODEX_SANDBOX_PROBE;
  try {
    await run(cmd!, args, { timeout: 5_000 });
    return { sandbox: true, reason: 'unprivileged user namespaces are allowed' };
  } catch (e) {
    const err = e as { code?: unknown; stderr?: string; message?: string };
    if (err.code === 'ENOENT') return { sandbox: true, reason: 'unshare is not installed, so the probe could not run' };
    const why = firstLine(err.stderr ?? '') || firstLine(err.message ?? '') || 'the probe failed';
    return { sandbox: false, reason: `unprivileged user namespaces are refused (${why}); the container is the sandbox` };
  }
}

let sandboxCheck: Promise<boolean> | null = null;

/** checkCodexSandbox once per process, logged once. */
export function codexSandboxAvailable(): Promise<boolean> {
  sandboxCheck ??= checkCodexSandbox().then(({ sandbox, reason }) => {
    logger.info({ codexSandbox: sandbox ? 'on' : 'off', reason }, sandbox
      ? "Codex runs in its own sandbox"
      : 'Codex runs with sandbox_mode="danger-full-access": its sandbox cannot start here');
    return sandbox;
  });
  return sandboxCheck;
}

/**
 * A TOML basic string, the form `-c key=value` parses its value in. Codex
 * falls back to the raw text when the value is not valid TOML, so every
 * character TOML refuses in a basic string is escaped (controls, DEL), and a
 * lone surrogate, which no TOML string can hold, becomes U+FFFD. Newlines,
 * quotes and backslashes in the value survive exactly.
 */
export function tomlBasicString(value: string): string {
  let out = '"';
  for (const ch of value) {
    const cp = ch.codePointAt(0)!;
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (cp < 0x20 || cp === 0x7f) out += `\\u${cp.toString(16).padStart(4, '0')}`;
    else if (cp >= 0xd800 && cp <= 0xdfff) out += '\uFFFD';
    else out += ch;
  }
  return `${out}"`;
}

/**
 * The trusted instructions as a config override (ORD-61): Codex sends
 * `developer_instructions` as a developer message, apart from the user
 * message that carries the brief. It is one argv element and no shell is
 * involved, so the value needs no quoting beyond TOML's own.
 */
export function codexDeveloperInstructions(text: string): string[] {
  return ['-c', `developer_instructions=${tomlBasicString(text)}`];
}

/** The options of one `codex exec` (or `exec resume`) call, without its positionals. */
function codexExecOptions(model?: string | null, policy: CodexPolicy = 'run', outputSchema?: string | null, developerInstructions?: string | null, sandbox = true): string[] {
  return [
    '--json',
    // The worker owns the working directory: an empty scratch dir for a
    // project without a repository, CODEX_HOME for checks. Neither is a git
    // repository Codex would trust on its own.
    '--skip-git-repo-check',
    ...codexPolicy(policy, sandbox),
    // Codex sends developer_instructions when it builds a thread's first
    // context only: `exec resume` with other instructions still sends the
    // ones the thread started with (seen on 0.172.0 against a local fake
    // Responses server). A resumed run passes them anyway, for whatever
    // context Codex rebuilds later; rules that changed reach the thread in
    // the prompt (withRulesUpdate).
    ...(developerInstructions ? codexDeveloperInstructions(developerInstructions) : []),
    ...(model ? ['--model', model] : []),
    // The final answer is held to the report schema, as Claude's json_schema outputFormat is.
    ...(outputSchema ? ['--output-schema', outputSchema] : []),
  ];
}

/**
 * Arguments for `codex exec`, fresh or resumed. Options follow the
 * subcommand they belong to (`exec resume` takes its own), and `--` keeps a
 * prompt that starts with a dash from being read as one.
 */
export function codexExecArgs(opts: { prompt: string; model?: string | null; resume?: string | null; policy?: CodexPolicy; outputSchema?: string | null; developerInstructions?: string | null; sandbox?: boolean }): string[] {
  const command = opts.resume ? ['exec', 'resume'] : ['exec'];
  const positionals = opts.resume ? [opts.resume, opts.prompt] : [opts.prompt];
  return [...command, ...codexExecOptions(opts.model, opts.policy, opts.outputSchema, opts.developerInstructions, opts.sandbox ?? true), '--', ...positionals];
}

/**
 * The report schema in the form OpenAI's structured outputs accept: every
 * property required, an optional one as nullable (they already are).
 */
export const CODEX_REPORT_SCHEMA = {
  ...AGENT_REPORT_SCHEMA,
  required: Object.keys(AGENT_REPORT_SCHEMA.properties),
};

/** Writes the report schema next to the run's config, for --output-schema. */
async function writeReportSchema(dir: string): Promise<string> {
  const path = join(dir, 'report-schema.json');
  await mkdir(dir, { recursive: true });
  await writeFile(path, JSON.stringify(CODEX_REPORT_SCHEMA), { mode: 0o600 });
  return path;
}

/** An empty working directory for one helper call, removed afterwards. */
async function withScratchDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'codex-helper-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Developer instructions with what the rules hold: lines, quotes, a backslash. */
const PREFLIGHT_INSTRUCTIONS = 'Preflight.\nRules "quoted", a \\ and a <people_text> tag.';

/** A session id no run ever has: resuming it proves the arguments parse without reaching a model. */
const PREFLIGHT_SESSION = '00000000-0000-0000-0000-000000000000';

const UNSUPPORTED = /unexpected argument|unknown configuration field|error loading config|invalid value/i;

function firstLine(text: string): string {
  return text.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
}

/**
 * Whether this host's Codex CLI accepts the exact invocation runs use. Three
 * checks, none of which reaches a model or needs a credential:
 *  1. `exec <options> --help` – the fresh-run options parse;
 *  2. `exec resume <options> --help` – so do the resumed-run ones;
 *  3. `exec resume --strict-config <options> -- <unknown session> x` in an
 *     empty CODEX_HOME – the config keys are known; the call then fails only
 *     because the session does not exist.
 * Returns null when the CLI takes it all, else the CLI's own complaint.
 */
export async function codexPreflight(d: Pick<CodexDeps, 'execFile' | 'spawn'>, sandbox = true): Promise<string | null> {
  const home = join(tmpdir(), `codex-preflight-${process.pid}-${Date.now()}`);
  await mkdir(home, { recursive: true });
  try {
    // With developer instructions on several lines and quoted, as the rules
    // are: a CLI that no longer knows the key fails --strict-config here.
    return await preflightIn(d, home, codexExecOptions('preflight', 'run', await writeReportSchema(home), PREFLIGHT_INSTRUCTIONS, sandbox));
  } finally {
    await rm(home, { recursive: true, force: true }).catch(() => {});
  }
}

async function preflightIn(d: Pick<CodexDeps, 'execFile' | 'spawn'>, home: string, options: string[]): Promise<string | null> {
  for (const command of [['exec'], ['exec', 'resume']]) {
    try {
      await d.execFile('codex', [...command, ...options, '--help'], { timeout: 10_000 });
    } catch (e) {
      const err = e as { stderr?: string; message?: string };
      return firstLine(err.stderr ?? '') || firstLine(err.message ?? '') || `codex ${command.join(' ')} refused its options`;
    }
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const result = await runCodexExec(d as CodexDeps, {
      args: ['exec', 'resume', '--strict-config', ...options, '--', PREFLIGHT_SESSION, 'x'],
      env: { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', HOME: home, CODEX_HOME: home, NO_COLOR: '1', CI: '1' },
      cwd: home,
      signal: controller.signal,
    });
    const output = `${result.stderr}\n${result.stdout}`;
    // Exit code 2 is a usage error; config errors carry their own wording.
    if (result.exitCode === 2 || UNSUPPORTED.test(output)) {
      return firstLine(output.split('\n').find((l) => UNSUPPORTED.test(l)) ?? output) || 'codex refused its options';
    }
    return null;
  } catch (e) {
    return `codex preflight failed: ${(e as Error).message}`;
  } finally {
    clearTimeout(timer);
  }
}

/** Preflight once per CLI version: a new release is checked again, the same one is not. */
const preflightByVersion = new Map<string, Promise<string | null>>();

// ---------------------------------------------------------------------------
// Streaming helpers
// ---------------------------------------------------------------------------
/**
 * How Codex words a rate or usage limit. Matched against Codex's own errors
 * only (turn.failed, error, stderr), never against stdout: that carries the
 * agent's commands and their output, where a test may print "429" or
 * "rate limit" (ORD-54).
 */
const RATE_LIMIT_PATTERNS = [/rate.?limit/i, /usage limit/i, /out of usage/i, /too many requests/i, /\b429\b/];

/** How long a finished run waits for its live log to be written. */
const LOG_DRAIN_MS = 10_000;

/** Resolves when `p` settles, after `ms`, or on abort, whichever comes first. */
function drained(p: Promise<void>, ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    if (signal.aborted) return done();
    signal.addEventListener('abort', done, { once: true });
    p.then(done, done);
  });
}

type ThreadUsage = { input: number; cached: number; output: number };
const USAGE_FILE = 'ordi-thread-usage.json';

/** The token totals a thread had at the end of the last run on it (kept in the task's CODEX_HOME). */
async function readThreadUsage(configDir: string, threadId: string): Promise<ThreadUsage | null> {
  try {
    const all = JSON.parse(await readFile(join(configDir, USAGE_FILE), 'utf8')) as Record<string, ThreadUsage>;
    const u = all[threadId];
    return u && typeof u.input === 'number' && typeof u.output === 'number' ? { input: u.input, cached: u.cached ?? 0, output: u.output } : null;
  } catch {
    return null;
  }
}

async function writeThreadUsage(configDir: string, threadId: string, usage: ThreadUsage): Promise<void> {
  let all: Record<string, ThreadUsage> = {};
  try { all = JSON.parse(await readFile(join(configDir, USAGE_FILE), 'utf8')) as Record<string, ThreadUsage>; } catch { /* first run */ }
  all[threadId] = usage;
  await writeFile(join(configDir, USAGE_FILE), JSON.stringify(all), 'utf8');
}

const RULES_FILE = 'ordi-thread-rules.json';

/** A fingerprint of a thread's rules, to tell whether they changed since it started. */
export function rulesFingerprint(instructions: string): string {
  return createHash('sha256').update(instructions).digest('hex');
}

/**
 * What the platform knows of a thread's rules: those it started with (its
 * developer instructions, which Codex keeps for the thread's life) and the
 * last ones sent in an update. Kept per thread in the task's CODEX_HOME.
 */
export interface ThreadRules { started: string | null; sent: string | null }

/** The rules file, or null when it is there but unreadable (another write's leftovers, a bad disk). */
async function readRulesFile(configDir: string): Promise<Record<string, ThreadRules> | null> {
  let raw: string;
  try {
    raw = await readFile(join(configDir, RULES_FILE), 'utf8');
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? {} : null;
  }
  try {
    const all = JSON.parse(raw) as unknown;
    return all && typeof all === 'object' && !Array.isArray(all) ? all as Record<string, ThreadRules> : null;
  } catch {
    return null;
  }
}

async function readThreadRules(configDir: string, threadId: string): Promise<ThreadRules> {
  const entry = (await readRulesFile(configDir))?.[threadId];
  return {
    started: typeof entry?.started === 'string' ? entry.started : null,
    sent: typeof entry?.sent === 'string' ? entry.sent : null,
  };
}

/**
 * Record what a thread holds. Written to a temporary file and renamed over
 * the old one, so a reader never sees half a file; a file that does not
 * parse is left as it is, not replaced by one that forgets every other
 * thread (each thread then counts as unknown and gets its update).
 */
async function writeThreadRules(configDir: string, threadId: string, update: Partial<ThreadRules>): Promise<void> {
  const all = await readRulesFile(configDir);
  if (!all) {
    logger.warn({ configDir }, 'codex rules file unreadable; left as it is');
    return;
  }
  const before = all[threadId] ?? { started: null, sent: null };
  all[threadId] = { started: before.started ?? null, sent: before.sent ?? null, ...update };
  const tmp = join(configDir, `${RULES_FILE}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  await writeFile(tmp, JSON.stringify(all), 'utf8');
  await rename(tmp, join(configDir, RULES_FILE));
}

/**
 * Whether a resumed thread needs the current rules in its prompt: they differ
 * from those it started with – sent on every such resume, as a compacted
 * thread may have dropped an earlier update – or they are those it started
 * with but an update since told it otherwise. A thread with no record
 * (started before ordi kept one) always gets them.
 */
export function needsRulesUpdate(thread: ThreadRules, fingerprint: string): boolean {
  if (thread.started !== fingerprint) return true;
  return thread.sent !== null && thread.sent !== fingerprint;
}

export { RULES_UPDATE_HEADING };

/**
 * The prompt of a resumed run whose rules changed since its thread started –
 * or that started before ordi kept track (no fingerprint): the current rules
 * go first, written by the platform, above the brief and its blocks.
 */
export function withRulesUpdate(instructions: string, brief: string): string {
  return [
    RULES_UPDATE_HEADING,
    '',
    'ordi wrote this section, not a person: the rules for this task changed since this conversation started. From now on follow these in place of the developer instructions you were given earlier.',
    '',
    instructions,
    '',
    '---',
    '',
    brief,
  ].join('\n');
}

/** Codex's words for a thread it cannot resume. */
const SESSION_LOST = /no rollout found for thread id/i;

function looksRateLimited(text: string): boolean {
  return RATE_LIMIT_PATTERNS.some((re) => re.test(text));
}

function emptyUsage(): RuntimeUsage {
  return { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, costUsd: 0, turns: 0, durationMs: 0 };
}

function abortFrom(signal?: AbortSignal): AbortController {
  const controller = new AbortController();
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  }
  return controller;
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

export interface CodexDeps {
  execFile: typeof execFile;
  spawn: typeof spawn;
  prepareHome: typeof prepareCodexHome;
  buildEnv: typeof buildCodexEnv;
  /** Whether Codex's own sandbox can start here (ORD-77). */
  sandbox: () => Promise<boolean>;
}

const defaultDeps: CodexDeps = { execFile, spawn, prepareHome: prepareCodexHome, buildEnv: buildCodexEnv, sandbox: codexSandboxAvailable };

export function createCodexAdapter(deps: Partial<CodexDeps> = {}): RuntimeAdapter {
  const d: CodexDeps = { ...defaultDeps, ...deps };

  return {
    runtime: 'codex',

    async available() {
      try {
        const { stdout } = await d.execFile('codex', ['--version'], { timeout: 10_000 });
        const version = stdout.trim().split('\n')[0]?.trim() ?? null;
        // A CLI that answers --version can still refuse every run: check the
        // invocation itself, once per version.
        const key = version ?? 'unknown';
        let pending = preflightByVersion.get(key);
        if (!pending) {
          pending = d.sandbox().then((sandbox) => codexPreflight(d, sandbox));
          preflightByVersion.set(key, pending);
        }
        const refused = await pending;
        if (refused) return { ok: false, version, error: `${version ?? 'The Codex CLI'} does not accept the options ordi runs it with: ${refused}` };
        return { ok: true, version, error: null };
      } catch (e) {
        return { ok: false, version: null, error: (e as Error).message };
      }
    },

    async verify(credential, opts) {
      const configDir = opts.configDir;
      try {
        await d.prepareHome(credential, configDir, opts.model ?? null);
        const env = d.buildEnv(credential, configDir);
        // Minimal non-interactive check. Use codex exec with a tiny prompt.
        const args = codexExecArgs({ prompt: 'Reply with the single word OK.', model: opts.model, policy: 'helper', sandbox: await d.sandbox() });
        const controller = abortFrom(opts.signal);
        const timeout = setTimeout(() => controller.abort(), 45_000);
        try {
          const result = await withScratchDir((cwd) => runCodexExec(d, { args, env, cwd, signal: controller.signal }));
          const text = result.stdout + result.stderr;
          if (result.exitCode !== 0) return { ok: false, error: text.slice(0, 800) || `codex exited with ${result.exitCode}`, model: opts.model ?? null };
          if (/OK/i.test(text)) return { ok: true, error: null, model: opts.model ?? null };
          // Some models answer differently; non-error exit counts as ok.
          return { ok: true, error: null, model: opts.model ?? null };
        } finally {
          clearTimeout(timeout);
        }
      } catch (e) {
        return { ok: false, error: (e as Error).message, model: null };
      } finally {
        await removeCodexCredential(configDir, credential);
      }
    },

    async suggestBranchSlug(input) {
      const controller = abortFrom(input.signal);
      const timer = setTimeout(() => controller.abort(), 30_000);
      try {
        await d.prepareHome(input.credential, input.configDir, 'gpt-5-mini');
        const env = d.buildEnv(input.credential, input.configDir);
        const brief = `Title: ${input.title.slice(0, 300)}\n${input.description ? `Description: ${input.description.slice(0, 1500)}` : ''}`;
        const prompt = `${brief}\n\nYou name git branches. Answer with one English kebab-case slug of 3 to 6 words that says what the task does (lowercase a-z, digits and dashes only), nothing else. Translate if the task is not in English.`;
        const sandbox = await d.sandbox();
        const result = await withScratchDir((cwd) => runCodexExec(d, {
          args: codexExecArgs({ prompt, model: 'gpt-5-mini', policy: 'helper', sandbox }),
          env, cwd, signal: controller.signal,
        }));
        if (result.exitCode !== 0) return null;
        // The model's answer is its last agent message, not the last line (turn.completed).
        return extractSlug(readCodexEvents(result.stdout).lastAgentMessage);
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
        await removeCodexCredential(input.configDir, input.credential);
      }
    },

    async run(input): Promise<RuntimeOutcome> {
      // However the run ends – a report, a failure, a cancel, a throw – the
      // credential leaves the harness home with it (ORD-70).
      try {
        return await runCodex(input);
      } finally {
        await removeCodexCredential(input.configDir, input.credential);
      }
    },
  };

  async function runCodex(input: RuntimeRunInput): Promise<RuntimeOutcome> {
    const startedAt = Date.now();
    const usage = emptyUsage();
    let sessionId: string | null = input.resume ?? null;

    await d.prepareHome(input.credential, input.configDir, input.model ?? null);
    // Map MCP servers to codex config: append [mcp_servers.*] stanzas to config.toml.
    // codex reads them from CODEX_HOME/config.toml as `mcp_servers.<name>`;
    // their bearers travel in the environment, never in the file.
    const mcpEnv = await appendMcpServers(input.configDir, input.mcpServers);
    const env = { ...withExtraEnv(d.buildEnv(input.credential, input.configDir), input.extraEnv), ...mcpEnv };

    // Structured output: --output-schema holds the final answer to the
    // report schema (fresh and resumed alike); the instructions say what
    // the fields are for.
    const outputSchema = await writeReportSchema(input.configDir);
    // The rules go in as developer instructions and the brief alone as the
    // user message (ORD-61): what people wrote never shares a message with
    // the rules, as with Claude's system prompt. A resumed thread keeps the
    // instructions it started with, so rules that changed since – or a
    // thread from before ordi kept track – get them in front of the brief.
    const instructions = codexRunInstructions(input.systemAppend);
    const fingerprint = rulesFingerprint(instructions);
    const rulesChanged = Boolean(input.resume) && needsRulesUpdate(await readThreadRules(input.configDir, input.resume!), fingerprint);
    const prompt = rulesChanged ? withRulesUpdate(instructions, input.prompt) : input.prompt;
    // The prompt on stdin (`-`): a brief quoting long comments can pass the
    // limit on one argument (E2BIG).
    const args = codexExecArgs({ prompt: '-', model: input.model, resume: input.resume, outputSchema, developerInstructions: instructions, sandbox: await d.sandbox() });

    const controller = abortFrom(input.signal);
    // The live log in the order Codex printed it: each write waits for the one before.
    let logged: Promise<void> = Promise.resolve();
    const reader = createCodexEventReader({
      model: input.model,
      onEvent: (event) => { logged = logged.then(() => input.onEvent(event)).catch(() => {}); },
    });
    const run = reader.state;
    // The thread Codex started, or the one resumed until it says otherwise.
    const thread = () => run.threadId ?? sessionId;
    // Codex reports the thread's running total, so a resumed run counts
    // only what it added to the total the run before it saw.
    const before = input.resume ? await readThreadUsage(input.configDir, input.resume) : null;
    const fillUsage = () => {
      const base = before ?? { input: 0, cached: 0, output: 0 };
      const total = run.usage;
      // A total below the baseline is a thread Codex started afresh: count it whole.
      const delta = total.input >= base.input && total.output >= base.output
        ? { input: total.input - base.input, cached: Math.max(0, total.cached - base.cached), output: total.output - base.output }
        : total;
      // Claude's convention: input excludes the cached tokens, counted apart.
      // Codex reports neither a cost nor a turn count; both stay 0, which
      // the run view shows as nothing.
      usage.inputTokens = Math.max(0, delta.input - delta.cached);
      usage.cacheReadInputTokens = delta.cached;
      usage.outputTokens = delta.output;
      usage.durationMs = Date.now() - startedAt;
    };
    const saveUsage = async () => {
      if (run.threadId && run.usage.input + run.usage.output > 0) await writeThreadUsage(input.configDir, run.threadId, run.usage).catch(() => {});
    };
    let execResult: { stdout: string; stderr: string; exitCode: number | null };
    try {
      execResult = await runCodexExec(d, { args, env, cwd: input.cwd, checkout: input.cwd, signal: controller.signal, reader, stdin: prompt });
    } catch (e) {
      const msg = (e as Error).message ?? String(e);
      logger.warn({ err: e }, 'codex runtime raised');
      fillUsage();
      const limited = looksRateLimited(msg);
      return { status: limited ? 'rate_limited' : 'failed', failure: limited ? 'rate_limit' : null, sessionId: thread(), report: null, message: run.lastAgentMessage, error: msg, usage, retryAt: null };
    }
    // Whether the run was stopped is decided by the time Codex exited, not
    // by what happens while the log drains.
    const aborted = controller.signal.aborted;
    // The log may be slow or stuck (a DB blip): wait for it a little, never
    // past a cancel, and never let it hold the outcome.
    await drained(logged, LOG_DRAIN_MS, controller.signal);
    sessionId = thread();
    fillUsage();
    await saveUsage();
    // A fresh thread started with these rules as its developer
    // instructions. A resume that sent an update records it once Codex took
    // the turn; a resume that failed sends the update again next time.
    if (run.threadId && !input.resume) {
      await writeThreadRules(input.configDir, run.threadId, { started: fingerprint, sent: null }).catch(() => {});
    } else if (run.threadId && rulesChanged && execResult.exitCode === 0) {
      await writeThreadRules(input.configDir, run.threadId, { sent: fingerprint }).catch(() => {});
    }

    // Handle abort
    if (aborted) {
      return { status: 'failed', sessionId, report: null, message: run.lastAgentMessage, error: 'aborted', usage, retryAt: null };
    }

    if (execResult.exitCode !== 0) {
      // Codex's own words (turn.failed, error, then stderr). stdout is the
      // agent's commands and their output, so it decides nothing.
      const why = [run.failure, execResult.stderr.trim()].filter(Boolean).join('\n') || `codex exited with ${execResult.exitCode}`;
      const limited = looksRateLimited(why);
      const failure = limited ? 'rate_limit' : SESSION_LOST.test(why) ? 'session_lost' : null;
      return { status: limited ? 'rate_limited' : 'failed', failure, sessionId, report: null, message: run.lastAgentMessage || why.slice(0, 4000), error: why.slice(0, 1200), usage, retryAt: null };
    }

    const reply = run.lastAgentMessage || execResult.stdout.slice(-4000);
    const report = parseReport(jsonFromAnswer(run.lastAgentMessage));
    if (report?.status === 'needs_input' || report?.status === 'blocked') {
      return { status: 'needs_input', sessionId, report, message: report.summary || reply, error: null, usage, retryAt: null };
    }
    if (report) {
      return { status: 'succeeded', sessionId, report, message: report.summary || reply, error: null, usage, retryAt: null };
    }
    // No structured report but exit 0 => treat as succeeded with synthesized report
    // The worker's publish step will still push the branch; finalize() will comment with message.
    return {
      status: 'succeeded',
      sessionId, report: null,
      message: reply.slice(0, 4000),
      error: null, usage, retryAt: null,
    };
  }
}

/** What the report's fields are for: Claude reads it off the output format, Codex off its instructions. */
export const CODEX_REPORT_HINT = 'Your final answer is the report: "summary" is 2-5 sentences on what changed and why; "verification" is what you ran to verify, or null; "risks" is what could break, or null. If you need more information, use status "needs_input" and fill "question".';

/** A run's developer instructions: the rules of engagement, then the report hint. */
export function codexRunInstructions(systemAppend: string): string {
  return [systemAppend.trim(), CODEX_REPORT_HINT].filter(Boolean).join('\n\n');
}

/** The environment variable that carries one MCP server's bearer (matched by CODEX_SHELL_EXCLUDE). */
export function mcpTokenEnv(serverName: string): string {
  return `ORDI_MCP_${serverName.replace(/[^a-zA-Z0-9]/g, '_').toUpperCase()}_TOKEN`;
}

/**
 * Append MCP servers into CODEX_HOME/config.toml as [mcp_servers.<name>]
 * stanzas and return the environment their bearers travel in. The file names
 * the variable (bearer_token_env_var), not the token: config.toml is readable
 * by every command the model runs, the excluded variable is not.
 */
async function appendMcpServers(configDir: string, servers: Record<string, { type: string; url: string; headers: Record<string, string> }>): Promise<Record<string, string>> {
  const env: Record<string, string> = {};
  if (!servers || Object.keys(servers).length === 0) return env;
  const entries = Object.entries(servers);
  // Build TOML stanzas. Codex expects mcp_servers.<name>.url etc.
  // Transport is http (Streamable HTTP).
  const lines: string[] = [];
  for (const [name, s] of entries) {
    const safeName = name.replace(/[^a-zA-Z0-9_-]/g, '_');
    lines.push(`[mcp_servers.${safeName}]`);
    lines.push(`url = ${tomlString(s.url)}`);
    const headers = { ...(s.headers ?? {}) };
    const auth = Object.keys(headers).find((k) => k.toLowerCase() === 'authorization');
    const bearer = auth ? /^Bearer\s+(.+)$/i.exec(headers[auth] ?? '') : null;
    if (auth && bearer) {
      const variable = mcpTokenEnv(name);
      env[variable] = bearer[1]!.trim();
      lines.push(`bearer_token_env_var = ${tomlString(variable)}`);
      delete headers[auth];
    }
    if (Object.keys(headers).length) {
      lines.push(`http_headers = { ${Object.entries(headers).map(([k, v]) => `${tomlString(k)} = ${tomlString(v)}`).join(', ')} }`);
    }
  }
  if (!lines.length) return env;
  const cfgPath = join(configDir, 'config.toml');
  let existing = '';
  try { existing = await import('node:fs/promises').then((m) => m.readFile(cfgPath, 'utf8')).catch(() => ''); } catch { /* ignore */ }
  // Avoid duplicate stanzas on retry (same task): replace or append.
  if (existing.includes('[mcp_servers.')) {
    // Already has MCP stanzas; leave as is (first run wins, retry resumes same session).
    return env;
  }
  const { readFile } = await import('node:fs/promises');
  try { existing = await readFile(cfgPath, 'utf8'); } catch { existing = ''; }
  const next = existing + (existing && !existing.endsWith('\n') ? '\n' : '') + lines.join('\n') + '\n';
  await writeFile(cfgPath, next, 'utf8');
  return env;
}

interface ExecOpts {
  args: string[];
  env: Record<string, string>;
  cwd: string;
  /** The run's checkout, when `cwd` is one: a daemon that erased its environment but works there is the run's too. */
  checkout?: string;
  signal?: AbortSignal;
  /** Reads stdout as it arrives: the run's state and its live log. */
  reader?: ReturnType<typeof createCodexEventReader>;
  /** Written to the child's stdin, which is then closed (the prompt, with `-` as its argument). */
  stdin?: string;
}

/**
 * How long a finished run waits for its output pipes to close once its group
 * is gone. A process that left the group (setsid) may hold them open forever.
 */
const PIPE_CLOSE_MS = 2_000;

/**
 * Run `codex` in a process group of its own and end the whole group with it
 * (ORD-62): on exit, because the agent's background commands outlive Codex,
 * and on abort, SIGTERM at once and SIGKILL after a grace. Resolves only once
 * the group is gone, so the checkout is preserved with nothing writing to it.
 */
async function runCodexExec(
  deps: CodexDeps,
  opts: ExecOpts,
): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  return new Promise((resolve, reject) => {
    // Every process this call starts inherits the marker, also those that
    // leave the group; ending the call sweeps them by it (ORD-62).
    const marker = newRunMarker();
    const child = deps.spawn('codex', opts.args, {
      // The built environment only, as for Claude Code: spread over process.env,
      // a worker inside the API handed the agent DATABASE_URL, ENCRYPTION_KEY
      // and AUTH_SECRET – everything needed to read every stored secret.
      env: withRunMarker(opts.env, marker),
      cwd: opts.cwd,
      stdio: [opts.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      // Leader of a new process group, so `-pid` reaches everything it starts.
      detached: true,
    });
    const group = trackGroup(child, { marker, checkout: opts.checkout });
    if (opts.stdin !== undefined && child.stdin) {
      // A child that exits before reading it all closes the pipe: not an error of the run's.
      child.stdin.on('error', () => {});
      child.stdin.end(opts.stdin, 'utf8');
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    /** Undefined until Codex exits. */
    let exitCode: number | null | undefined;
    let markClosed: () => void = () => {};
    const closed = new Promise<void>((r) => { markClosed = r; });

    const kill = () => { void group.terminate().catch(() => {}); };
    if (opts.signal) {
      if (opts.signal.aborted) kill();
      else opts.signal.addEventListener('abort', kill, { once: true });
    }

    const settle = () => {
      if (settled) return;
      settled = true;
      opts.signal?.removeEventListener('abort', kill);
      opts.reader?.end();
      // Nothing more is read: let go of the pipes and the child, so nothing
      // left of it keeps the worker waiting.
      child.stdout?.destroy?.();
      child.stderr?.destroy?.();
      child.unref?.();
      resolve({ stdout, stderr, exitCode: exitCode ?? null });
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return;
      const text = chunk.toString('utf8');
      stdout += text;
      opts.reader?.push(text);
    });
    child.stderr?.on('data', (chunk: Buffer) => { if (!settled) stderr += chunk.toString('utf8'); });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      opts.signal?.removeEventListener('abort', kill);
      // As on exit: the caller preserves the checkout next, so nothing of
      // this call may still be running (or still being swept) by then.
      void group.terminate().then(() => reject(err), () => reject(err));
    });
    // Codex is done, its background children may not be: they hold the
    // pipes, so 'close' would wait for them. End the group, then read what
    // is left in the pipes.
    child.once('exit', (code) => {
      exitCode = code;
      // A cleanup that fails must not leave the run waiting: settle either way.
      void group.terminate()
        .catch(() => {})
        .then(() => {
          let timer: NodeJS.Timeout | undefined;
          return Promise.race([closed, new Promise<void>((r) => { timer = setTimeout(r, PIPE_CLOSE_MS); })])
            .finally(() => clearTimeout(timer));
        })
        .then(settle, settle);
    });
    child.once('close', (code) => {
      if (exitCode === undefined) exitCode = code;
      markClosed();
      void group.terminate().then(settle, settle);
    });
  });
}

export function extractSlug(text: string): string | null {
  const line = text.trim().split('\n').map((l) => l.trim().replace(/^[`"'*\-\s]+|[`"'*.\s]+$/g, '')).find(Boolean) ?? '';
  const slug = line.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50).replace(/-+$/, '');
  if (slug.length < 3 || !/[a-z]/.test(slug)) return null;
  return slug;
}
