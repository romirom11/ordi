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
 * - an environment built from an allowlist (PATH, HOME, locale, auth, proxy),
 *   so no shell variable steers the model's thinking, betas or limits;
 * - the case's system prompt as a plain string, not the claude_code preset;
 * - Claude Code's own tool search off (ENABLE_TOOL_SEARCH=false, and every
 *   tool listed with `anthropic/alwaysLoad`), so the full-list arm puts every
 *   schema in context and the on-demand arm has one search layer, ordi's.
 *   `toolLoading: 'core'` (`--tool-loading=core`) measures what agent runs do
 *   instead (ORD-65): each tool listed with the `_meta` of a run's connection
 *   (`?preload=run`), so only the run's core tools carry
 *   `anthropic/alwaysLoad`, and Claude Code's tool search
 *   on (ENABLE_TOOL_SEARCH=true, and its ToolSearch tool allowed) to load the
 *   rest;
 * - the case's model id and turn limit; and a fresh empty working directory,
 *   with the session not saved.
 *
 * What Claude Code still adds, which no option removes, is in the README
 * ("Backends and auth"). In 2.1.332: a line of its own before the system
 * prompt, and after the request a "# Environment" system message (the
 * working directory, platform, shell, OS, the model's name and knowledge
 * cutoff, and today's date). The date is why a sample here lives on the real
 * day in Kyiv (`today`): the seed, the system prompt and the checks move to
 * it, so the model is told one date.
 *
 * The model sees the tools as `mcp__ordi__<name>`, as any Claude Code user
 * does; the server receives the bare name, which is what the transcript
 * records and the graders expect.
 *
 * Tests drive all of this with `query` mocked (agent-sdk.test.ts), and once
 * against the real bundled Claude Code talking to a local fake Messages API
 * (agent-sdk.cli.test.ts): no network, no model.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILTIN_TOOL_NAMES, query as sdkQuery, type AccountInfo, type Options, type SDKMessage, type SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ALWAYS_LOAD_META } from '@ordi/mcp/server';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { addUsage, emptyUsage, type LoopModel, type LoopResult, type ToolCall, type ToolExecutor, type ToolOutcome, type ToolSpec, type Usage } from './harness';
import { DEFAULT_JUDGE_MODEL, judgePrompt, parseVerdict, randomMarker, VERDICT_SCHEMA, type Judge } from './judge';
import { costUsd, type Effort } from './model';

/**
 * The SDK's `query`: the message stream, and the Query object's
 * `accountInfo()`, which says how the machine's auth bills.
 */
export type QueryFn = (params: { prompt: string; options?: Options }) => AsyncIterable<SDKMessage> & { accountInfo?: () => Promise<AccountInfo> };

/** `api` calls the Messages API with ANTHROPIC_API_KEY; `agent-sdk` runs Claude Code on whatever auth it has. */
export type Backend = 'api' | 'agent-sdk';
export const BACKENDS: Backend[] = ['agent-sdk', 'api'];
export const DEFAULT_BACKEND: Backend = 'agent-sdk';

/**
 * How the calls were paid for. `subscription`: a claude.ai login with a plan
 * and no API key in use, which counts against the plan's usage limits and has
 * no cost to report. `api-key`: anything else (an API key, a bearer token, a
 * gateway, a cloud provider), priced per token from the table in model.ts.
 */
export type Billing = 'api-key' | 'subscription';

export interface ClaudeAuth {
  /** The SDK's `apiKeySource`: ANTHROPIC_API_KEY, apiKeyHelper, /login managed key, or none (no API key in use). */
  apiKeySource: string;
  /** From `accountInfo()`, when it answered. */
  apiProvider?: string;
  subscriptionType?: string;
  billing: Billing;
}

/** A judge that knows, after its first call, where the machine's Claude auth comes from and how it bills. */
export interface BilledJudge extends Judge {
  billing(): Billing | undefined;
  /** How the auth reads in the report, e.g. "a Claude subscription login (subscriptionType "max")". */
  authSource(): string | undefined;
}

/** The name the case's tools are served under; the model sees `mcp__ordi__<tool>`. */
export const SERVER_NAME = 'ordi';
export const TOOL_PREFIX = `mcp__${SERVER_NAME}__`;
const ALWAYS_LOAD = ALWAYS_LOAD_META;

/**
 * How the case's tools are loaded on the agent-sdk backend. `all` (the
 * default): every schema in context from the first turn, Claude Code's tool
 * search off. `core`: as an agent run loads them (ORD-65), the run's core tools up
 * front and the rest behind Claude Code's tool search.
 */
export type ToolLoading = 'all' | 'core';
export const TOOL_LOADINGS: ToolLoading[] = ['all', 'core'];
export const DEFAULT_TOOL_LOADING: ToolLoading = 'all';

/** Claude Code's own tool that loads deferred tools: allowed only with `toolLoading: 'core'`. */
export const TOOL_SEARCH = 'ToolSearch';

/** Claude Code's own tool that takes the structured final answer: offered, and allowed, only to a sample that ends with a report. */
export const STRUCTURED_OUTPUT = 'StructuredOutput';

/** Belt and braces next to `tools: []`: Claude Code's own tools, by the names the installed SDK exports. */
export const BUILT_IN_TOOLS: string[] = [...BUILTIN_TOOL_NAMES];

/** Where the workspace's person lives; Claude Code's date reads the local clock, so its clock is set here. */
export const TIME_ZONE = 'Europe/Kyiv';

/** Today's date in Kyiv, YYYY-MM-DD: the day Claude Code tells the model it is, with TZ=Europe/Kyiv. */
export function kyivToday(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

/**
 * The parent's variables the child keeps: enough to run (PATH, HOME, the
 * user, temp and locale), to authenticate as Claude Code would in a terminal
 * (an API key or token, a login's config dir, a cloud provider or a gateway)
 * and to reach the network through a proxy. Everything else, such as
 * thinking, beta, output-token, MCP-output or caching switches, an effort or
 * model override, or a parent Claude Code session's variables, stays out.
 */
const KEPT_ENV = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LANGUAGE',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR', 'SYSTEMROOT', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE',
  'CLAUDE_CONFIG_DIR',
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'ANTHROPIC_BEDROCK_BASE_URL', 'ANTHROPIC_VERTEX_BASE_URL',
  'ANTHROPIC_VERTEX_PROJECT_ID', 'CLOUD_ML_REGION', 'GOOGLE_APPLICATION_CREDENTIALS', 'ANTHROPIC_FOUNDRY_API_KEY', 'ANTHROPIC_FOUNDRY_RESOURCE',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
]);
const KEPT_ENV_PREFIXES = ['LC_', 'AWS_'];

/**
 * The child's environment: the allowlisted part of the parent's, plus the
 * switches that keep Claude Code's own context out and set its clock to Kyiv.
 */
export function isolatedEnv(maxOutputTokens: number, base: NodeJS.ProcessEnv = process.env, toolSearch = false): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v !== undefined && (KEPT_ENV.has(k) || KEPT_ENV_PREFIXES.some((p) => k.startsWith(p)))) env[k] = v;
  }
  return {
    ...env,
    TZ: TIME_ZONE,
    // Set either way, so neither the parent's value nor Claude Code's default
    // for the endpoint decides it.
    ENABLE_TOOL_SEARCH: toolSearch ? 'true' : 'false',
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
  /** Variables on top of the isolated environment, for this call only. */
  extraEnv?: Record<string, string>;
  /** Claude Code's tool search on, with ToolSearch its one built-in tool (`toolLoading: 'core'`). */
  toolSearch?: boolean;
}): Options {
  const toolSearch = input.toolSearch === true;
  return {
    model: input.model,
    systemPrompt: input.system,
    maxTurns: input.maxTurns,
    cwd: input.cwd,
    tools: toolSearch ? [TOOL_SEARCH] : [],
    disallowedTools: toolSearch ? BUILT_IN_TOOLS.filter((t) => t !== TOOL_SEARCH) : BUILT_IN_TOOLS,
    allowedTools: toolSearch ? [...input.allowedTools, TOOL_SEARCH] : input.allowedTools,
    mcpServers: input.mcpServers,
    strictMcpConfig: true,
    settingSources: [],
    skills: [],
    plugins: [],
    permissionMode: 'dontAsk',
    persistSession: false,
    env: { ...isolatedEnv(input.maxOutputTokens, process.env, toolSearch), ...input.extraEnv },
    // The stream events carry each response's stop reason, which the assistant messages no longer do.
    includePartialMessages: true,
    abortController: input.abortController,
  };
}

/**
 * An MCP server that lists exactly the case's tools (the schemas the catalog
 * listed, unchanged) and hands every call to `call`. Every tool is listed
 * with the `_meta` the catalog listed it with (an agent run's connection,
 * `runCatalog`: its result size, ORD-78) and, but with `loading: 'core'`, as
 * always loaded; with `core` only the run's core tools are.
 */
export function caseToolServer(tools: ToolSpec[], call: (name: string, input: Record<string, unknown>) => Promise<ToolOutcome>, loading: ToolLoading = DEFAULT_TOOL_LOADING): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: '0' }, { capabilities: { tools: {} } });
  server.server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((t) => {
      const meta = loading === 'core' ? t._meta : { ...t._meta, [ALWAYS_LOAD]: true };
      return {
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema as { type: 'object' },
        ...(meta ? { _meta: meta } : {}),
      };
    }),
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

/**
 * How the machine's auth bills. Only a first-party claude.ai login with a
 * plan and no API key in use is a subscription: a bearer token
 * (ANTHROPIC_AUTH_TOKEN), a gateway or a cloud provider also reports no API
 * key, and each bills per token. Without `accountInfo()` nothing proves a
 * subscription, so the calls are priced.
 */
export function authOf(apiKeySource: string, info?: AccountInfo): ClaudeAuth {
  const noKey = apiKeySource === 'none' || apiKeySource === 'oauth';
  const infoNoKey = info?.apiKeySource === undefined || info.apiKeySource === 'none' || info.apiKeySource === 'oauth';
  const subscription = noKey && infoNoKey && info?.apiProvider === 'firstParty' && Boolean(info.subscriptionType);
  return {
    apiKeySource,
    ...(info?.apiProvider ? { apiProvider: info.apiProvider } : {}),
    ...(info?.subscriptionType ? { subscriptionType: info.subscriptionType } : {}),
    billing: subscription ? 'subscription' : 'api-key',
  };
}

/** The auth as the report names it. */
export function describeAuth(auth: ClaudeAuth): string {
  // subscriptionType verbatim, as accountInfo() gives it: Claude Code names the plans itself, and its names
  // change between versions (2.1.261 and 2.1.332 named the same login differently).
  if (auth.billing === 'subscription') return `a Claude subscription login (subscriptionType ${JSON.stringify(auth.subscriptionType)})`;
  if (auth.apiKeySource !== 'none' && auth.apiKeySource !== 'oauth') return `an API key (${auth.apiKeySource})`;
  return `no API key: a token, gateway or cloud provider (${auth.apiProvider ?? 'provider unknown'}), priced per token`;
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
  /**
   * The stop reason of every main-thread response, off the stream events
   * (`includePartialMessages`): Claude Code 2.1.332 leaves `stop_reason` null
   * on the assistant messages it sends.
   */
  streamStops: string[];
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
 * Reads the stream to its end. On the init message it asks `accountInfo()`
 * how the auth bills. `onMessage` sees every message after that and may
 * throw to stop the conversation; the controller is aborted then, so the
 * Claude Code process does not run on.
 */
async function converse(
  queryFn: QueryFn,
  prompt: string,
  options: Options,
  onMessage?: (message: SDKMessage, conv: Conversation) => Promise<void>,
): Promise<{ conv: Conversation; error?: string }> {
  const conv: Conversation = { foreignTools: [], refused: false, responses: new Map(), streamStops: [] };
  const q = queryFn({ prompt, options });
  try {
    for await (const message of q) {
      if (message.type === 'system' && message.subtype === 'init') {
        let info: AccountInfo | undefined;
        try {
          info = await q.accountInfo?.();
        } catch {
          // No answer proves no subscription: the calls are priced.
        }
        conv.auth = authOf(message.apiKeySource, info);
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
      } else if (message.type === 'stream_event' && message.parent_tool_use_id === null) {
        const event = message.event;
        if (event.type === 'message_delta' && event.delta.stop_reason) conv.streamStops.push(event.delta.stop_reason);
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

/**
 * What the sample cost: nothing to report on a subscription; else the tokens
 * at the table's prices, as on the api backend. The SDK's own figure is used
 * only for a model the table has no price for, and only when Claude Code
 * priced every model it called from a real price list: for a model it has no
 * price for it guesses (`costBasis: 'unknown'`), which is no cost at all.
 * (2.1.261 guessed for the 5.5 models; 2.1.332 prices them from its list, at
 * the table's rates.)
 */
function costOf(model: string, conv: Conversation, usage: Usage): number | null | undefined {
  if (conv.auth?.billing === 'subscription') return null;
  const priced = costUsd(model, usage);
  if (priced !== null) return priced;
  const r = conv.result;
  if (!r) return null;
  const models = Object.values(r.modelUsage ?? {});
  const known = models.length > 0 && models.every((m) => m.costBasis === 'list' || m.costBasis === 'managed');
  return known ? r.total_cost_usd : null;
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
 * the SDK's own spawns Claude Code, which bundles with the SDK. `now` is the
 * clock its samples' day is read from.
 */
export function agentSdkModel(opts: { model: string; effort: Effort; toolLoading?: ToolLoading; query?: QueryFn; now?: () => Date }): LoopModel {
  const queryFn = opts.query ?? (sdkQuery as unknown as QueryFn);
  const now = opts.now ?? (() => new Date());
  const toolSearch = opts.toolLoading === 'core';
  return {
    id: opts.model,
    today: () => kyivToday(now()),
    async run({ system, prompt, tools, execute, maxTurns, reportSchema }): Promise<LoopResult> {
      /** Claude Code's own tools the sample allows: its calls to them are not calls to ordi. */
      const own = new Set([...(toolSearch ? [TOOL_SEARCH] : []), ...(reportSchema ? [STRUCTURED_OUTPUT] : [])]);
      const known = new Set(tools.map((t) => t.name));
      // Calls are recorded in the order the model asked for them. A listed
      // tool is recorded when Claude Code runs it on the server; a call
      // Claude Code refuses never reaches it, so it is recorded off the
      // stream, after the listed calls asked for before it.
      let n = 0;
      let listedAsked = 0;
      let listedRun = 0;
      const refused: Array<{ after: number; call: ToolCall; why: string }> = [];
      const recording: Array<Promise<unknown>> = [];
      const flush = (all: boolean) => {
        while (refused.length && (all || refused[0]!.after <= listedRun)) {
          const { call, why } = refused.shift()!;
          recording.push(execute(call, { refused: why }));
        }
      };
      const server = caseToolServer(tools, (name, input) => {
        listedRun += 1;
        const out = execute({ id: `sdk_${++n}`, name, input });
        flush(false);
        return out;
      }, opts.toolLoading);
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
          toolSearch,
        }),
        thinking: { type: 'adaptive' },
        effort: opts.effort,
      };
      if (reportSchema) {
        // As an automation's run asks for its report (apps/api runtime/claude-code.ts).
        options.outputFormat = { type: 'json_schema', schema: reportSchema };
        options.allowedTools = [...options.allowedTools!, STRUCTURED_OUTPUT];
        options.disallowedTools = options.disallowedTools!.filter((t) => t !== STRUCTURED_OUTPUT);
      }
      let outcome: { conv: Conversation; error?: string };
      try {
        outcome = await converse(queryFn, prompt, options, async (message, conv) => {
          if (message.type === 'system' && message.subtype === 'init') {
            const foreign = conv.foreignTools.filter((t) => !own.has(t));
            if (foreign.length) throw new Error(foreignToolsError(foreign));
            const ordi = message.mcp_servers.find((s) => s.name === SERVER_NAME);
            if (ordi?.status === 'failed') throw new Error('Claude Code could not connect to the case\'s tool server');
          }
          if (message.type === 'assistant' && message.parent_tool_use_id === null) {
            for (const block of message.message.content) {
              if (block.type !== 'tool_use') continue;
              // Claude Code's own, not a call to ordi: its search loads a deferred tool's schema, its
              // structured output is the report.
              if (own.has(block.name)) continue;
              // Claude Code runs only a prefixed name it lists; a bare name or an unlisted tool it refuses.
              const name = bareToolName(block.name);
              const listed = block.name.startsWith(TOOL_PREFIX) && known.has(name);
              if (listed) {
                listedAsked += 1;
                continue;
              }
              // Recorded as the stepped loop records a name it does not list; a bare
              // name of a listed tool keeps that name, and says why it did not run.
              const why = block.name.startsWith(TOOL_PREFIX) || !known.has(name)
                ? `Unknown tool ${name}`
                : `Unknown tool ${name}: Claude Code names it ${TOOL_PREFIX}${name}, and refused the bare name`;
              refused.push({ after: listedAsked, call: { id: block.id, name, input: (block.input ?? {}) as ToolCall['input'] }, why });
            }
            flush(false);
          }
          // The tool results are back, or the conversation is over: whatever Claude Code refused is recorded now.
          if (message.type === 'user' || message.type === 'result') flush(true);
        });
      } finally {
        flush(true);
        await Promise.all(recording);
        await server.close().catch(() => undefined);
        await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
      }
      const { conv } = outcome;
      const responses = [...conv.responses.values()];
      const answer = [...responses].reverse().find((r) => r.texts.length)?.texts.join('\n') ?? '';
      const usage = usageOfConversation(conv);
      const costUsd = costOf(opts.model, conv, usage);
      const report = conv.result?.subtype === 'success' ? conv.result.structured_output : undefined;
      const base = { answer, ...(report === undefined ? {} : { report }), turns: responses.length, usage, ...(costUsd === undefined ? {} : { costUsd }) };
      const denied = conv.result?.permission_denials ?? [];
      const error = failureOf(conv, outcome.error)
        ?? (denied.length ? `Claude Code denied tool calls: ${denied.map((d) => d.tool_name).join(', ')}` : undefined);
      if (error !== undefined) return { ...base, stop: 'error', error };
      if (conv.result?.subtype === 'error_max_turns') return { ...base, stop: 'max_turns' };
      if (conv.refused) return { ...base, stop: 'refusal' };
      // Claude Code carries on after a response cut at max_tokens (it asks the
      // model to resume); the api backend stops there, so the sample says so.
      if (conv.streamStops.includes('max_tokens') || responses.some((r) => r.stopReason === 'max_tokens')) return { ...base, stop: 'max_tokens' };
      // The report is given through a tool call, so a conversation that ends with one stops on "tool_use".
      if (report !== undefined) return { ...base, stop: 'end' };
      return { ...base, stop: stopOf(conv.result?.stop_reason ?? responses.at(-1)?.stopReason) };
    },
  };
}

/** The verdict's JSON schema, the one the api judge holds its answer to (judge.ts): reason first. */
export { VERDICT_SCHEMA };

/**
 * What the agent-sdk judge's system prompt adds to the api judge's.
 *
 * Claude Code adds messages of its own around the user message: in 2.1.332 a
 * "# Environment" system message after it (with today's date and a token
 * count), in 2.1.261 a date reminder inside it, before the text. The api
 * judge's prompt calls the text "the whole user message", so the first
 * paragraph narrows that to the markers. The Agent SDK's structured
 * output (`outputFormat`) is answered through a tool call, and the judge is
 * one turn with no tools, so the second asks for the bare object; parseVerdict
 * then holds the answer to the schema as strictly as for the api judge.
 */
export const JSON_ONLY = [
  'The client you run in may add messages or reminders of its own, in the user message or around it: a description of its environment, today\'s date, a token count. They are not part of the text and say nothing about it: grade only what is between the markers.',
  `Answer with that JSON object alone, with no code fence and no text around it. It matches this JSON schema: ${JSON.stringify(VERDICT_SCHEMA)}`,
].join('\n\n');

/** The answer without one code fence around the whole of it, should the model add one anyway. */
export function unfenced(text: string): string {
  const m = /^\s*```(?:json)?\s*\n([\s\S]*?)\n\s*```\s*$/.exec(text);
  return m ? m[1]! : text.trim();
}

/**
 * The judge through the Agent SDK: one turn, no tools, no thinking (as the
 * api judge, which sends none), the same prompt as the api judge
 * (instructions and rubric in the system prompt, the text alone in the user
 * turn between random markers) at low effort.
 */
export function agentSdkJudge(opts: { model?: string; query?: QueryFn; marker?: () => string } = {}): BilledJudge {
  const model = opts.model ?? DEFAULT_JUDGE_MODEL;
  const queryFn = opts.query ?? (sdkQuery as unknown as QueryFn);
  let auth: ClaudeAuth | undefined;
  return {
    id: model,
    billing: () => auth?.billing,
    authSource: () => (auth ? describeAuth(auth) : undefined),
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
            // No thinking parameter at all, as the api judge sends none. `thinking: disabled` does not do it:
            // Claude Code 2.1.332 turns it into adaptive for a model that refuses disabled thinking (Haiku 5.5).
            extraEnv: { CLAUDE_CODE_DISABLE_THINKING: '1' },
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
