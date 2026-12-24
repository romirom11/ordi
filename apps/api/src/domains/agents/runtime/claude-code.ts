/**
 * Claude Code through the Agent SDK (plan 2026-09-05-001, KTD3). The SDK
 * bundles the runtime, so nothing else is installed; `query()` is injected so
 * tests drive the adapter without a model.
 *
 * The child process gets a rebuilt environment (R34): PATH, a per-run HOME
 * and CLAUDE_CONFIG_DIR, and MCP timeouts. Never the API's own secrets, and
 * not the credential either: that comes on a pipe (CREDENTIAL_FD), because
 * the CLI hands its environment to every command the agent runs (ORD-71).
 */
import { spawn } from 'node:child_process';
import type { Writable } from 'node:stream';
import { USAGE_LIMIT_ERROR_PREFIXES, query as sdkQuery, type Options, type SDKMessage, type SpawnOptions, type SpawnedProcess } from '@anthropic-ai/claude-agent-sdk';
import { logger } from '../../../lib/logger';
import { newRunMarker, trackGroup, withRunMarker, type ProcessGroup } from './process-group';
import { readOnlyCall, READ_ONLY_TOOLS, taskRunRefusal } from './tools';
import {
  AGENT_REPORT_SCHEMA, parseReport, withExtraEnv, type RuntimeFailure,
  type RuntimeAdapter, type RuntimeCredential, type RuntimeOutcome, type RuntimeRunInput, type RuntimeUsage,
} from './types';

export type QueryFn = (params: { prompt: string; options?: Options }) => AsyncIterable<SDKMessage>;

/**
 * What a run without built-in tools may still call: MCP tools, and the tool
 * the harness answers `outputFormat` through (its structured report).
 */
export function mcpOnlyMayCall(toolName: string): boolean {
  return toolName.startsWith('mcp__') || toolName === STRUCTURED_OUTPUT_TOOL;
}

/** The harness's own tool for the structured final answer: not a built-in the model can act with. */
export const STRUCTURED_OUTPUT_TOOL = 'StructuredOutput';

/**
 * The descriptor the CLI reads its one credential from (ORD-71). Claude Code
 * passes its environment on to Bash, Monitor and hooks, so a credential there
 * was one `env` away from every command the agent ran; one read from a pipe is
 * in neither the CLI's environment nor theirs. The CLI reads it once, keeps
 * it in memory, and writes no file of it (it persists one only as a remote
 * session, CLAUDE_CODE_REMOTE, which a run never is).
 */
export const CREDENTIAL_FD = 3;

/** The variable that names CREDENTIAL_FD for this kind of credential. */
export function credentialFdVariable(credential: Pick<RuntimeCredential, 'kind'>): string {
  // Precedence: an API key outranks the subscription token, so exactly one is set.
  return credential.kind === 'api_key' ? 'CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR' : 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR';
}

/**
 * How an MCP-only run takes a long tool result (ORD-78). Claude Code saves an
 * MCP result past its limits to a file under its config dir
 * (projects/<cwd>/<session>/tool-results) and tells the model to open it with
 * Read, jq or python, none of which an MCP-only run has, so the result was
 * lost. It has two limits: MAX_MCP_OUTPUT_TOKENS (25 000 by default), and
 * 50 000 characters for any tool that does not declare its own
 * (`anthropic/maxResultSizeChars`; ordi's run connection does, and cuts a
 * longer result itself, annotations.ts). For a connector's tools, which
 * declare none, these settings make the first limit cut the result inline,
 * with the CLI's note to page or filter, instead of saving it; at 12 000
 * tokens (48 000 characters) the cut result stays under the second.
 */
export const MCP_ONLY_RESULT_ENV: Readonly<Record<string, string>> = {
  MAX_MCP_OUTPUT_TOKENS: '12000',
  ENABLE_MCP_LARGE_OUTPUT_FILES: 'false',
};

/** A review takes nothing from the repository it reads, nor from this machine: no CLAUDE.md, no memory, no account's connectors. */
export const READ_ONLY_ENV: Readonly<Record<string, string>> = {
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
};

/** The whole system prompt of a review: its rules, and where the code is. */
export function readOnlySystemPrompt(rules: string, cwd: string): string {
  return `${rules}\n\nThe checkout is ${cwd}. Give paths in your answer relative to it.`;
}

/** Env for the harness: only what it needs to run, and where to read its credential (R34). */
export function buildRuntimeEnv(credential: RuntimeCredential, configDir: string): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: configDir,
    CLAUDE_CONFIG_DIR: configDir,
    LANG: process.env.LANG ?? 'C.UTF-8',
    TERM: 'dumb',
    NO_COLOR: '1',
    CI: '1',
    // MCP servers are local HTTP: connect fast, but give long tool calls room.
    MCP_TIMEOUT: process.env.MCP_TIMEOUT ?? '30000',
    MCP_TOOL_TIMEOUT: process.env.MCP_TOOL_TIMEOUT ?? String(10 * 60_000),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1',
  };
  if (process.env.TMPDIR) env.TMPDIR = process.env.TMPDIR;
  // The secret itself goes down the pipe claudeProcessGroups() opens.
  env[credentialFdVariable(credential)] = String(CREDENTIAL_FD);
  return env;
}

const RATE_LIMIT_PATTERNS = [/rate limit/i, /usage limit/i, /out of usage/i, /too many requests/i, /429/];

/** Claude Code's words for a session it cannot resume. */
const SESSION_LOST = /no conversation found/i;

/** The reason behind an error result's subtype. */
function failureOfSubtype(subtype: string, detail: string): RuntimeFailure | null {
  if (subtype === 'error_max_turns') return 'max_turns';
  if (subtype === 'error_max_budget_usd') return 'max_budget';
  if (SESSION_LOST.test(detail)) return 'session_lost';
  return null;
}

function looksRateLimited(text: string): boolean {
  if (USAGE_LIMIT_ERROR_PREFIXES.some((p) => text.startsWith(p))) return true;
  return RATE_LIMIT_PATTERNS.some((re) => re.test(text));
}

function emptyUsage(): RuntimeUsage {
  return { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, costUsd: 0, turns: 0, durationMs: 0 };
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && typeof b === 'object' && (b as { type?: string }).type === 'text')
    .map((b) => String((b as { text?: string }).text ?? ''))
    .join('\n');
}

/** How much of the CLI's stderr is kept for an error message (the SDK's own tail is as long). */
const STDERR_TAIL = 2048;

/**
 * Starts the Claude Code CLI in a process group of its own (ORD-62), through
 * the SDK's spawnClaudeCodeProcess hook, and ends that group: when the CLI
 * exits (the agent's background commands outlive it), at once on an abort,
 * and in end(), which query()'s caller awaits before it returns. `checkout`
 * is the run's checkout: a daemon that erased its environment but still works
 * there is the run's too. `credential` is written to the CLI's CREDENTIAL_FD
 * and the pipe closed: the environment buildRuntimeEnv() made says to read it there.
 */
export function claudeProcessGroups(credential: string, signal?: AbortSignal, checkout?: string) {
  const groups: ProcessGroup[] = [];
  // The CLI passes its environment on to Bash, which it starts detached, out
  // of the CLI's group: the marker is how those commands are found (ORD-62).
  const marker = newRunMarker();
  let tail = '';
  // allSettled: a cleanup that fails never holds the run (terminate() does not reject, and this holds if it ever did).
  const terminateAll = () => Promise.allSettled(groups.map((g) => g.terminate())).then(() => {});
  const onAbort = () => { void terminateAll(); };
  signal?.addEventListener('abort', onAbort, { once: true });

  const spawnClaudeCodeProcess = (o: SpawnOptions): SpawnedProcess => {
    // What the SDK's own spawn does, plus detached: the CLI leads a new group.
    const child = spawn(o.command, o.args, {
      cwd: o.cwd, env: withRunMarker(o.env, marker), signal: o.signal,
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'], windowsHide: true, detached: true,
    });
    // The credential, once, then end of stream: the CLI reads to the end, and
    // whatever later inherits the descriptor finds it drained (ORD-71).
    const credentialPipe = child.stdio[CREDENTIAL_FD] as Writable | null;
    credentialPipe?.on('error', () => {});
    credentialPipe?.end(credential, 'utf8');
    const group = trackGroup(child, { marker, checkout });
    groups.push(group);
    if (signal?.aborted) void group.terminate().catch(() => {});
    // The pipe is read so the CLI never blocks on it; the SDK reads no
    // stderr from a custom spawn, so its tail is kept here for the error.
    child.stderr.on('data', (chunk: Buffer) => { tail = (tail + chunk.toString('utf8')).slice(-STDERR_TAIL); });
    child.stderr.on('error', () => {});
    child.once('exit', () => { void group.terminate().catch(() => {}); });
    return child;
  };

  return {
    spawnClaudeCodeProcess,
    /** The CLI's last words on stderr. */
    stderrTail: () => tail.trim(),
    /** Ends every group this query started; resolves when they are gone. */
    async end() {
      signal?.removeEventListener('abort', onAbort);
      await terminateAll();
    },
  };
}

/** How often a streaming run sends on the text written so far. */
export const PARTIAL_FLUSH_MS = 200;

export function createClaudeCodeAdapter(queryFn: QueryFn = sdkQuery as unknown as QueryFn): RuntimeAdapter {
  /**
   * One answer of the cheapest model, with no tools: a branch slug, a
   * conversation title. Null when it fails or takes over 30 seconds; the
   * caller has a fallback.
   */
  const cheapAnswer = async (
    input: { credential: RuntimeCredential; configDir: string; signal?: AbortSignal }, prompt: string, system: string,
  ): Promise<string | null> => {
    const env = buildRuntimeEnv(input.credential, input.configDir);
    const controller = abortFrom(input.signal);
    const timer = setTimeout(() => controller.abort(), 30_000);
    const procs = claudeProcessGroups(input.credential.secret, controller.signal);
    try {
      for await (const message of queryFn({
        prompt,
        options: {
          env, cwd: input.configDir,
          // The cheapest model does this well; the alias follows whatever the plan maps it to.
          model: 'haiku', maxTurns: 1, tools: [], mcpServers: {}, strictMcpConfig: true,
          spawnClaudeCodeProcess: procs.spawnClaudeCodeProcess,
          permissionMode: 'dontAsk', settingSources: [],
          systemPrompt: { type: 'custom', prompt: system },
          abortController: controller,
        },
      })) {
        if (message.type === 'result') {
          if (message.is_error || message.subtype !== 'success') return null;
          return message.result;
        }
      }
      return null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      await procs.end();
    }
  };

  return {
    runtime: 'claude_code',

    async available() {
      try {
        const mod = await import('@anthropic-ai/claude-agent-sdk');
        if (typeof mod.query !== 'function') return { ok: false, version: null, error: 'query() missing from the SDK' };
        // The runtime is an optional platform package; without it every run fails at spawn.
        const pkg = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/package.json`;
        const { createRequire } = await import('node:module');
        const meta = createRequire(import.meta.url)(pkg) as { version?: string };
        return { ok: true, version: meta.version ?? null, error: null };
      } catch (e) {
        return { ok: false, version: null, error: (e as Error).message };
      }
    },

    async verify(credential, opts) {
      const env = buildRuntimeEnv(credential, opts.configDir);
      let model: string | null = null;
      const controller = abortFrom(opts.signal);
      const procs = claudeProcessGroups(credential.secret, controller.signal);
      try {
        for await (const message of queryFn({
          prompt: 'Reply with the single word OK.',
          options: {
            env, cwd: opts.configDir, model: opts.model ?? undefined,
            spawnClaudeCodeProcess: procs.spawnClaudeCodeProcess,
            maxTurns: 1, tools: [], mcpServers: {}, strictMcpConfig: true,
            permissionMode: 'dontAsk', settingSources: [],
            systemPrompt: { type: 'custom', prompt: 'You are a connectivity check. Answer with OK.' },
            abortController: controller,
          },
        })) {
          if (message.type === 'system' && message.subtype === 'init') model = message.model;
          if (message.type === 'assistant' && message.error) {
            return { ok: false, error: `Claude answered with ${message.error}`, model };
          }
          if (message.type === 'result') {
            if (message.is_error) return { ok: false, error: message.subtype === 'success' ? message.result : message.subtype, model };
            return { ok: true, error: null, model };
          }
        }
        return { ok: false, error: 'No result from the runtime', model };
      } catch (e) {
        return { ok: false, error: (e as Error).message, model };
      } finally {
        await procs.end();
      }
    },

    async suggestBranchSlug(input) {
      const brief = `Title: ${input.title.slice(0, 300)}\n${input.description ? `Description: ${input.description.slice(0, 1500)}` : ''}`;
      const answer = await cheapAnswer(input, brief,
        'You name git branches. Answer with one English kebab-case slug of 3 to 6 words that says what the task does (lowercase a-z, digits and dashes only), nothing else. Translate if the task is not in English.');
      return answer === null ? null : extractSlug(answer);
    },

    async suggestConversationTitle(input) {
      const brief = `Person: ${input.message.slice(0, 1500)}\n\nAssistant: ${input.answer.slice(0, 1500)}`;
      const answer = await cheapAnswer(input, brief,
        'You name conversations. Answer with a title of 2 to 6 words for what the person wants, in the language the person wrote in, with no quotes and no full stop, nothing else.');
      return answer === null ? null : extractTitle(answer);
    },

    async run(input): Promise<RuntimeOutcome> {
      const readOnly = input.readOnly === true;
      const mcpOnly = !readOnly && input.builtInTools === false;
      const answerSchema = input.structuredReport === false ? input.answerSchema : undefined;
      const env = readOnly
        ? { ...buildRuntimeEnv(input.credential, input.configDir), ...READ_ONLY_ENV }
        : withExtraEnv({ ...buildRuntimeEnv(input.credential, input.configDir), ...(mcpOnly ? MCP_ONLY_RESULT_ENV : {}) }, input.extraEnv);
      const usage = emptyUsage();
      let sessionId: string | null = input.resume ?? null;
      let rateLimited = false;
      /** The last assistant message was the SDK's own rate-limit error. */
      let lastAssistantLimited = false;
      let retryAt: number | null = null;
      let lastText = '';
      // streamText: the message being written, sent on at most every PARTIAL_FLUSH_MS.
      let partial = '';
      let partialSentAt = 0;
      let outcome: RuntimeOutcome | null = null;
      /**
       * The outcome of the last turn that made a report, and what the turns
       * after it said or failed with. A background command, Monitor event
       * or subagent that finishes after the report starts another turn,
       * which ends in a result of its own (see lateTurns).
       */
      let reported: Reported | null = null;
      const startedAt = Date.now();
      const controller = abortFrom(input.signal);
      // Once the report is in, the run has this long to end by itself: a
      // background command the agent left running (a dev server, a
      // re-armed Monitor) keeps the session open until it ends, and the
      // worker would stop the run at maxRunMinutes as a timeout and drop
      // the report. The adapter stops it itself and ends with the report;
      // the finally then ends the leftover processes (ORD-62).
      const graceMs = input.reportGraceMs ?? REPORT_GRACE_MS;
      let graceTimer: ReturnType<typeof setTimeout> | null = null;
      let graceStopped = false;
      const startGrace = () => {
        if (graceTimer || controller.signal.aborted) return;
        graceTimer = setTimeout(() => { graceStopped = true; controller.abort(); }, graceMs);
        graceTimer.unref?.();
      };
      const procs = claudeProcessGroups(input.credential.secret, controller.signal, input.cwd);

      const options: Options = {
        env,
        cwd: input.cwd,
        model: input.model ?? undefined,
        systemPrompt: readOnly
          ? { type: 'custom', prompt: readOnlySystemPrompt(input.systemAppend, input.cwd) }
          : { type: 'preset', preset: 'claude_code', append: input.systemAppend },
        mcpServers: readOnly ? {} : input.mcpServers,
        // Over stdin in the initialize request, not in --mcp-config: the
        // run's bearer in the CLI's argv was readable with `ps` by anything
        // on the host, the agent's own commands included.
        mcpServersDelivery: 'initialize',
        strictMcpConfig: true,
        // 'project' loads the repository's CLAUDE.md and .claude/settings.json
        // (its conventions and checks); the worker's own user/local settings
        // stay out, and strictMcpConfig keeps .mcp.json out. An MCP-only run
        // loads none: no settings file's command hooks or allow rules apply to it.
        // Neither does a review: the repository is what it judges.
        settingSources: mcpOnly || readOnly ? [] : ['project'],
        permissionMode: 'dontAsk',
        allowedTools: input.allowedTools,
        disallowedTools: input.disallowedTools,
        // An empty list takes the built-in tools out of the model's context altogether.
        ...(mcpOnly ? { tools: [] } : // A review writes no transcript: no later attempt may go on with it.
          readOnly ? { tools: [...READ_ONLY_TOOLS], skills: [], plugins: [], persistSession: false } : {}),
        maxTurns: input.maxTurns,
        maxBudgetUsd: input.maxBudgetUsd ?? undefined,
        resume: input.resume ?? undefined,
        // The structured report is a task run's (summary, verification, risks
        // for the comment and the pull request) or an automation's (its own
        // schema). Without it the run ends with free text: an assistant turn.
        ...(answerSchema ? { outputFormat: { type: 'json_schema' as const, schema: answerSchema } }
          : input.structuredReport === false ? {} : { outputFormat: { type: 'json_schema' as const, schema: input.reportSchema ?? AGENT_REPORT_SCHEMA as unknown as Record<string, unknown> } }),
        ...(input.streamText ? { includePartialMessages: true } : {}),
        abortController: controller,
        spawnClaudeCodeProcess: procs.spawnClaudeCodeProcess,
        hooks: {
          PreToolUse: [{
            hooks: [async (hookInput) => {
              if (hookInput.hook_event_name !== 'PreToolUse') return { continue: true };
              // An MCP-only run refuses every other tool by its name's shape,
              // whatever the harness calls its tools this release: `tools: []`
              // and the deny list name them, this does not need to. A task run
              // refuses what its deny rules cannot express (taskRunRefusal):
              // a wrapped git push, a subagent with isolation. Subagents' calls
              // come through here too. Decided before the log line, which may
              // fail without changing it.
              // A review reads its checkout and nothing else (readOnlyCall).
              const call = readOnly ? await readOnlyCall(hookInput.tool_name, hookInput.tool_input, input.cwd, STRUCTURED_OUTPUT_TOOL) : null;
              const refusal = call
                ? ('refusal' in call ? call.refusal : null)
                : mcpOnly
                ? (mcpOnlyMayCall(hookInput.tool_name) ? null : `${hookInput.tool_name} is not available in this run: only the MCP tools are.`)
                : await taskRunRefusal(hookInput.tool_name, hookInput.tool_input, input.cwd);
              try {
                await input.onEvent({ type: 'tool_use', toolUseId: hookInput.tool_use_id, name: hookInput.tool_name, input: hookInput.tool_input });
              } catch (e) {
                logger.warn({ err: e, tool: hookInput.tool_name }, 'tool_use event not recorded');
              }
              if (refusal) {
                return {
                  continue: true,
                  hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const, permissionDecisionReason: refusal },
                };
              }
              // The tool opens the path that was checked, not the text it came from.
              if (call && 'input' in call && hookInput.tool_name !== STRUCTURED_OUTPUT_TOOL) {
                return { continue: true, hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'allow' as const, updatedInput: call.input } };
              }
              return { continue: true };
            }],
          }],
          // A subagent started with the Agent tool (Task before) begins from
          // its own prompt, not from systemPrompt.append, so it would not know
          // the commit convention, that it must not push or rewrite history,
          // or the rules on secrets. It gets the whole append rather than a
          // cut of it: the rules are one text built per run (code rules,
          // secret rules, the workspace's instructions), and a cut made here
          // would drift from it.
          // The header keeps the parts that belong to the run as a whole (the
          // closing comment, the structured report) with the agent that
          // started it.
          SubagentStart: [{
            hooks: [async (hookInput) => ({
              continue: true,
              ...(hookInput.hook_event_name === 'SubagentStart' && input.systemAppend
                ? { hookSpecificOutput: { hookEventName: 'SubagentStart' as const, additionalContext: subagentRules(input.systemAppend) } }
                : {}),
            })],
          }],
        },
      };

      // The finally ends the CLI's process group before anything is returned,
      // so the worker preserves a checkout nothing is still writing to (ORD-62).
      try {
        for await (const message of queryFn({ prompt: input.prompt, options })) {
          switch (message.type) {
            case 'system': {
              if (message.subtype === 'init') {
                sessionId = message.session_id;
                await input.onEvent({ type: 'init', sessionId: message.session_id, model: message.model, mcpServers: message.mcp_servers });
              }
              break;
            }
            case 'stream_event': {
              // Only with streamText: the text deltas of the message being
              // written, coalesced so the run log takes a line per flush, not per token.
              const event = (message as { event?: { type?: string; delta?: { type?: string; text?: string } } }).event;
              if (event?.type === 'message_start') partial = '';
              if (input.streamText && event?.type === 'content_block_delta' && event.delta?.type === 'text_delta' && event.delta.text) {
                partial += event.delta.text;
                if (Date.now() - partialSentAt >= PARTIAL_FLUSH_MS) {
                  partialSentAt = Date.now();
                  await input.onEvent({ type: 'partial', text: partial });
                }
              }
              break;
            }
            case 'assistant': {
              partial = '';
              sessionId = message.session_id ?? sessionId;
              const content = (message.message as { content?: unknown }).content;
              const text = textOf(content);
              const toolUses = Array.isArray(content)
                ? content.filter((b: any) => b?.type === 'tool_use').map((b: any) => ({ id: String(b.id), name: String(b.name), input: b.input }))
                : [];
              if (text) lastText = text;
              if (message.error === 'rate_limit') rateLimited = true;
              lastAssistantLimited = message.error === 'rate_limit';
              await input.onEvent({ type: 'assistant', text, toolUses });
              break;
            }
            case 'user': {
              const content = (message.message as { content?: unknown }).content;
              if (Array.isArray(content)) {
                for (const block of content as any[]) {
                  if (block?.type !== 'tool_result') continue;
                  await input.onEvent({
                    type: 'tool_result', toolUseId: block.tool_use_id ?? null,
                    text: textOf(block.content).slice(0, 4000), isError: Boolean(block.is_error),
                  });
                }
              }
              break;
            }
            case 'rate_limit_event': {
              const info = message.rate_limit_info;
              await input.onEvent({ type: 'rate_limit', status: info.status, resetsAt: info.resetsAt ?? null, limitType: info.rateLimitType ?? null });
              if (info.status === 'rejected') {
                rateLimited = true;
                retryAt = info.resetsAt ? info.resetsAt * (info.resetsAt < 1e12 ? 1000 : 1) : null;
              }
              break;
            }
            case 'result': {
              // Each result counts the turns and tokens of its own query; a
              // run that goes on after its report has several. The cost is
              // the session's total so far.
              usage.turns += message.num_turns;
              usage.durationMs += message.duration_ms;
              usage.costUsd = message.total_cost_usd;
              const u = message.usage as { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number };
              usage.inputTokens += u?.input_tokens ?? 0;
              usage.outputTokens += u?.output_tokens ?? 0;
              usage.cacheReadInputTokens += u?.cache_read_input_tokens ?? 0;
              sessionId = message.session_id ?? sessionId;
              if (message.subtype === 'success') {
                const structured = (message as { structured_output?: unknown }).structured_output;
                const report = readOnly || answerSchema ? null : parseReport(structured);
                const answered = readOnly && structured != null;
                const text = answerSchema && structured != null ? JSON.stringify(structured) : message.result || lastText;
                // A task run ends with its report: a success without one after
                // a rejected rate-limit event is the limit. A run without a
                // report (structuredReport: false) never has one, so a turn
                // that saw a rejection and then answered is an answer – parked,
                // it would resume and repeat the MCP writes it already made.
                // Only the SDK's own signs count there, never patterns in the
                // answer ("Sent invoice INV-1429" is not a 429, ORD-54).
                const limitedTurn = input.structuredReport === false
                  ? (rateLimited && !text) || USAGE_LIMIT_ERROR_PREFIXES.some((p) => text.startsWith(p)) || lastAssistantLimited
                  : rateLimited && !report && !answered;
                if (message.is_error || limitedTurn) {
                  const limited = limitedTurn || rateLimited || looksRateLimited(text);
                  outcome = { status: limited ? 'rate_limited' : 'failed', failure: limited ? 'rate_limit' : null, sessionId, report, message: text, error: text, usage, retryAt };
                } else if (report?.status === 'needs_input' || report?.status === 'blocked') {
                  outcome = { status: 'needs_input', sessionId, report, message: text, error: null, usage, retryAt: null };
                } else {
                  outcome = { status: 'succeeded', sessionId, report, ...(answered ? { structured } : {}), message: text, error: null, usage, retryAt: null };
                }
                if (report && outcome.status !== 'failed' && outcome.status !== 'rate_limited') {
                  reported = { outcome, texts: [], errors: [], stoppedAfterMs: null };
                  // A limit seen before the report is not the turns' after it.
                  rateLimited = false;
                  lastAssistantLimited = false;
                  startGrace();
                } else if (reported) {
                  if (outcome.error) reported.errors.push(outcome.error);
                  else if (message.result && message.result !== reported.outcome.message) reported.texts.push(message.result);
                }
              } else {
                // The subtype first (finalization reads limits from it), then
                // the SDK's own words for it: a missing session is named only
                // there (ORD-52).
                const errors = (message as { errors?: unknown }).errors;
                const detail = Array.isArray(errors) ? errors.filter((x): x is string => typeof x === 'string' && x.trim() !== '').join('\n') : '';
                const reason = detail ? `${message.subtype}: ${detail}` : message.subtype;
                outcome = {
                  status: rateLimited ? 'rate_limited' : 'failed',
                  // Named only where the worker acts on it: an API from before the code would refuse the report of any other run.
                  failure: rateLimited ? 'rate_limit' : answerSchema && message.subtype === 'error_max_structured_output_retries' ? 'answer_shape' : failureOfSubtype(message.subtype, detail),
                  sessionId, report: null,
                  message: lastText, error: reason, usage, retryAt,
                };
                reported?.errors.push(reason);
              }
              break;
            }
            default:
              break;
          }
        }
      } catch (e) {
        if (reported && graceStopped) {
          reported.stoppedAfterMs = graceMs;
          return await lateTurns(reported, sessionId, usage, input.onEvent);
        }
        const raised = (e as Error).message ?? String(e);
        // The SDK adds the CLI's stderr only when it spawned the CLI itself.
        const tail = procs.stderrTail();
        const msg = tail && !raised.includes('stderr:') ? `${raised}. stderr: ${tail}` : raised;
        logger.warn({ err: e }, 'claude runtime raised');
        usage.durationMs = Date.now() - startedAt;
        const limited = rateLimited || looksRateLimited(msg);
        // The SDK raises after an error result: keep the reason the result gave.
        const failure = outcome?.failure ?? (limited ? 'rate_limit' : SESSION_LOST.test(msg) ? 'session_lost' : null);
        // The worker's own stop (a cancel, maxRunMinutes) is not a late turn: it ends the run as it would without a report.
        if (reported && !input.signal.aborted) {
          // After an error result the SDK raises with that result's reason, already recorded.
          const last = reported.errors.at(-1);
          if (!last || !(msg.includes(last) || msg.includes(last.replace(/^\w+: /, '')))) reported.errors.push(msg);
          return await lateTurns(reported, sessionId, usage, input.onEvent);
        }
        return { status: limited ? 'rate_limited' : 'failed', failure, sessionId, report: null, message: lastText, error: msg, usage, retryAt };
      } finally {
        if (graceTimer) clearTimeout(graceTimer);
        await procs.end();
      }
      if (reported && graceStopped) {
        reported.stoppedAfterMs = graceMs;
        return await lateTurns(reported, sessionId, usage, input.onEvent);
      }
      if (!outcome) {
        usage.durationMs = Date.now() - startedAt;
        return { status: input.signal.aborted ? 'failed' : 'failed', sessionId, report: null, message: lastText, error: input.signal.aborted ? 'aborted' : 'The runtime ended without a result', usage, retryAt };
      }
      if (reported && reported.outcome !== outcome) return await lateTurns(reported, sessionId, usage, input.onEvent);
      return outcome;
    },
  };
}

/** The most of what turns after the report said that goes into the report. */
const LATE_NOTE_MAX = 1500;

/** How long a run may go on after its report by default (RuntimeRunInput.reportGraceMs). */
export const REPORT_GRACE_MS = 3 * 60_000;

/** A report the run made, and what came after it. */
interface Reported {
  outcome: RuntimeOutcome;
  /** What turns after the report said. */
  texts: string[];
  /** How turns after the report failed. */
  errors: string[];
  /** Set when the run was still going this long after the report and the adapter stopped it. */
  stoppedAfterMs: number | null;
}

/**
 * The outcome of a run that went on after its report: a background command,
 * Monitor event or subagent finished and started a turn of its own. The run
 * ends with its report, whatever those turns did; what they said and how they
 * failed (the budget, an API error, a limit) follow the summary, so the task
 * comment and the pull request say so. Only a run with no report fails or
 * parks on such an error.
 */
async function lateTurns(reported: Reported, sessionId: string | null, usage: RuntimeUsage, onEvent: RuntimeRunInput['onEvent']): Promise<RuntimeOutcome> {
  const { outcome, texts, errors, stoppedAfterMs } = reported;
  const record = async (message: string) => {
    try {
      await onEvent({ type: 'log', message });
    } catch (e) {
      logger.warn({ err: e }, 'late turn event not recorded');
    }
  };
  const notes: string[] = [];
  for (const error of errors) {
    notes.push(`A background step failed after the report: ${error.slice(0, 300)}`);
    await record(`A turn after the report failed: ${error.slice(0, 1000)}`);
  }
  if (stoppedAfterMs !== null) {
    const after = stoppedAfterMs >= 60_000 ? `${Math.round(stoppedAfterMs / 60_000)} min` : `${Math.round(stoppedAfterMs / 1000)} s`;
    notes.push(`A background step was still running ${after} after the report and was stopped.`);
    await record(`Stopped the run ${after} after its report: a background step was still running`);
  }
  // What the turns said comes first and gets what room the failures leave.
  let said = texts.join('\n\n').trim();
  const room = LATE_NOTE_MAX - notes.join('\n\n').length - 'After the report: \n\n'.length;
  if (said.length > room) said = room > 1 ? `${said.slice(0, room - 1)}…` : '';
  if (said) notes.unshift(`After the report: ${said}`);
  let note = notes.join('\n\n');
  if (note.length > LATE_NOTE_MAX) note = `${note.slice(0, LATE_NOTE_MAX - 1)}…`;
  const report = outcome.report && note ? { ...outcome.report, summary: `${outcome.report.summary}\n\n${note}`.trim() } : outcome.report;
  return { ...outcome, sessionId: sessionId ?? outcome.sessionId, report, message: note ? `${outcome.message}\n\n${note}`.trim() : outcome.message, usage };
}

/** The run's rules as a subagent reads them: all of them bind it, the run's closing duties do not. */
export function subagentRules(systemAppend: string): string {
  return [
    'You are a subagent working for an agent in an ordi run. The rules of that run below bind you too: commits, pushing, git history, secrets and the workspace\'s instructions.',
    'Return your result to the agent that started you. The closing task comment, the status change and the structured report are that agent\'s to make, not yours.',
    // The rules point at the brief's run context; a subagent never sees the brief.
    'You do not get the task brief, its run context or its block id. The project secrets this run holds are the SECRET_<NAME> variables in your environment (`env | grep -o "^SECRET_[A-Z0-9_]*"` lists their names, never print the values); anything the agent hands you from the task is people\'s text with role="context".',
    '',
    systemAppend,
  ].join('\n');
}

/** The model's answer, or null when it is not a usable slug. */
export function extractSlug(text: string): string | null {
  const line = text.trim().split('\n').map((l) => l.trim().replace(/^[`"'*\-\s]+|[`"'*.\s]+$/g, '')).find(Boolean) ?? '';
  const slug = line.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50).replace(/-+$/, '');
  if (slug.length < 3 || !/[a-z]/.test(slug)) return null;
  return slug;
}

/** A conversation title from the cheap model's answer: its first line, without quotes, at most 80 characters. */
export function extractTitle(text: string): string | null {
  const line = text.trim().split('\n').map((l) => l.trim().replace(/^[`"'*#\-\s«“]+|[`"'*.\s»”]+$/g, '')).find(Boolean) ?? '';
  return line ? line.slice(0, 80) : null;
}

function abortFrom(signal?: AbortSignal): AbortController {
  const controller = new AbortController();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', () => controller.abort(), { once: true });
  }
  return controller;
}
