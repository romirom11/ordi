/**
 * The `agent-sdk` backend: the model under test and the judge through the
 * Claude Agent SDK, on whatever Claude auth the machine has (a Claude
 * subscription login, or ANTHROPIC_API_KEY in the environment). The `api`
 * backend (model.ts, judge.ts) calls the Messages API with a key instead.
 *
 * The SDK runs the tool loop itself, so the case's tools reach it through an
 * in-process MCP server whose handlers call the harness's own tool execution
 * (`ToolExecutor`): every call still goes through the real ordi catalog into
 * the FakeWorkspace, and the graders see the same transcript.
 *
 * A sample measures ordi's tools, not Claude Code's environment:
 *
 * - no built-in Claude Code tool (`tools: []`, and the usual names in
 *   `disallowedTools` as well); only the case's MCP tools are allowed;
 * - no filesystem settings (`settingSources: []`), so no CLAUDE.md, hooks,
 *   skills, plugins or MCP servers of the person running it; auto memory,
 *   CLAUDE.md loading and claude.ai connectors are switched off by env too,
 *   and `strictMcpConfig` keeps every MCP server but the case's out;
 * - the case's system prompt as a plain string, not the claude_code preset;
 * - Claude Code's own tool search off (ENABLE_TOOL_SEARCH=false, and every
 *   tool listed with `anthropic/alwaysLoad`), so the full-list arm puts every
 *   schema in context and the on-demand arm has one search layer, ordi's;
 * - the case's model id and turn limit; and a fresh empty working directory,
 *   with the session not saved.
 *
 * The model sees the tools as `mcp__ordi__<name>`, as any Claude Code user
 * does; the server receives the bare name, which is what the transcript
 * records and the graders expect.
 *
 * Tests drive all of this with `query` mocked: no network, no model.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { query as sdkQuery, type Options, type SDKMessage, type SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { addUsage, emptyUsage, type LoopModel, type LoopResult, type ToolCall, type ToolExecutor, type ToolSpec, type Usage } from './harness';
import { DEFAULT_JUDGE_MODEL, judgePrompt, parseVerdict, randomMarker, type Judge } from './judge';
import type { Effort } from './model';

export type QueryFn = (params: { prompt: string; options?: Options }) => AsyncIterable<SDKMessage>;

/** `api` calls the Messages API with ANTHROPIC_API_KEY; `agent-sdk` runs Claude Code on whatever auth it has. */
export type Backend = 'api' | 'agent-sdk';
export const BACKENDS: Backend[] = ['agent-sdk', 'api'];
export const DEFAULT_BACKEND: Backend = 'agent-sdk';

/**
 * How the calls were paid for: an API key bills per token; a Claude
 * subscription counts against the plan's usage limits, so a run on it has no
 * cost to report.
 */
export type Billing = 'api-key' | 'subscription';

export interface ClaudeAuth {
  /** The SDK's `apiKeySource`: ANTHROPIC_API_KEY, apiKeyHelper, /login managed key, or none (a claude.ai login). */
  apiKeySource: string;
  billing: Billing;
}

/** A judge that knows, after its first call, where the machine's Claude auth comes from and how it bills. */
export interface BilledJudge extends Judge {
  billing(): Billing | undefined;
  authSource(): string | undefined;
}

/** The name the case's tools are served under; the model sees `mcp__ordi__<tool>`. */
export const SERVER_NAME = 'ordi';
export const TOOL_PREFIX = `mcp__${SERVER_NAME}__`;
const ALWAYS_LOAD = 'anthropic/alwaysLoad';

/** Belt and braces next to `tools: []`: Claude Code's own tools, by name. */
export const BUILT_IN_TOOLS = [
  'Agent', 'Task', 'Bash', 'BashOutput', 'KillShell', 'Read', 'Edit', 'MultiEdit', 'Write', 'Glob', 'Grep', 'LS',
  'NotebookEdit', 'WebFetch', 'WebSearch', 'TodoWrite', 'Skill', 'SlashCommand', 'ToolSearch', 'ExitPlanMode',
  'ListMcpResourcesTool', 'ReadMcpResourceTool',
];

/**
 * Variables of the parent shell that would change what the model is given,
 * dropped from the child's environment: a session the run was started from,
 * an effort, model, turn or output-token override, bare mode (which never
 * reads a subscription login).
 */
const DROPPED_ENV = [
  'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT', 'CLAUDE_CODE_EFFORT_LEVEL', 'CLAUDE_CODE_MAX_TURNS',
  'CLAUDE_CODE_MAX_OUTPUT_TOKENS', 'CLAUDE_CODE_SIMPLE', 'CLAUDE_CODE_SUBAGENT_MODEL', 'ANTHROPIC_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL', 'MAX_THINKING_TOKENS',
];

/**
 * The child's environment: the parent's (so its auth, PATH and HOME work as
 * they do in a terminal), less what would steer the model, plus the switches
 * that keep Claude Code's own context out.
 */
export function isolatedEnv(maxOutputTokens: number, base: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...base };
  for (const k of DROPPED_ENV) delete env[k];
  return {
    ...env,
    ENABLE_TOOL_SEARCH: 'false',
    ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(maxOutputTokens),
    CLAUDE_AGENT_SDK_CLIENT_APP: 'ordi-evals',
  };
}

/** The options every call shares: nothing of Claude Code's but the loop. */
function isolatedOptions(input: {
  model: string;
  system: string;
  maxTurns: number;
  cwd: string;
  maxOutputTokens: number;
  abortController: AbortController;
  mcpServers: Options['mcpServers'];
  allowedTools: string[];
}): Options {
  return {
    model: input.model,
    systemPrompt: input.system,
    maxTurns: input.maxTurns,
    cwd: input.cwd,
    tools: [],
    disallowedTools: BUILT_IN_TOOLS,
    allowedTools: input.allowedTools,
    mcpServers: input.mcpServers,
    strictMcpConfig: true,
    settingSources: [],
    skills: [],
    plugins: [],
    permissionMode: 'dontAsk',
    persistSession: false,
    env: isolatedEnv(input.maxOutputTokens),
    abortController: input.abortController,
  };
}

/**
 * An MCP server that lists exactly the case's tools (the schemas the catalog
 * listed, unchanged) and hands every call to `call`.
 */
export function caseToolServer(tools: ToolSpec[], call: (name: string, input: Record<string, unknown>) => ReturnType<ToolExecutor>): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: '0' }, { capabilities: { tools: {} } });
  server.server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema as { type: 'object' },
      _meta: { [ALWAYS_LOAD]: true },
    })),
  }));
  server.server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const out = await call(request.params.name, (request.params.arguments ?? {}) as Record<string, unknown>);
    return { content: [{ type: 'text' as const, text: out.text }], ...(out.isError ? { isError: true } : {}) };
  });
  return server;
}

/** The tool's name as the catalog lists it. */
export function bareToolName(name: string): string {
  return name.startsWith(TOOL_PREFIX) ? name.slice(TOOL_PREFIX.length) : name;
}

export function authOf(apiKeySource: string): ClaudeAuth {
  // 'none': no API key in use, i.e. a claude.ai login ('oauth' is the legacy spelling).
  return { apiKeySource, billing: apiKeySource === 'none' || apiKeySource === 'oauth' ? 'subscription' : 'api-key' };
}

/** Every failure that means "this machine has no usable Claude auth" starts with this. */
export const NO_AUTH = 'No Claude auth is available to the Agent SDK';
const AUTH_ERRORS = new Set(['authentication_failed', 'oauth_org_not_allowed']);
const AUTH_TEXT = /not logged in|\/login|invalid api key|authentication|unauthori[sz]ed|oauth token/i;

export function isNoAuthError(message: string): boolean {
  return message.startsWith(NO_AUTH);
}

/** What to do about it, for the runner's and the calibration's error output. */
export const NO_AUTH_HELP = [
  'The agent-sdk backend runs on Claude Code\'s own auth. Log in (run `claude`, then /login) to use a',
  'Claude subscription, or export ANTHROPIC_API_KEY; or pass --backend=api to call the Messages API with',
  'ANTHROPIC_API_KEY from the environment or the repository\'s .env.',
].join('\n');

/** What one SDK conversation said, read off its message stream. */
interface Conversation {
  auth?: ClaudeAuth;
  /** Tools Claude Code offered that are not the case's: the sample would not measure ordi alone. */
  foreignTools: string[];
  result?: SDKResultMessage;
  /** The first error an assistant message carried (authentication_failed, rate_limit, ...). */
  assistantError?: string;
  refused: boolean;
  /** Main-thread model responses in order, by message id: Claude Code sends one message per content block. */
  responses: Map<string, { texts: string[]; usage?: Usage; stopReason: string | null }>;
}

function usageOf(u: unknown): Usage {
  const x = (u ?? {}) as { input_tokens?: number | null; output_tokens?: number | null; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null };
  return {
    inputTokens: x.input_tokens ?? 0,
    outputTokens: x.output_tokens ?? 0,
    cacheReadTokens: x.cache_read_input_tokens ?? 0,
    cacheWriteTokens: x.cache_creation_input_tokens ?? 0,
  };
}

const total = (u: Usage): number => u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens;

/**
 * Reads the stream to its end. `onMessage` sees every message first and may
 * throw to stop the conversation; the controller is aborted then, so the
 * Claude Code process does not run on.
 */
async function converse(
  queryFn: QueryFn,
  prompt: string,
  options: Options,
  onMessage?: (message: SDKMessage, conv: Conversation) => Promise<void>,
): Promise<{ conv: Conversation; error?: string }> {
  const conv: Conversation = { foreignTools: [], refused: false, responses: new Map() };
  try {
    for await (const message of queryFn({ prompt, options })) {
      if (message.type === 'system' && message.subtype === 'init') {
        conv.auth = authOf(message.apiKeySource);
        conv.foreignTools = message.tools.filter((t) => !t.startsWith(TOOL_PREFIX));
      } else if (message.type === 'system' && message.subtype === 'model_refusal_no_fallback') {
        conv.refused = true;
      } else if (message.type === 'assistant' && message.parent_tool_use_id === null) {
        if (message.error && conv.assistantError === undefined) conv.assistantError = message.error;
        const m = message.message;
        const entry = conv.responses.get(m.id) ?? { texts: [], stopReason: null };
        for (const block of m.content) if (block.type === 'text' && block.text) entry.texts.push(block.text);
        if (m.usage) entry.usage = usageOf(m.usage);
        if (m.stop_reason) entry.stopReason = m.stop_reason;
        conv.responses.set(m.id, entry);
      } else if (message.type === 'result') {
        conv.result = message;
      }
      await onMessage?.(message, conv);
    }
    return { conv };
  } catch (e) {
    options.abortController?.abort();
    return { conv, error: e instanceof Error ? e.message : String(e) };
  }
}

/** The tokens of the conversation: the SDK's own count, or the responses' when it ended without one. */
function usageOfConversation(conv: Conversation): Usage {
  const counted = [...conv.responses.values()].reduce((u, r) => addUsage(u, r.usage ?? emptyUsage()), emptyUsage());
  const reported = conv.result ? usageOf(conv.result.usage) : emptyUsage();
  return total(reported) > 0 ? reported : counted;
}

/** The SDK's words for why a conversation failed, or undefined when it did not. */
function failureOf(conv: Conversation, thrown: string | undefined): string | undefined {
  const r = conv.result;
  let reason: string | undefined;
  if (thrown !== undefined) reason = thrown;
  else if (!r) reason = 'Claude Code ended without a result';
  else if (r.subtype === 'error_max_turns') return undefined;
  else if (r.subtype !== 'success') reason = [r.subtype, ...r.errors.filter((x) => x.trim() !== '')].join(': ');
  else if (r.is_error) reason = r.result || conv.assistantError || 'the call failed';
  if (reason === undefined) return undefined;
  const authFailed = (conv.assistantError !== undefined && AUTH_ERRORS.has(conv.assistantError))
    || (thrown === undefined && AUTH_TEXT.test(reason));
  return authFailed && !isNoAuthError(reason) ? `${NO_AUTH}: ${reason}` : reason;
}

function foreignToolsError(tools: string[]): string {
  return `Claude Code offered tools besides the case's, so the sample would not measure ordi's tools alone: ${tools.join(', ')}`;
}

function stopOf(reason: string | null | undefined): string {
  if (reason === 'end_turn' || reason === 'stop_sequence') return 'end';
  return reason ?? 'other';
}

async function scratchDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'ordi-evals-sdk-'));
}

/**
 * The model under test through the Agent SDK. `query` is injected for tests;
 * the SDK's own spawns Claude Code, which bundles with the SDK.
 */
export function agentSdkModel(opts: { model: string; effort: Effort; query?: QueryFn }): LoopModel {
  const queryFn = opts.query ?? (sdkQuery as unknown as QueryFn);
  return {
    id: opts.model,
    async run({ system, prompt, tools, execute, maxTurns }): Promise<LoopResult> {
      const known = new Set(tools.map((t) => t.name));
      let n = 0;
      const server = caseToolServer(tools, (name, input) => execute({ id: `sdk_${++n}`, name, input }));
      const cwd = await scratchDir();
      const abortController = new AbortController();
      const options: Options = {
        ...isolatedOptions({
          model: opts.model,
          system,
          maxTurns,
          cwd,
          // As the api backend asks for: 16000 output tokens, adaptive thinking at the run's effort.
          maxOutputTokens: 16000,
          abortController,
          mcpServers: { [SERVER_NAME]: { type: 'sdk', name: SERVER_NAME, instance: server } },
          allowedTools: [`mcp__${SERVER_NAME}`],
        }),
        thinking: { type: 'adaptive' },
        effort: opts.effort,
      };
      let outcome: { conv: Conversation; error?: string };
      try {
        outcome = await converse(queryFn, prompt, options, async (message, conv) => {
          if (message.type === 'system' && message.subtype === 'init') {
            if (conv.foreignTools.length) throw new Error(foreignToolsError(conv.foreignTools));
            const ordi = message.mcp_servers.find((s) => s.name === SERVER_NAME);
            if (ordi?.status === 'failed') throw new Error('Claude Code could not connect to the case\'s tool server');
          }
          if (message.type === 'assistant' && message.parent_tool_use_id === null) {
            // A call to a tool the case does not list never reaches the server
            // (Claude Code refuses it): record it here, as the stepped loop does.
            for (const block of message.message.content) {
              if (block.type !== 'tool_use') continue;
              const name = bareToolName(block.name);
              if (!known.has(name)) await execute({ id: block.id, name, input: (block.input ?? {}) as ToolCall['input'] });
            }
          }
        });
      } finally {
        await server.close().catch(() => undefined);
        await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
      }
      const { conv } = outcome;
      const responses = [...conv.responses.values()];
      const answer = [...responses].reverse().find((r) => r.texts.length)?.texts.join('\n') ?? '';
      const usage = usageOfConversation(conv);
      const costUsd = conv.auth?.billing === 'subscription' ? null : conv.result ? conv.result.total_cost_usd : undefined;
      const base = { answer, turns: responses.length, usage, ...(costUsd === undefined ? {} : { costUsd }) };
      const denied = conv.result?.permission_denials ?? [];
      const error = failureOf(conv, outcome.error)
        ?? (denied.length ? `Claude Code denied tool calls: ${denied.map((d) => d.tool_name).join(', ')}` : undefined);
      if (error !== undefined) return { ...base, stop: 'error', error };
      if (conv.result?.subtype === 'error_max_turns') return { ...base, stop: 'max_turns' };
      if (conv.refused) return { ...base, stop: 'refusal' };
      return { ...base, stop: stopOf(conv.result?.stop_reason ?? responses.at(-1)?.stopReason) };
    },
  };
}

/** The verdict's JSON schema, as the api judge holds its answer to it (agent-sdk.test.ts checks they agree). */
export const VERDICT_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['pass', 'fail'] },
    reason: { type: 'string' },
  },
  required: ['verdict', 'reason'],
  additionalProperties: false,
} as const;

/**
 * The Agent SDK's structured output (`outputFormat`) is answered through a
 * tool call, and the judge is one turn with no tools, so its system prompt
 * asks for the bare object instead; parseVerdict then holds the answer to the
 * schema as strictly as for the api judge.
 */
export const JSON_ONLY = `Answer with that JSON object alone, with no code fence and no text around it. It matches this JSON schema: ${JSON.stringify(VERDICT_SCHEMA)}`;

/** The answer without one code fence around the whole of it, should the model add one anyway. */
export function unfenced(text: string): string {
  const m = /^\s*```(?:json)?\s*\n([\s\S]*?)\n\s*```\s*$/.exec(text);
  return m ? m[1]! : text.trim();
}

/**
 * The judge through the Agent SDK: one turn, no tools, the same prompt as the
 * api judge (instructions and rubric in the system prompt, the text alone in
 * the user turn between random markers) at low effort.
 */
export function agentSdkJudge(opts: { model?: string; query?: QueryFn; marker?: () => string } = {}): BilledJudge {
  const model = opts.model ?? DEFAULT_JUDGE_MODEL;
  const queryFn = opts.query ?? (sdkQuery as unknown as QueryFn);
  let auth: ClaudeAuth | undefined;
  return {
    id: model,
    billing: () => auth?.billing,
    authSource: () => auth?.apiKeySource,
    async judge(request) {
      const prompt = judgePrompt(request, (opts.marker ?? randomMarker)());
      const cwd = await scratchDir();
      let outcome: { conv: Conversation; error?: string };
      try {
        outcome = await converse(queryFn, prompt.user, {
          ...isolatedOptions({
            model,
            system: `${prompt.system}\n\n${JSON_ONLY}`,
            maxTurns: 1,
            cwd,
            maxOutputTokens: 4000,
            abortController: new AbortController(),
            mcpServers: {},
            allowedTools: [],
          }),
          effort: 'low',
        }, async (message, conv) => {
          if (message.type === 'system' && message.subtype === 'init' && conv.foreignTools.length) throw new Error(foreignToolsError(conv.foreignTools));
        });
      } finally {
        await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
      }
      const { conv } = outcome;
      auth = conv.auth ?? auth;
      const usage = usageOfConversation(conv);
      const failed = failureOf(conv, outcome.error);
      if (failed !== undefined) throw Object.assign(new Error(failed), { usage });
      const r = conv.result!;
      if (r.subtype !== 'success') throw Object.assign(new Error(`the judge stopped with ${r.subtype}`), { usage });
      if (r.stop_reason !== 'end_turn') {
        throw Object.assign(new Error(`the judge stopped with ${r.stop_reason ?? 'no stop reason'}`), { usage });
      }
      try {
        return { ...parseVerdict(unfenced(r.result)), usage };
      } catch (e) {
        // The tokens were used even when the answer is unusable.
        throw Object.assign(e as Error, { usage });
      }
    },
  };
}
