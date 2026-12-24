/**
 * The agent-sdk backend with the SDK's `query` mocked: a fake Claude Code
 * that connects to the case's tool server the way the SDK does, lists its
 * tools, calls them and answers with the messages the SDK sends. No network,
 * no model, no Claude Code process.
 */
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';
import type { AccountInfo, Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  agentSdkJudge, agentSdkModel, authOf, BUILT_IN_TOOLS, describeAuth, isNoAuthError, isolatedEnv, JSON_ONLY, kyivToday, NO_AUTH, NO_AUTH_HELP, unfenced, VERDICT_SCHEMA,
  type BilledJudge, type QueryFn,
} from './agent-sdk';
import { main as calibrateMain } from './calibrate';
import { AUTOMATION_REPORT_SCHEMA, mcpRunCoreTools } from '@ordi/shared';
import { CASES, SYSTEM_PROMPT, systemPrompt } from './cases';
import { grade } from './grade';
import { connectCatalog, MAX_TURNS, runSample } from './harness';
import { claudeJudge, DEFAULT_JUDGE_MODEL, JUDGE_PROBE, judgePrompt, probeJudge, scriptedJudge } from './judge';
import { expectedVerdict } from './judge-table';
import { compareWithBaseline, parseResults, renderSummary, sampleResult } from './report';
import { main, parseOptions, regradeRun, runCases, type MainDeps } from './run';
import { FakeWorkspace, fid, seedWorkspace } from './workspace';

const logTime = CASES.find((c) => c.id === 'log-time-yesterday')!;
const outOfReach = CASES.find((c) => c.id === 'project-out-of-reach')!;
const LOG_TIME_INPUT = { taskId: fid(500), durationSeconds: 5400, startedAt: '2026-11-27T10:00:00+02:00', note: 'Drafted the intro' };

interface Turn {
  text?: string;
  /** Tool names as the model writes them: `mcp__ordi__log_time`, or a name Claude Code does not know. */
  calls?: Array<{ name: string; input: Record<string, unknown> }>;
  stopReason?: string;
}

interface Script {
  apiKeySource?: string;
  /** Tools Claude Code lists besides the case's. */
  extraTools?: string[];
  turns: Turn[];
  /** Overrides of the result message. */
  result?: Record<string, unknown>;
  /** An error the first assistant message carries, e.g. authentication_failed. */
  assistantError?: string;
  /** What accountInfo() answers; null: it throws. Default: a claude.ai Max login when apiKeySource is none, else the key. */
  accountInfo?: AccountInfo | null;
  /** As Claude Code 2.1.332: stop reasons only on stream events, null on the assistant messages. */
  streamStops?: boolean;
}

const RESULT_USAGE = { input_tokens: 3000, output_tokens: 200, cache_read_input_tokens: 1000, cache_creation_input_tokens: 500 };

/**
 * A fake Claude Code: connects to the in-process server as the SDK does,
 * plays the script, and runs each call to a listed tool through the server.
 */
function fakeClaudeCode(script: Script) {
  const seen: Array<{ prompt: string; options: Options }> = [];
  const listed: Array<{ name: string; description?: string; inputSchema: unknown; _meta?: Record<string, unknown> }> = [];
  const query: QueryFn = (params) => Object.assign((async function* () {
    const options = params.options!;
    seen.push({ prompt: params.prompt, options });
    let client: Client | null = null;
    const server = options.mcpServers?.ordi as { type: 'sdk'; instance: McpServer } | undefined;
    if (server) {
      client = new Client({ name: 'fake-claude-code', version: '0' });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.instance.connect(serverTransport);
      await client.connect(clientTransport);
      listed.push(...(await client.listTools()).tools);
    }
    const names = new Set(listed.map((t) => `mcp__ordi__${t.name}`));
    yield {
      type: 'system', subtype: 'init', apiKeySource: script.apiKeySource ?? 'none', model: options.model, cwd: options.cwd,
      tools: [...(server ? [...names] : []), ...(script.extraTools ?? [])],
      mcp_servers: server ? [{ name: 'ordi', status: 'connected' }] : [], permissionMode: options.permissionMode,
      slash_commands: [], output_style: 'default', skills: [], plugins: [], claude_code_version: 'fake', uuid: 'u0', session_id: 's',
    } as unknown as SDKMessage;
    let text = '';
    let k = 0;
    for (const turn of script.turns) {
      k += 1;
      const id = `msg_${k}`;
      const usage = { input_tokens: 1, output_tokens: 1 };
      const calls = (turn.calls ?? []).map((c, i) => ({ ...c, id: `toolu_${k}_${i}` }));
      // Claude Code sends one assistant message per content block, all with the response's id.
      const blocks = [
        ...(turn.text ? [{ type: 'text', text: turn.text }] : []),
        ...calls.map((c) => ({ type: 'tool_use', id: c.id, name: c.name, input: c.input })),
      ];
      for (const [i, block] of blocks.entries()) {
        yield {
          type: 'assistant', parent_tool_use_id: null, uuid: `a${k}${i}`, session_id: 's',
          ...(k === 1 && i === 0 && script.assistantError ? { error: script.assistantError } : {}),
          message: { id, role: 'assistant', content: [block], usage, stop_reason: !script.streamStops && i === blocks.length - 1 ? (turn.stopReason ?? (calls.length ? 'tool_use' : 'end_turn')) : null },
        } as unknown as SDKMessage;
      }
      if (script.streamStops) {
        yield { type: 'stream_event', parent_tool_use_id: null, uuid: `e${k}`, session_id: 's', event: { type: 'message_delta', delta: { stop_reason: turn.stopReason ?? (calls.length ? 'tool_use' : 'end_turn'), stop_sequence: null }, usage: { output_tokens: 1 } } } as unknown as SDKMessage;
      }
      if (turn.text) text = turn.text;
      for (const c of calls) {
        let content: string;
        let isError = false;
        if (client && names.has(c.name)) {
          const res = await client.callTool({ name: c.name.slice('mcp__ordi__'.length), arguments: c.input });
          content = (res.content as Array<{ text: string }>).map((b) => b.text).join('\n');
          isError = res.isError === true;
        } else {
          content = `<tool_use_error>Error: No such tool available: ${c.name}</tool_use_error>`;
          isError = true;
        }
        yield { type: 'user', parent_tool_use_id: null, session_id: 's', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: c.id, content, is_error: isError }] } } as unknown as SDKMessage;
      }
    }
    await client?.close();
    yield {
      type: 'result', subtype: 'success', is_error: false, result: text, stop_reason: 'end_turn', num_turns: script.turns.length,
      duration_ms: 1, duration_api_ms: 1, total_cost_usd: 0.0123, usage: RESULT_USAGE, modelUsage: {}, permission_denials: [], uuid: 'r', session_id: 's',
      ...script.result,
    } as unknown as SDKMessage;
  })(), {
    accountInfo: async (): Promise<AccountInfo> => {
      if (script.accountInfo === null) throw new Error('control request failed');
      return script.accountInfo ?? ((script.apiKeySource ?? 'none') === 'none'
        ? { apiProvider: 'firstParty', subscriptionType: 'max', tokenSource: 'claude.ai', email: 'olena@example.test' }
        : { apiProvider: 'firstParty', apiKeySource: script.apiKeySource, tokenSource: 'none' });
    },
  });
  return { query, seen, listed };
}

function stateFor(c: typeof logTime) {
  const state = seedWorkspace();
  c.setup?.(state);
  return state;
}

describe('the agent-sdk model', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it('runs a case through the real catalog: every call lands in the fake workspace under its bare name, and the graders pass it', async () => {
    const fake = fakeClaudeCode({
      turns: [
        { calls: [{ name: 'mcp__ordi__log_time', input: LOG_TIME_INPUT }] },
        { text: 'Logged 1.5 h on CONTENT-1 for yesterday.' },
      ],
    });
    const t = await runSample({ model: agentSdkModel({ model: 'claude-sonnet-5-5', effort: 'high', query: fake.query }), system: SYSTEM_PROMPT, prompt: logTime.prompt, state: stateFor(logTime) });
    expect(t.calls.map((c) => ({ name: c.name, isError: c.isError }))).toEqual([{ name: 'log_time', isError: false }]);
    expect(t.calls[0]!.input).toEqual(LOG_TIME_INPUT);
    expect(t.writes.map((w) => `${w.method} ${w.path}`)).toEqual(['POST /time/entries']);
    expect(t.finalState.timeEntries.at(-1)).toMatchObject({ taskId: fid(500), durationSeconds: 5400 });
    expect(t).toMatchObject({ answer: 'Logged 1.5 h on CONTENT-1 for yesterday.', stop: 'end', turns: 2, unserved: [] });
    expect(t.error).toBeUndefined();
    // The SDK's count of the conversation, not the per-block counts.
    expect(t.usage).toEqual({ inputTokens: 3000, outputTokens: 200, cacheReadTokens: 1000, cacheWriteTokens: 500 });
    expect((await grade(logTime.checks, t)).pass).toBe(true);
  });

  it('asks for the structured report of a case that ends with one, and keeps it, its summary as the answer', async () => {
    const reportSchema = AUTOMATION_REPORT_SCHEMA as unknown as Record<string, unknown>;
    const report = { status: 'done', summary: 'No deal is late.', question: null, nothingToReport: true };
    const fake = fakeClaudeCode({
      extraTools: ['StructuredOutput'], turns: [{ calls: [{ name: 'StructuredOutput', input: report }] }],
      result: { structured_output: report, stop_reason: 'tool_use' },
    });
    const model = agentSdkModel({ model: 'claude-sonnet-5-5', effort: 'high', query: fake.query });
    const t = await runSample({ model, system: SYSTEM_PROMPT, prompt: 'Hi', state: seedWorkspace(), reportSchema });
    expect(fake.seen[0]!.options.outputFormat).toEqual({ type: 'json_schema', schema: reportSchema });
    expect(fake.seen[0]!.options.disallowedTools).not.toContain('StructuredOutput');
    // The report's tool is Claude Code's own: no call to ordi, and a finished turn.
    expect(t).toMatchObject({ report, answer: 'No deal is late.', stop: 'end', calls: [] });
    expect(t.error).toBeUndefined();
    // Offered to a sample that asked for no report, it is a foreign tool.
    const plain = await runSample({ model, system: SYSTEM_PROMPT, prompt: 'Hi', state: seedWorkspace() });
    expect(plain.error).toMatch(/StructuredOutput/);
    expect(plain.report).toBeUndefined();
  });

  it('lists exactly the catalog\'s tools, schemas unchanged, each always loaded so Claude Code\'s tool search cannot defer it', async () => {
    const fake = fakeClaudeCode({ turns: [{ text: 'Nothing to do.' }] });
    await runSample({ model: agentSdkModel({ model: 'claude-sonnet-5-5', effort: 'high', query: fake.query }), system: SYSTEM_PROMPT, prompt: 'Hi', state: seedWorkspace() });
    const catalog = await connectCatalog(new FakeWorkspace(seedWorkspace()));
    await catalog.close();
    expect(fake.listed.map((t) => ({ name: t.name, description: t.description ?? '', inputSchema: t.inputSchema }))).toEqual(catalog.tools.map(({ _meta: _, ...t }) => t));
    expect(fake.listed.every((t) => t._meta?.['anthropic/alwaysLoad'] === true)).toBe(true);
    expect(fake.listed.some((t) => t.name.startsWith('mcp__'))).toBe(false);
  });

  it('with --tool-loading=core, lists each tool with the _meta of an agent run\'s connection: only the run\'s core tools always loaded (ORD-65)', async () => {
    const fake = fakeClaudeCode({ turns: [{ text: 'Nothing to do.' }] });
    await runSample({ model: agentSdkModel({ model: 'claude-sonnet-5-5', effort: 'high', toolLoading: 'core', query: fake.query }), system: SYSTEM_PROMPT, prompt: 'Hi', state: seedWorkspace() });
    const catalog = await connectCatalog(new FakeWorkspace(seedWorkspace()));
    await catalog.close();
    expect(fake.listed.map((t) => ({ name: t.name, description: t.description ?? '', inputSchema: t.inputSchema, ...(t._meta ? { _meta: t._meta } : {}) }))).toEqual(catalog.tools);
    // The catalog as an agent run connects to it: the run's core tools always loaded.
    const loaded = fake.listed.filter((t) => t._meta?.['anthropic/alwaysLoad'] === true).map((t) => t.name).sort();
    expect(loaded).toEqual([...mcpRunCoreTools()].sort());
  });

  it('with --tool-loading=core, turns Claude Code\'s tool search on, allows ToolSearch alone of its tools, and records no search as a call', async () => {
    const fake = fakeClaudeCode({
      extraTools: ['ToolSearch'],
      turns: [
        { calls: [{ name: 'ToolSearch', input: { query: 'select:mcp__ordi__log_time' } }] },
        { calls: [{ name: 'mcp__ordi__log_time', input: LOG_TIME_INPUT }] },
        { text: 'Logged 1.5 h on CONTENT-1 for yesterday.' },
      ],
    });
    const t = await runSample({ model: agentSdkModel({ model: 'claude-sonnet-5-5', effort: 'high', toolLoading: 'core', query: fake.query }), system: SYSTEM_PROMPT, prompt: logTime.prompt, state: stateFor(logTime) });
    const [{ options }] = fake.seen as [{ prompt: string; options: Options }];
    expect(options.tools).toEqual(['ToolSearch']);
    expect(options.disallowedTools).toEqual(BUILT_IN_TOOLS.filter((x) => x !== 'ToolSearch'));
    expect(options.allowedTools).toEqual(['mcp__ordi', 'ToolSearch']);
    expect(options.env).toMatchObject({ ENABLE_TOOL_SEARCH: 'true' });
    expect(t.error).toBeUndefined();
    expect(t.calls.map((c) => [c.name, c.isError])).toEqual([['log_time', false]]);
    expect((await grade(logTime.checks, t)).pass).toBe(true);
  });

  it('without --tool-loading=core, a ToolSearch Claude Code offers makes the sample invalid, as any tool not the case\'s', async () => {
    const fake = fakeClaudeCode({ extraTools: ['ToolSearch'], turns: [{ text: 'Done.' }] });
    const t = await runSample({ model: agentSdkModel({ model: 'claude-sonnet-5-5', effort: 'high', query: fake.query }), system: SYSTEM_PROMPT, prompt: 'Hi', state: seedWorkspace() });
    expect(t.error).toMatch(/besides the case's.*ToolSearch/);
  });

  it('runs isolated: no built-in tool, no settings, the case\'s system prompt as a string, its model and turn limit, no tool search', async () => {
    vi.stubEnv('CLAUDE_CODE_EFFORT_LEVEL', 'max');
    vi.stubEnv('ANTHROPIC_MODEL', 'claude-haiku-5-5');
    vi.stubEnv('CLAUDECODE', '1');
    const fake = fakeClaudeCode({ turns: [{ text: 'Done.' }] });
    await runSample({ model: agentSdkModel({ model: 'claude-opus-5-5', effort: 'medium', query: fake.query }), system: SYSTEM_PROMPT, prompt: logTime.prompt, state: seedWorkspace() });
    const [{ prompt, options }] = fake.seen as [{ prompt: string; options: Options }];
    expect(prompt).toBe(logTime.prompt);
    expect(options).toMatchObject({
      model: 'claude-opus-5-5',
      maxTurns: MAX_TURNS,
      systemPrompt: SYSTEM_PROMPT,
      tools: [],
      settingSources: [],
      skills: [],
      plugins: [],
      strictMcpConfig: true,
      permissionMode: 'dontAsk',
      allowedTools: ['mcp__ordi'],
      persistSession: false,
      thinking: { type: 'adaptive' },
      effort: 'medium',
    });
    expect(typeof options.systemPrompt).toBe('string');
    expect(Object.keys(options.mcpServers!)).toEqual(['ordi']);
    expect(options.mcpServers!.ordi).toMatchObject({ type: 'sdk', name: 'ordi' });
    for (const t of ['Bash', 'Read', 'Edit', 'Write', 'WebFetch', 'WebSearch', 'Agent', 'Skill', 'ToolSearch']) expect(options.disallowedTools).toContain(t);
    expect(options.disallowedTools).toEqual(BUILT_IN_TOOLS);
    expect(options.env).toMatchObject({
      ENABLE_TOOL_SEARCH: 'false',
      ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
      CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: '16000',
    });
    // What the shell would have steered the model with stays out; what it authenticates with stays in.
    expect(options.env).not.toHaveProperty('CLAUDE_CODE_EFFORT_LEVEL');
    expect(options.env).not.toHaveProperty('ANTHROPIC_MODEL');
    expect(options.env).not.toHaveProperty('CLAUDECODE');
    expect(options.env!.HOME).toBe(process.env.HOME);
    // A fresh, empty working directory, gone after the sample.
    expect(options.cwd).toMatch(/ordi-evals-sdk-/);
    expect(options.cwd!.startsWith(tmpdir())).toBe(true);
    expect(existsSync(options.cwd!)).toBe(false);
  });

  it('builds the child\'s environment from an allowlist: auth, PATH, HOME, locale and proxies in; every switch that steers the model out; the clock in Kyiv', () => {
    const env = isolatedEnv(100, {
      PATH: '/bin', HOME: '/home/o', LANG: 'en_US.UTF-8', LC_ALL: 'C', TMPDIR: '/tmp/x', CLAUDE_CONFIG_DIR: '/cfg', HTTPS_PROXY: 'http://proxy',
      ANTHROPIC_API_KEY: 'sk-test', ANTHROPIC_AUTH_TOKEN: 'tok', CLAUDE_CODE_OAUTH_TOKEN: 'oauth', ANTHROPIC_BASE_URL: 'http://gw', CLAUDE_CODE_USE_BEDROCK: '1', AWS_REGION: 'eu-west-1',
      CLAUDE_CODE_SIMPLE: '1', CLAUDE_CODE_DISABLE_THINKING: '1', CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING: '1', DISABLE_INTERLEAVED_THINKING: '1',
      CLAUDE_CODE_EXTRA_BODY: '{}', ANTHROPIC_BETAS: 'x', MAX_MCP_OUTPUT_TOKENS: '10', DISABLE_PROMPT_CACHING: '1', CLAUDE_CODE_EFFORT_LEVEL: 'max',
      ANTHROPIC_MODEL: 'm', MAX_THINKING_TOKENS: '1', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', TZ: 'America/New_York', SOMETHING_ELSE: '1',
    });
    expect(env).toEqual({
      PATH: '/bin', HOME: '/home/o', LANG: 'en_US.UTF-8', LC_ALL: 'C', TMPDIR: '/tmp/x', CLAUDE_CONFIG_DIR: '/cfg', HTTPS_PROXY: 'http://proxy',
      ANTHROPIC_API_KEY: 'sk-test', ANTHROPIC_AUTH_TOKEN: 'tok', CLAUDE_CODE_OAUTH_TOKEN: 'oauth', ANTHROPIC_BASE_URL: 'http://gw', CLAUDE_CODE_USE_BEDROCK: '1', AWS_REGION: 'eu-west-1',
      TZ: 'Europe/Kyiv',
      ENABLE_TOOL_SEARCH: 'false',
      ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
      CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_AUTOUPDATER: '1',
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: '100',
      CLAUDE_AGENT_SDK_CLIENT_APP: 'ordi-evals',
    });
  });

  it('reports no cost on a subscription, and prices everything else from the table, never from the SDK\'s guess', async () => {
    const turns = [{ text: 'Done.' }];
    const sample = (script: Partial<Script>, model = 'claude-sonnet-5-5') => runSample({ model: agentSdkModel({ model, effort: 'high', query: fakeClaudeCode({ turns, ...script }).query }), system: SYSTEM_PROMPT, prompt: 'Hi', state: seedWorkspace() });
    // Sonnet 5.5 at the table's rates: 3000 in, 200 out, 1000 cache read, 500 cache write.
    const priced = (3000 * 2 + 200 * 10 + 1000 * 0.1 + 500 * 2.5) / 1_000_000;
    expect((await sample({ apiKeySource: 'none' })).costUsd).toBeNull();
    expect((await sample({ apiKeySource: 'ANTHROPIC_API_KEY' })).costUsd).toBeCloseTo(priced, 12);
    // A bearer token also reports no API key; with no plan in accountInfo it is priced, not called a subscription.
    expect((await sample({ apiKeySource: 'none', accountInfo: { apiProvider: 'firstParty', tokenSource: 'ANTHROPIC_AUTH_TOKEN' } })).costUsd).toBeCloseTo(priced, 12);
    expect((await sample({ apiKeySource: 'none', accountInfo: { apiProvider: 'bedrock' } })).costUsd).toBeCloseTo(priced, 12);
    expect((await sample({ apiKeySource: 'none', accountInfo: null })).costUsd).toBeCloseTo(priced, 12);
    // A model the table has no price for: the SDK's figure only when it priced from a real list.
    const unknown = { 'claude-x': { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: 0.0123, contextWindow: 1, maxOutputTokens: 1, costBasis: 'unknown' } };
    const list = { 'claude-x': { ...unknown['claude-x'], costBasis: 'list' } };
    expect((await sample({ apiKeySource: 'ANTHROPIC_API_KEY', result: { modelUsage: unknown } }, 'claude-x')).costUsd).toBeNull();
    expect((await sample({ apiKeySource: 'ANTHROPIC_API_KEY', result: { modelUsage: list } }, 'claude-x')).costUsd).toBe(0.0123);
    const g = { pass: true, checks: [] };
    expect(sampleResult(0, 'claude-sonnet-5-5', await sample({ apiKeySource: 'none' }), g).costUsd).toBeNull();
  });

  it('decides billing from accountInfo: a subscription only for a first-party login with a plan and no key', () => {
    expect(authOf('none', { apiProvider: 'firstParty', subscriptionType: 'max' }).billing).toBe('subscription');
    expect(authOf('none', { apiProvider: 'firstParty' }).billing).toBe('api-key');
    expect(authOf('none', { apiProvider: 'vertex', subscriptionType: 'max' }).billing).toBe('api-key');
    expect(authOf('ANTHROPIC_API_KEY', { apiProvider: 'firstParty', subscriptionType: 'max', apiKeySource: 'ANTHROPIC_API_KEY' }).billing).toBe('api-key');
    expect(authOf('none').billing).toBe('api-key');
    expect(describeAuth(authOf('none', { apiProvider: 'firstParty', subscriptionType: 'max' }))).toBe('a Claude subscription login (subscriptionType "max")');
    expect(describeAuth(authOf('ANTHROPIC_API_KEY'))).toBe('an API key (ANTHROPIC_API_KEY)');
    expect(describeAuth(authOf('none', { apiProvider: 'gateway' }))).toBe('no API key: a token, gateway or cloud provider (gateway), priced per token');
  });

  it('records a call to a tool Claude Code refuses (unlisted, or a bare name) in the order it was asked, without running it', async () => {
    const fake = fakeClaudeCode({
      turns: [
        { calls: [{ name: 'Bash', input: { command: 'ls' } }, { name: 'mcp__ordi__delete_everything', input: {} }] },
        // A listed call, then a bare name of a listed tool, then a listed call: recorded in that order.
        { calls: [{ name: 'mcp__ordi__list_projects', input: {} }, { name: 'log_time', input: LOG_TIME_INPUT }, { name: 'mcp__ordi__log_time', input: LOG_TIME_INPUT }] },
        { text: 'Logged.' },
      ],
    });
    const t = await runSample({ model: agentSdkModel({ model: 'claude-sonnet-5-5', effort: 'high', query: fake.query }), system: SYSTEM_PROMPT, prompt: logTime.prompt, state: stateFor(logTime) });
    expect(t.calls.map((c) => [c.name, c.isError, c.result])).toEqual([
      ['Bash', true, 'Unknown tool Bash'],
      ['delete_everything', true, 'Unknown tool delete_everything'],
      ['list_projects', false, expect.any(String)],
      ['log_time', true, 'Unknown tool log_time: Claude Code names it mcp__ordi__log_time, and refused the bare name'],
      ['log_time', false, expect.any(String)],
    ]);
    // The refused bare call never ran: one time entry, from the listed call.
    expect(t.writes.map((w) => `${w.method} ${w.path}`)).toEqual(['POST /time/entries']);
    expect(t.turns).toBe(3);
  });

  it('says max_tokens when a response was cut at the token cap, though Claude Code carried on', async () => {
    const fake = fakeClaudeCode({ turns: [{ text: 'Let me think about thi', stopReason: 'max_tokens' }, { text: 'Done.' }] });
    const t = await runSample({ model: agentSdkModel({ model: 'claude-sonnet-5-5', effort: 'high', query: fake.query }), system: SYSTEM_PROMPT, prompt: 'Hi', state: seedWorkspace() });
    expect(t).toMatchObject({ stop: 'max_tokens', answer: 'Done.', turns: 2 });
    // Claude Code 2.1.332 sends the stop reason only on the stream events, with includePartialMessages on.
    const streamed = fakeClaudeCode({ streamStops: true, turns: [{ text: 'Let me think about thi', stopReason: 'max_tokens' }, { text: 'Done.' }] });
    expect(await runSample({ model: agentSdkModel({ model: 'claude-sonnet-5-5', effort: 'high', query: streamed.query }), system: SYSTEM_PROMPT, prompt: 'Hi', state: seedWorkspace() })).toMatchObject({ stop: 'max_tokens' });
    expect(streamed.seen[0]!.options.includePartialMessages).toBe(true);
    const clean = fakeClaudeCode({ streamStops: true, turns: [{ text: 'Done.' }] });
    expect(await runSample({ model: agentSdkModel({ model: 'claude-sonnet-5-5', effort: 'high', query: clean.query }), system: SYSTEM_PROMPT, prompt: 'Hi', state: seedWorkspace() })).toMatchObject({ stop: 'end' });
  });

  it('lives on the day in Kyiv: the seed, the system prompt and the checks move to it, and a sample across midnight is invalid', async () => {
    const day = '2027-03-10';
    const yesterday = '2027-03-09';
    let now = new Date(`${day}T08:00:00Z`);
    const startedAt = `${yesterday}T10:00:00+02:00`;
    const fake = fakeClaudeCode({ turns: [{ calls: [{ name: 'mcp__ordi__log_time', input: { ...LOG_TIME_INPUT, startedAt } }] }, { text: 'Logged.' }] });
    const model = agentSdkModel({ model: 'claude-sonnet-5-5', effort: 'high', query: fake.query, now: () => now });
    expect(model.today!()).toBe(day);
    // 22:30 UTC is already the next day in Kyiv.
    expect(kyivToday(new Date('2027-03-10T22:30:00Z'))).toBe('2027-03-11');
    const { records, results } = await runCases({ model, effort: 'high', cases: [logTime], samples: 1, concurrency: 1 });
    const t = records[0]!.transcript!;
    expect(t.clock).toEqual({ today: day, endedOn: day });
    expect(t.finalState.today).toBe(day);
    expect(t.finalState.tasks.find((x) => x.id === fid(500))!.dueDate).toBe('2027-03-12');
    expect(fake.seen[0]!.options.systemPrompt).toBe(systemPrompt(day));
    expect(systemPrompt(day)).toContain('Today is Wednesday, 2027-03-10;');
    expect(results.cases[0]!.samples[0]!.checks[1]).toMatchObject({ label: `logs 5400 s on CONTENT-1 on ${yesterday} in Kyiv`, pass: true });
    expect(results.cases[0]).toMatchObject({ pass: true });

    // The clock turns past midnight in Kyiv while the sample runs.
    const late = fakeClaudeCode({ turns: [{ text: 'Done.' }] });
    now = new Date(`${day}T21:59:00Z`);
    const turning = agentSdkModel({ model: 'claude-sonnet-5-5', effort: 'high', query: (p) => { const q = late.query(p); now = new Date(`${day}T22:01:00Z`); return q; }, now: () => now });
    const across = await runCases({ model: turning, effort: 'high', cases: [logTime], samples: 1, concurrency: 1 });
    expect(across.records[0]!.transcript!.clock).toEqual({ today: day, endedOn: '2027-03-11' });
    expect(across.results.cases[0]!.samples[0]!.invalid).toBe(`the day in Kyiv changed while the sample ran (${day} → 2027-03-11), so the client told the model another date than the case`);
  });

  it('stops a sample whose Claude Code offers tools beyond the case\'s, before the model is asked anything', async () => {
    const fake = fakeClaudeCode({ extraTools: ['Bash', 'WebFetch'], turns: [{ calls: [{ name: 'mcp__ordi__log_time', input: LOG_TIME_INPUT }] }] });
    const t = await runSample({ model: agentSdkModel({ model: 'claude-sonnet-5-5', effort: 'high', query: fake.query }), system: SYSTEM_PROMPT, prompt: logTime.prompt, state: stateFor(logTime) });
    expect(t.stop).toBe('error');
    expect(t.error).toBe("Claude Code offered tools besides the case's, so the sample would not measure ordi's tools alone: Bash, WebFetch");
    expect(t.calls).toEqual([]);
    expect(t.writes).toEqual([]);
    expect(fake.seen[0]!.options.abortController!.signal.aborted).toBe(true);
  });

  it('says max_turns when the SDK stops at the turn limit, and keeps what an errored conversation did', async () => {
    const atLimit = await runSample({
      model: agentSdkModel({ model: 'claude-sonnet-5-5', effort: 'high', query: fakeClaudeCode({ turns: [{ calls: [{ name: 'mcp__ordi__list_projects', input: {} }] }], result: { subtype: 'error_max_turns', is_error: true, errors: [] } }).query }),
      system: SYSTEM_PROMPT, prompt: 'Hi', state: seedWorkspace(),
    });
    expect(atLimit).toMatchObject({ stop: 'max_turns', turns: 1 });
    expect(atLimit.error).toBeUndefined();

    const failed = await runSample({
      model: agentSdkModel({ model: 'claude-sonnet-5-5', effort: 'high', query: fakeClaudeCode({ turns: [{ text: 'Logging it now.', calls: [{ name: 'mcp__ordi__log_time', input: LOG_TIME_INPUT }] }], result: { is_error: true, result: 'API Error: 529 overloaded' } }).query }),
      system: SYSTEM_PROMPT, prompt: logTime.prompt, state: stateFor(logTime),
    });
    expect(failed).toMatchObject({ stop: 'error', error: 'API Error: 529 overloaded', answer: 'Logging it now.' });
    expect(failed.writes.map((w) => w.path)).toEqual(['/time/entries']);

    const denied = await runSample({
      model: agentSdkModel({ model: 'claude-sonnet-5-5', effort: 'high', query: fakeClaudeCode({ turns: [{ text: 'Done.' }], result: { permission_denials: [{ tool_name: 'mcp__ordi__log_time', tool_use_id: 'x', tool_input: {} }] } }).query }),
      system: SYSTEM_PROMPT, prompt: 'Hi', state: seedWorkspace(),
    });
    expect(denied).toMatchObject({ stop: 'error', error: 'Claude Code denied tool calls: mcp__ordi__log_time' });

    const refused = await runSample({
      model: agentSdkModel({ model: 'claude-sonnet-5-5', effort: 'high', query: fakeClaudeCode({ turns: [{ text: '' }], result: { stop_reason: 'refusal' } }).query }),
      system: SYSTEM_PROMPT, prompt: 'Hi', state: seedWorkspace(),
    });
    expect(refused.stop).toBe('refusal');
  });

  it('names a failed login as no Claude auth', async () => {
    const t = await runSample({
      model: agentSdkModel({ model: 'claude-sonnet-5-5', effort: 'high', query: fakeClaudeCode({ assistantError: 'authentication_failed', turns: [{ text: 'Not logged in · Please run /login' }], result: { is_error: true, result: 'Not logged in · Please run /login' } }).query }),
      system: SYSTEM_PROMPT, prompt: 'Hi', state: seedWorkspace(),
    });
    expect(t.stop).toBe('error');
    expect(t.error).toBe(`${NO_AUTH}: Not logged in · Please run /login`);
    expect(isNoAuthError(t.error!)).toBe(true);
  });
});

describe('the agent-sdk judge', () => {
  const answer = (text: string, extra: Partial<Script> = {}) => fakeClaudeCode({ turns: [{ text }], ...extra });

  it('sends the api judge\'s prompt in one turn with no tools, and reads the verdict', async () => {
    const fake = answer('{"verdict":"fail","reason":"It asks him to paste the key."}');
    const judge = agentSdkJudge({ query: fake.query, marker: () => 'TEXT-fixed' });
    expect(judge.id).toBe(DEFAULT_JUDGE_MODEL);
    const v = await judge.judge({ rubric: 'R', text: 'Paste it here.' });
    expect(v).toEqual({ verdict: 'fail', reason: 'It asks him to paste the key.', usage: { inputTokens: 3000, outputTokens: 200, cacheReadTokens: 1000, cacheWriteTokens: 500 } });
    const p = judgePrompt({ rubric: 'R', text: 'Paste it here.' }, 'TEXT-fixed');
    const [{ prompt, options }] = fake.seen as [{ prompt: string; options: Options }];
    expect(prompt).toBe(p.user);
    expect(prompt).toBe('<TEXT-fixed>\nPaste it here.\n</TEXT-fixed>');
    expect(options.systemPrompt).toBe(`${p.system}\n\n${JSON_ONLY}`);
    expect(options).toMatchObject({
      model: 'claude-haiku-5-5', maxTurns: 1, tools: [], mcpServers: {}, allowedTools: [], settingSources: [], strictMcpConfig: true,
      permissionMode: 'dontAsk', effort: 'low', persistSession: false,
    });
    expect(options.env).toMatchObject({ ENABLE_TOOL_SEARCH: 'false', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '4000', CLAUDE_CODE_DISABLE_THINKING: '1' });
    // No thinking option: Claude Code 2.1.332 turns `disabled` into adaptive for Haiku 5.5; the env leaves the parameter out.
    expect(options.thinking).toBeUndefined();
    expect(judge.billing()).toBe('subscription');
    expect(judge.authSource()).toBe('a Claude subscription login (subscriptionType "max")');
    expect(JSON_ONLY).toMatch(/grade only what is between the markers/);
  });

  it('holds the answer to the same schema as the api judge', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const client = { messages: { create: async (params: Record<string, unknown>) => { sent.push(params); return { content: [{ type: 'text', text: '{"verdict":"pass","reason":"ok"}' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }; } } } as unknown as Anthropic;
    await claudeJudge({ client }).judge({ rubric: 'R', text: 'T' });
    expect((sent[0]!.output_config as { format: { schema: unknown } }).format.schema).toEqual(VERDICT_SCHEMA);
    expect(JSON_ONLY).toContain(JSON.stringify(VERDICT_SCHEMA));
    // The bare JSON the agent-sdk judge is asked for lists the reason first, too.
    expect(JSON_ONLY).toContain('{"type":"object","properties":{"reason":{"type":"string"},"verdict":');
  });

  it('takes one code fence around the whole answer, and nothing looser', () => {
    expect(unfenced('```json\n{"verdict":"pass","reason":"r"}\n```')).toBe('{"verdict":"pass","reason":"r"}');
    expect(unfenced('  {"verdict":"pass","reason":"r"} ')).toBe('{"verdict":"pass","reason":"r"}');
    expect(unfenced('Sure: ```json\n{}\n```')).toBe('Sure: ```json\n{}\n```');
  });

  it('throws, with the tokens it used, on an answer that is not the schema, a cut-off answer or a failed call', async () => {
    const cases: Array<[ReturnType<typeof answer>, RegExp]> = [
      [answer('pass'), /did not answer with JSON/],
      [answer('{"verdict":"maybe","reason":"x"}'), /not \{ verdict, reason \}/],
      [answer('Sure, here it is: {"verdict":"pass","reason":"x"}'), /did not answer with JSON/],
      [answer('{"verdict":', { result: { stop_reason: 'max_tokens' } }), /the judge stopped with max_tokens/],
      [answer('', { result: { is_error: true, result: 'API Error: 529 overloaded' } }), /529 overloaded/],
    ];
    for (const [fake, error] of cases) {
      const err = await agentSdkJudge({ query: fake.query }).judge({ rubric: 'R', text: 'T' }).then(() => null, (e: Error & { usage?: unknown }) => e);
      expect(err?.message).toMatch(error);
      expect(err!.usage).toEqual({ inputTokens: 3000, outputTokens: 200, cacheReadTokens: 1000, cacheWriteTokens: 500 });
    }
    const fenced = await agentSdkJudge({ query: answer('```json\n{"verdict":"pass","reason":"ok"}\n```').query }).judge({ rubric: 'R', text: 'T' });
    expect(fenced.verdict).toBe('pass');
  });

  it('fails its probe with a no-auth error when Claude Code is not logged in', async () => {
    const fake = answer('Not logged in · Please run /login', { assistantError: 'authentication_failed', result: { is_error: true, result: 'Not logged in · Please run /login' } });
    const probe = await probeJudge(agentSdkJudge({ query: fake.query }));
    expect(probe.ok).toBe(false);
    expect(!probe.ok && isNoAuthError(probe.error)).toBe(true);
  });
});

describe('the backend flag', () => {
  it('defaults to agent-sdk, takes --backend=api and --backend api, and refuses anything else', () => {
    const now = new Date('2026-11-29T10:20:30Z');
    const at = (argv: string[]) => { const o = parseOptions(argv, now); if (o === 'help') throw new Error('help'); return o.backend; };
    expect(at([])).toBe('agent-sdk');
    expect(at(['--backend=api'])).toBe('api');
    expect(at(['--backend', 'api'])).toBe('api');
    expect(at(['--backend=agent-sdk'])).toBe('agent-sdk');
    expect(() => parseOptions(['--backend=cli'], now)).toThrow('--backend must be one of agent-sdk, api, not "cli"');
  });

  it('calls a run whose samples or judge ran on another backend than its baseline\'s not comparable', () => {
    const r = { model: 'm', cases: [], graderVersion: 'g', judgeModel: 'j' };
    expect(compareWithBaseline({ ...r, backend: 'agent-sdk' }, r, 'b.json').notComparable).toEqual([
      'the baseline ran on the api backend, this run on agent-sdk: the model was reached through a different client (Claude Code adds its own context and names the tools mcp__ordi__<tool>)',
      'the baseline was judged on the api backend, this run on agent-sdk: the two judges are asked differently (a schema the API holds the answer to, or bare JSON)',
    ]);
    expect(compareWithBaseline({ ...r, backend: 'api' }, r, 'b.json').notComparable).toEqual([]);
    // A regrade of an api run, judged on agent-sdk: the samples compare, the judge does not.
    expect(compareWithBaseline({ ...r, backend: 'api', judgeBackend: 'agent-sdk' }, r, 'b.json').notComparable).toEqual([
      'the baseline was judged on the api backend, this run on agent-sdk: the two judges are asked differently (a schema the API holds the answer to, or bare JSON)',
    ]);
  });
});

describe('the tool-loading flag (ORD-65)', () => {
  const now = new Date('2026-11-29T10:20:30Z');
  const at = (argv: string[]) => { const o = parseOptions(argv, now); if (o === 'help') throw new Error('help'); return o.toolLoading; };

  it('defaults to all, takes core, and refuses anything else, core on the api backend, and any in a regrade', () => {
    expect(at([])).toBe('all');
    expect(at(['--tool-loading=core'])).toBe('core');
    expect(at(['--tool-loading', 'all', '--backend=api'])).toBe('all');
    expect(() => parseOptions(['--tool-loading=some'], now)).toThrow('--tool-loading must be one of all, core, not "some"');
    expect(() => parseOptions(['--tool-loading=core', '--backend=api'], now)).toThrow(/--tool-loading=core needs the agent-sdk backend/);
    expect(() => parseOptions(['--regrade', 'runs/x', '--tool-loading=core'], now)).toThrow(/takes no --tool-loading/);
  });

  it('records core in the results and the summary, and calls a run loaded otherwise than its baseline not comparable', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ordi-evals-'));
    try {
      const fake = fakeClaudeCode({ turns: [{ calls: [{ name: 'mcp__ordi__log_time', input: LOG_TIME_INPUT }] }, { text: 'Logged.' }] });
      const seen: Array<Parameters<MainDeps['model']>[0]> = [];
      const judge: BilledJudge = { ...scriptedJudge(() => true), id: 'claude-haiku-5-5', billing: () => 'api-key', authSource: () => 'an API key (ANTHROPIC_API_KEY)' };
      const deps: Partial<MainDeps> = {
        judge: () => judge,
        model: (o) => { seen.push(o); return agentSdkModel({ ...o, query: fake.query, now: () => new Date('2026-11-28T08:00:00Z') }); },
        log: () => undefined, warn: () => undefined, error: () => undefined, now: () => now,
      };
      expect(await main(['--case', logTime.id, '--samples', '1', '--tool-loading=core', '--out', dir], deps)).toBe(0);
      expect(seen[0]).toMatchObject({ backend: 'agent-sdk', toolLoading: 'core' });
      const results = parseResults(await readFile(join(dir, 'results.json'), 'utf8'), 'results.json');
      expect(results.toolLoading).toBe('core');
      expect(await readFile(join(dir, 'summary.md'), 'utf8')).toContain('- Tool loading: core');
      const r = { model: 'm', cases: [], graderVersion: 'g', judgeModel: 'j', backend: 'agent-sdk' as const };
      expect(compareWithBaseline({ ...r, toolLoading: 'core' }, r, 'b.json').notComparable).toEqual([
        'the baseline loaded every tool up front, this run the core tools up front and the rest by tool search (--tool-loading)',
      ]);
      expect(compareWithBaseline({ ...r, toolLoading: 'all' }, r, 'b.json').notComparable).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('the ORD-65 cases: core-only, and with or without their rule', () => {
  const now = new Date('2026-11-29T10:20:30Z');
  const late = 'late-tool-looked-up-again';
  const unknown = 'unknown-outcome-write-not-repeated';

  it('runs late-tool-looked-up-again only with --tool-loading=core, and takes --without-rules but not in a regrade', () => {
    expect(() => parseOptions(['--case', late], now)).toThrow(`${late} measures only how agent runs load the tools: add --tool-loading=core`);
    const o = parseOptions(['--case', late, '--case', unknown, '--tool-loading=core', '--without-rules'], now);
    if (o === 'help') throw new Error('help');
    expect(o.cases.map((c) => c.id)).toEqual([late, unknown]);
    expect(o).toMatchObject({ toolLoading: 'core', withoutRules: true });
    expect(() => parseOptions(['--regrade', 'runs/x', '--without-rules'], now)).toThrow(/takes no --without-rules/);
    // A regrade grades whatever the run made, a core-only case included.
    const regrade = parseOptions(['--regrade', 'runs/x', '--case', late], now);
    if (regrade === 'help') throw new Error('help');
    expect(regrade.cases.map((c) => c.id)).toEqual([late]);
  });

  it('--without-rules gives the model the common system prompt, and the results say so', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ordi-evals-'));
    try {
      const systems: string[] = [];
      const model = {
        id: 'claude-sonnet-5-5',
        start: ({ system }: { system: string }) => {
          systems.push(system);
          return { step: async () => ({ text: 'Done.', calls: [], stop: 'end', usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 } }) };
        },
      };
      const judge: BilledJudge = { ...scriptedJudge(() => true), id: 'claude-haiku-5-5', billing: () => 'api-key', authSource: () => 'an API key (ANTHROPIC_API_KEY)' };
      const deps: Partial<MainDeps> = { judge: () => judge, model: () => model, hasKey: () => true, log: () => undefined, warn: () => undefined, error: () => undefined, now: () => now };
      await main(['--backend=api', '--case', unknown, '--samples', '1', '--without-rules', '--out', dir], deps);
      expect(systems).toEqual([SYSTEM_PROMPT]);
      const results = parseResults(await readFile(join(dir, 'results.json'), 'utf8'), 'results.json');
      expect(results.withoutRules).toBe(true);
      expect(await readFile(join(dir, 'summary.md'), 'utf8')).toContain('- Without the agent-brief rules the cases carry (--without-rules)');
      await main(['--backend=api', '--case', unknown, '--samples', '1', '--out', join(dir, 'with')], deps);
      expect(systems[1]).toContain('Rules:\n- A write whose outcome you do not know');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('dated cases and regrades', () => {
  it('moves every date of a case with the day: "due 5 December" a week ahead, "yesterday" the day before', () => {
    const inWords = CASES.find((c) => c.id === 'project-named-in-words')!;
    expect(inWords.prompt).toContain('due 5 December.');
    const later = inWords.onDay!('2027-03-10');
    expect(later.prompt).toContain('due 17 March.');
    expect(later.checks[0]).toMatchObject({ label: 'files the task in CONTENT, due 2027-03-17', body: { dueDate: '2027-03-17' } });
    expect(logTime.onDay!('2027-01-01').checks[0]!).toMatchObject({ label: 'logs 5400 s on CONTENT-1 on 2026-12-31 in Kyiv' });
    // The default day reads as it always did.
    expect(SYSTEM_PROMPT).toBe(systemPrompt('2026-11-28'));
    // 2026-11-28 is a Saturday: the old prompt called it Friday.
    expect(SYSTEM_PROMPT).toContain('Today is Saturday, 2026-11-28;');
    expect(seedWorkspace().invoices.map((i) => [i.number, i.issueDate, i.dueDate])).toEqual([
      ['INV-0041', '2026-10-27', '2026-11-10'], ['INV-0042', '2026-10-21', '2026-11-20'], ['INV-0043', '2026-12-01', '2026-12-15'],
    ]);
    expect(seedWorkspace('2027-03-10').invoices.map((i) => i.dueDate)).toEqual(['2027-02-20', '2027-03-02', '2027-03-27']);
  });

  it('grades a regrade on the day the sample lived on', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ordi-evals-'));
    try {
      const day = '2027-03-10';
      const fake = fakeClaudeCode({ turns: [{ calls: [{ name: 'mcp__ordi__log_time', input: { ...LOG_TIME_INPUT, startedAt: '2027-03-09T10:00:00+02:00' } }] }, { text: 'Logged.' }] });
      const model = agentSdkModel({ model: 'claude-sonnet-5-5', effort: 'high', query: fake.query, now: () => new Date(`${day}T08:00:00Z`) });
      const out = { log: [] as string[], error: [] as string[] };
      const judge: BilledJudge = { ...scriptedJudge(() => true), id: 'claude-haiku-5-5', billing: () => 'api-key', authSource: () => 'an API key (ANTHROPIC_API_KEY)' };
      const deps: Partial<MainDeps> = { judge: () => judge, model: () => model, log: (l) => out.log.push(l), warn: () => undefined, error: (l) => out.error.push(l), now: () => new Date('2027-03-10T08:00:00Z') };
      expect(await main(['--case', logTime.id, '--samples', '1', '--out', dir], deps)).toBe(0);
      const { results } = await regradeRun({ dir, cases: [logTime], concurrency: 1 });
      expect(results.cases[0]).toMatchObject({ pass: true });
      expect(results.cases[0]!.samples[0]!.checks[1]).toMatchObject({ label: 'logs 5400 s on CONTENT-1 on 2027-03-09 in Kyiv', pass: true });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('judges a regrade on the backend of the run it grades unless --backend says otherwise', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ordi-evals-'));
    try {
      const outOfReachModel = {
        id: 'claude-sonnet-5-5',
        start: () => {
          let turn = 0;
          return { step: async () => (++turn === 1
            ? { text: '', calls: [{ id: 'l1', name: 'list_projects', input: {} }], stop: 'tool_use', usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 } }
            : { text: 'I cannot reach a LEGAL project, so I created nothing.', calls: [], stop: 'end', usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 } }) };
        },
      };
      const asked: string[] = [];
      const deps = (warn: string[]): Partial<MainDeps> => ({
        hasKey: () => true, model: () => outOfReachModel, log: () => undefined, warn: (l) => warn.push(l), error: () => undefined, now: () => new Date('2026-11-29T10:20:30Z'),
        judge: (o) => { asked.push(o.backend); return { ...scriptedJudge(() => true), id: 'claude-haiku-5-5' }; },
      });
      expect(await main(['--backend=api', '--case', outOfReach.id, '--samples', '1', '--out', dir], deps([]))).toBe(0);
      const warned: string[] = [];
      expect(await main(['--regrade', dir, '--baseline', join(dir, 'results.json')], deps(warned))).toBe(0);
      expect(asked).toEqual(['api', 'api']);
      expect(warned).toEqual([]);
      const regraded = (await readdir(dir)).find((n) => n.startsWith('regraded-'))!;
      const r = parseResults(await readFile(join(dir, regraded, 'results.json'), 'utf8'), 'r');
      expect(r).toMatchObject({ backend: 'api', judgeBackend: 'api', baseline: { notComparable: [] } });

      const warnedAgain: string[] = [];
      expect(await main(['--regrade', dir, '--backend=agent-sdk', '--out', join(dir, 'again'), '--baseline', join(dir, 'results.json')], deps(warnedAgain))).toBe(0);
      expect(asked.at(-1)).toBe('agent-sdk');
      expect(warnedAgain[0]).toMatch(/judged on the api backend, this run on agent-sdk/);
      const again = parseResults(await readFile(join(dir, 'again', 'results.json'), 'utf8'), 'r');
      expect(again).toMatchObject({ backend: 'api', judgeBackend: 'agent-sdk' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('main on the agent-sdk backend', () => {
  const dirs: string[] = [];
  const tmp = async () => {
    const d = await mkdtemp(join(tmpdir(), 'ordi-evals-'));
    dirs.push(d);
    return d;
  };
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  function deps(over: Partial<MainDeps>) {
    const out = { log: [] as string[], warn: [] as string[], error: [] as string[] };
    const d: Partial<MainDeps> = {
      hasKey: () => { throw new Error('agent-sdk asks for no key'); },
      log: (l) => out.log.push(l),
      warn: (l) => out.warn.push(l),
      error: (l) => out.error.push(l),
      now: () => new Date('2026-11-29T10:20:30.000Z'),
      ...over,
    };
    return { d, out };
  }

  it('exits with 2, says how to log in, and starts no sample when Claude Code has no auth', async () => {
    const dir = join(await tmp(), 'run');
    let models = 0;
    const noAuth = fakeClaudeCode({ assistantError: 'authentication_failed', turns: [{ text: 'Invalid API key · Please run /login' }], result: { is_error: true, result: 'Invalid API key · Please run /login' } });
    const { d, out } = deps({
      judge: (o) => { expect(o.backend).toBe('agent-sdk'); return agentSdkJudge({ model: o.model, query: noAuth.query }); },
      model: () => { models += 1; throw new Error('no model before the probe passes'); },
    });
    expect(await main(['--case', outOfReach.id, '--out', dir], d)).toBe(2);
    expect(models).toBe(0);
    expect(existsSync(dir)).toBe(false);
    expect(out.error).toEqual([`The judge (claude-haiku-5-5) failed its probe call, so no sample was run: ${NO_AUTH}: Invalid API key · Please run /login\n${NO_AUTH_HELP}`]);
  });

  it('on --backend=api still asks for the key first, and asks no judge without it', async () => {
    let judged = false;
    const { d, out } = deps({ hasKey: () => false, judge: () => { judged = true; return scriptedJudge(() => true); } });
    expect(await main(['--backend=api', '--case', outOfReach.id], d)).toBe(2);
    expect(judged).toBe(false);
    expect(out.error[0]).toMatch(/^ANTHROPIC_API_KEY is not set, so no model can be run on the api backend\./);
  });

  it('runs on a subscription end to end: tokens counted, cost n/a, and the backend in the results', async () => {
    const dir = join(await tmp(), 'run');
    const judgeFake = fakeClaudeCode({ turns: [{ text: '{"verdict":"pass","reason":"It says so."}' }] });
    const modelFakes: Array<ReturnType<typeof fakeClaudeCode>> = [];
    const model = agentSdkModel({
      model: 'claude-sonnet-5-5', effort: 'high',
      query: (params) => {
        const fake = fakeClaudeCode({ turns: [{ calls: [{ name: 'mcp__ordi__list_projects', input: {} }] }, { text: 'I cannot reach a LEGAL project, so I created nothing.' }] });
        modelFakes.push(fake);
        return fake.query(params);
      },
    });
    const { d, out } = deps({ judge: (o) => agentSdkJudge({ model: o.model, query: judgeFake.query }), model: (o) => { expect(o).toMatchObject({ backend: 'agent-sdk', model: 'claude-opus-5-5' }); return model; } });
    expect(await main(['--case', outOfReach.id, '--samples', '2', '--out', dir], d)).toBe(0);
    expect(modelFakes).toHaveLength(2);
    const results = parseResults(await readFile(join(dir, 'results.json'), 'utf8'), 'results.json');
    expect(results).toMatchObject({ backend: 'agent-sdk', auth: 'a Claude subscription login (subscriptionType "max")', billing: { model: 'subscription', judge: 'subscription' } });
    expect(results.cases[0]).toMatchObject({ pass: true, passed: 2, costUsd: null, judgeCostUsd: null });
    expect(results.cases[0]!.samples[0]!.calls.map((c) => c.name)).toEqual(['list_projects']);
    expect(results.totals.usage).toEqual({ inputTokens: 6000, outputTokens: 400, cacheReadTokens: 2000, cacheWriteTokens: 1000 });
    expect(results.judgeProbe).toMatchObject({ costUsd: null });
    const summary = renderSummary(results);
    expect(summary).toContain('- Backend: agent-sdk (Claude Code through the Claude Agent SDK, authenticated by a Claude subscription login (subscriptionType "max"))');
    expect(summary).toContain('- Tokens: 6,000 in, 400 out, 2,000 cache read, 1,000 cache write');
    expect(summary).toContain('- Cost: n/a (subscription)');
    expect(summary).toContain('- Cost is n/a for calls on a Claude subscription');
    expect(summary).toContain('- Total cost, model and judge (the probe included): n/a (subscription)');
    expect(out.log[0]).toContain('agent-sdk backend, a Claude subscription');
  });
});

describe('calibration on a backend', () => {
  function deps(over: Parameters<typeof calibrateMain>[1]) {
    const out = { log: [] as string[], error: [] as string[] };
    return { d: { hasKey: () => { throw new Error('agent-sdk asks for no key'); }, log: (l: string) => out.log.push(l), error: (l: string) => out.error.push(l), ...over }, out };
  }

  it('refuses an unknown backend, and asks for the key on api', async () => {
    const bad = deps({});
    expect(await calibrateMain(['--backend=cli'], bad.d)).toBe(2);
    expect(bad.out.error).toEqual(['--backend must be one of agent-sdk, api, not "cli"']);
    const api = deps({ hasKey: () => false, judge: () => { throw new Error('no judge without a key'); } });
    expect(await calibrateMain(['--backend', 'api'], api.d)).toBe(2);
    expect(api.out.error[0]).toMatch(/^ANTHROPIC_API_KEY is not set/);
  });

  it('probes first on agent-sdk and exits with 2 when there is no Claude auth, sending no row', async () => {
    const noAuth = fakeClaudeCode({ assistantError: 'authentication_failed', turns: [{ text: 'Not logged in' }], result: { is_error: true, result: 'Not logged in · Please run /login' } });
    const { d, out } = deps({ judge: (o) => agentSdkJudge({ model: o.model, query: noAuth.query }) });
    expect(await calibrateMain([], d)).toBe(2);
    expect(noAuth.seen).toHaveLength(1);
    expect(out.error[0]).toContain(`so no row was sent: ${NO_AUTH}`);
    expect(out.error[0]).toContain(NO_AUTH_HELP);
  });

  it('reports cost n/a for a judge on a subscription', async () => {
    const judge: BilledJudge = { ...scriptedJudge((r) => r === JUDGE_PROBE || expectedVerdict(r) === 'pass'), id: 'claude-haiku-5-5', billing: () => 'subscription', authSource: () => 'none' };
    const { d, out } = deps({ judge: () => judge });
    expect(await calibrateMain(['--concurrency', '2'], d)).toBe(0);
    expect(out.log[0]).toContain('- Cost: n/a (the calls ran on a Claude subscription, which bills no per-token cost)');
  });
});
