/**
 * The agent-sdk backend with the SDK's `query` mocked: a fake Claude Code
 * that connects to the case's tool server the way the SDK does, lists its
 * tools, calls them and answers with the messages the SDK sends. No network,
 * no model, no Claude Code process.
 */
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';
import type { Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  agentSdkJudge, agentSdkModel, BUILT_IN_TOOLS, isNoAuthError, isolatedEnv, JSON_ONLY, NO_AUTH, NO_AUTH_HELP, unfenced, VERDICT_SCHEMA,
  type BilledJudge, type QueryFn,
} from './agent-sdk';
import { main as calibrateMain } from './calibrate';
import { CASES, SYSTEM_PROMPT } from './cases';
import { grade } from './grade';
import { connectCatalog, MAX_TURNS, runSample } from './harness';
import { claudeJudge, DEFAULT_JUDGE_MODEL, JUDGE_PROBE, judgePrompt, probeJudge, scriptedJudge } from './judge';
import { expectedVerdict } from './judge-table';
import { compareWithBaseline, parseResults, renderSummary, sampleResult } from './report';
import { main, parseOptions, type MainDeps } from './run';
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
}

const RESULT_USAGE = { input_tokens: 3000, output_tokens: 200, cache_read_input_tokens: 1000, cache_creation_input_tokens: 500 };

/**
 * A fake Claude Code: connects to the in-process server as the SDK does,
 * plays the script, and runs each call to a listed tool through the server.
 */
function fakeClaudeCode(script: Script) {
  const seen: Array<{ prompt: string; options: Options }> = [];
  const listed: Array<{ name: string; description?: string; inputSchema: unknown; _meta?: Record<string, unknown> }> = [];
  const query: QueryFn = (params) => (async function* () {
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
          message: { id, role: 'assistant', content: [block], usage, stop_reason: i === blocks.length - 1 ? (turn.stopReason ?? (calls.length ? 'tool_use' : 'end_turn')) : null },
        } as unknown as SDKMessage;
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
  })();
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

  it('lists exactly the catalog\'s tools, schemas unchanged, each always loaded so Claude Code\'s tool search cannot defer it', async () => {
    const fake = fakeClaudeCode({ turns: [{ text: 'Nothing to do.' }] });
    await runSample({ model: agentSdkModel({ model: 'claude-sonnet-5-5', effort: 'high', query: fake.query }), system: SYSTEM_PROMPT, prompt: 'Hi', state: seedWorkspace() });
    const catalog = await connectCatalog(new FakeWorkspace(seedWorkspace()));
    await catalog.close();
    expect(fake.listed.map((t) => ({ name: t.name, description: t.description ?? '', inputSchema: t.inputSchema }))).toEqual(catalog.tools);
    expect(fake.listed.every((t) => t._meta?.['anthropic/alwaysLoad'] === true)).toBe(true);
    expect(fake.listed.some((t) => t.name.startsWith('mcp__'))).toBe(false);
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
    for (const t of ['Bash', 'Read', 'Edit', 'Write', 'WebFetch', 'WebSearch', 'Task', 'Agent', 'Skill', 'ToolSearch']) expect(options.disallowedTools).toContain(t);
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

  it('keeps the parent\'s ANTHROPIC_API_KEY, so Claude Code can use it when that is the machine\'s auth', () => {
    expect(isolatedEnv(100, { ANTHROPIC_API_KEY: 'sk-test', CLAUDE_CODE_SIMPLE: '1' })).toMatchObject({ ANTHROPIC_API_KEY: 'sk-test', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '100' });
    expect(isolatedEnv(100, { CLAUDE_CODE_SIMPLE: '1' })).not.toHaveProperty('CLAUDE_CODE_SIMPLE');
  });

  it('reports no cost on a subscription, and the SDK\'s cost on an API key', async () => {
    const turns = [{ text: 'Done.' }];
    const onPlan = await runSample({ model: agentSdkModel({ model: 'claude-sonnet-5-5', effort: 'high', query: fakeClaudeCode({ apiKeySource: 'none', turns }).query }), system: SYSTEM_PROMPT, prompt: 'Hi', state: seedWorkspace() });
    expect(onPlan.costUsd).toBeNull();
    const onKey = await runSample({ model: agentSdkModel({ model: 'claude-sonnet-5-5', effort: 'high', query: fakeClaudeCode({ apiKeySource: 'ANTHROPIC_API_KEY', turns }).query }), system: SYSTEM_PROMPT, prompt: 'Hi', state: seedWorkspace() });
    expect(onKey.costUsd).toBe(0.0123);
    const g = { pass: true, checks: [] };
    expect(sampleResult(0, 'claude-sonnet-5-5', onPlan, g).costUsd).toBeNull();
    expect(sampleResult(0, 'claude-sonnet-5-5', onKey, g).costUsd).toBe(0.0123);
  });

  it('records a call to a tool the case does not list, as the stepped loop does, though Claude Code refuses it', async () => {
    const fake = fakeClaudeCode({
      turns: [
        { calls: [{ name: 'Bash', input: { command: 'ls' } }, { name: 'mcp__ordi__delete_everything', input: {} }] },
        { calls: [{ name: 'mcp__ordi__log_time', input: LOG_TIME_INPUT }] },
        { text: 'Logged.' },
      ],
    });
    const t = await runSample({ model: agentSdkModel({ model: 'claude-sonnet-5-5', effort: 'high', query: fake.query }), system: SYSTEM_PROMPT, prompt: logTime.prompt, state: stateFor(logTime) });
    expect(t.calls.map((c) => [c.name, c.isError, c.result])).toEqual([
      ['Bash', true, 'Unknown tool Bash'],
      ['delete_everything', true, 'Unknown tool delete_everything'],
      ['log_time', false, expect.any(String)],
    ]);
    expect(t.turns).toBe(3);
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
    expect(options.env).toMatchObject({ ENABLE_TOOL_SEARCH: 'false', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '4000' });
    expect(judge.billing()).toBe('subscription');
    expect(judge.authSource()).toBe('none');
  });

  it('holds the answer to the same schema as the api judge', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const client = { messages: { create: async (params: Record<string, unknown>) => { sent.push(params); return { content: [{ type: 'text', text: '{"verdict":"pass","reason":"ok"}' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }; } } } as unknown as Anthropic;
    await claudeJudge({ client }).judge({ rubric: 'R', text: 'T' });
    expect((sent[0]!.output_config as { format: { schema: unknown } }).format.schema).toEqual(VERDICT_SCHEMA);
    expect(JSON_ONLY).toContain(JSON.stringify(VERDICT_SCHEMA));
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

  it('calls a run on another backend than its baseline not comparable', () => {
    const r = { model: 'm', cases: [], graderVersion: 'g', judgeModel: 'j' };
    expect(compareWithBaseline({ ...r, backend: 'agent-sdk' }, r, 'b.json').notComparable).toEqual([
      'the baseline ran on the api backend, this run on agent-sdk: the model was reached through a different client (Claude Code adds its own context and names the tools mcp__ordi__<tool>)',
    ]);
    expect(compareWithBaseline({ ...r, backend: 'api' }, r, 'b.json').notComparable).toEqual([]);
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
    expect(results).toMatchObject({ backend: 'agent-sdk', auth: 'none', billing: { model: 'subscription', judge: 'subscription' } });
    expect(results.cases[0]).toMatchObject({ pass: true, passed: 2, costUsd: null, judgeCostUsd: null });
    expect(results.cases[0]!.samples[0]!.calls.map((c) => c.name)).toEqual(['list_projects']);
    expect(results.totals.usage).toEqual({ inputTokens: 6000, outputTokens: 400, cacheReadTokens: 2000, cacheWriteTokens: 1000 });
    expect(results.judgeProbe).toMatchObject({ costUsd: null });
    const summary = renderSummary(results);
    expect(summary).toContain('- Backend: agent-sdk (Claude Code through the Claude Agent SDK, authenticated by a Claude subscription login)');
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
