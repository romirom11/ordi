/**
 * Which ordi tools an agent run puts in the prompt up front (ORD-65), read off
 * the real Claude Code the Agent SDK bundles: the production adapter
 * (createClaudeCodeAdapter) with the run's own MCP servers (runMcpServers),
 * its allowed and disallowed tools and permission mode dontAsk, against the
 * real ordi catalog served over Streamable HTTP and a fake Messages API on
 * 127.0.0.1. A dummy key and a throwaway config dir: no network, no model.
 *
 * The scripted model calls get_task on its first turn, finds a CRM tool that
 * is not loaded with ToolSearch, and calls it. The same run with the old
 * server-wide alwaysLoad measures what the change saves.
 *
 * An MCP-only run (a conversation's or an automation's, ORD-45) disallows
 * ToolSearch with every other built-in tool: Claude Code then turns tool
 * search off and sends every ordi tool in full.
 *
 * A background command that finishes after the run's report starts another
 * turn: the run keeps its report, says what that turn said or failed with
 * (the budget, an API error, a limit), and counts its usage.
 *
 * Skipped when the bundled binary for this platform is not installed.
 */
import type { AddressInfo } from 'node:net';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { query as sdkQuery, type Options, type SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { buildServer, preloadOfQuery } from '@ordi/mcp/server';
import { OrdiClient } from '@ordi/mcp/client';
import { MCP_PRELOAD_PARAM, MCP_TOOLS, mcpRunCoreTools } from '@ordi/shared';
import { createClaudeCodeAdapter, type QueryFn } from '../domains/agents/runtime/claude-code';
import { allowedToolsFor, DISALLOWED_TOOLS, MCP_ONLY_DISALLOWED_TOOLS } from '../domains/agents/runtime/tools';
import type { RuntimeEvent, RuntimeMcpServer, RuntimeOutcome } from '../domains/agents/runtime/types';
import { runMcpServers } from '../workers/agent-runs';

function cliInstalled(): boolean {
  try {
    const sdk = createRequire(import.meta.url).resolve('@anthropic-ai/claude-agent-sdk');
    createRequire(sdk).resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/package.json`);
    return true;
  } catch {
    return false;
  }
}

type Block = Record<string, unknown>;
interface Captured { url: string; body: Record<string, any> }
interface SentTool { name: string; description?: string; input_schema?: unknown; defer_loading?: boolean }

const PREFIX = 'mcp__ordi__';
const TASK_ID = randomUUID();
const REPORT = { status: 'done', summary: 'Read the task and the open deals.', verification: null, risks: null, prUrl: null, branch: null, question: null };

/**
 * The main loop's requests carry the report tool (the adapter's outputFormat)
 * or, in an MCP-only run without a report, ordi's tools; anything else Claude
 * Code asks (a title, a check) gets plain text.
 */
const isMain = (body: Record<string, any>) => (body.tools ?? []).some((t: SentTool) => t.name === 'StructuredOutput' || t.name.startsWith(PREFIX));

/** The text a scripted run ends its report's turn with: a main-loop request whose history holds it comes after the report. */
const REPORTED = 'Reported.';

/** How the fake answers a request that comes after the report: an HTTP error, or these blocks, optionally with a usage that costs a lot. */
interface LateReply { blocks?: Block[]; status?: number; error?: Record<string, unknown>; headers?: Record<string, string>; inputTokens?: number }

const afterReport = (body: Record<string, any>) => (body.messages ?? []).some((m: any) => m.role === 'assistant' && JSON.stringify(m.content).includes(REPORTED));

/** A Messages API that answers the main loop's requests with the turns given, in order, and streams them back. */
function fakeMessagesApi() {
  const requests: Captured[] = [];
  let turns: Block[][] = [];
  let late: LateReply | undefined;
  let main = 0;
  let n = 0;
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      requests.push({ url: req.url ?? '', body });
      if (!req.url?.startsWith('/v1/messages') || req.url.includes('count_tokens')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ input_tokens: 10 }));
        return;
      }
      const lateReply = late && isMain(body) && afterReport(body) ? late : undefined;
      if (lateReply?.status) {
        res.writeHead(lateReply.status, { 'content-type': 'application/json', ...lateReply.headers });
        res.end(JSON.stringify({ type: 'error', error: lateReply.error ?? { type: 'api_error', message: 'error' } }));
        return;
      }
      const content = lateReply?.blocks ?? (isMain(body) ? turns[Math.min(main++, turns.length - 1)]! : [{ type: 'text', text: 'ok' }]);
      const stop = content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn';
      n += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      send('message_start', { type: 'message_start', message: { id: `msg_${n}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: lateReply?.inputTokens ?? 100, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
      content.forEach((block, index) => {
        if (block.type === 'text') {
          send('content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
          send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text } });
        } else {
          send('content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} } });
          send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
        }
        send('content_block_stop', { type: 'content_block_stop', index });
      });
      send('message_delta', { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 20 } });
      send('message_stop', { type: 'message_stop' });
      res.end();
    });
  });
  /** The main loop's next requests are answered with these turns. */
  const play = (next: Block[][], nextLate?: LateReply) => { turns = next; late = nextLate; main = 0; };
  return { server, requests, play };
}

/**
 * ordi's catalog over Streamable HTTP at /mcp, stateless and with the
 * `preload` option read as the hosted route (mcp.routes.ts) reads them, and behind it at /api/v1 a stand-in for the API the tools call:
 * the task, and empty lists for everything else.
 */
function ordiOverHttp() {
  const apiCalls: string[] = [];
  let origin = '';
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname.startsWith('/api/v1/')) {
      apiCalls.push(`${req.method} ${url.pathname}`);
      const task = url.pathname === `/api/v1/tasks/${TASK_ID}`;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(task
        ? { id: TASK_ID, number: 1, projectKey: 'AGT', title: 'Fix the flaky login test', description: null, labels: [], assignees: [], links: [] }
        : { data: [], nextCursor: null }));
      return;
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const server = buildServer(new OrdiClient({ baseUrl: origin, token: 'run-token' }), { preload: preloadOfQuery(url.searchParams.get(MCP_PRELOAD_PARAM)) });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    res.on('close', () => { void transport.close(); void server.close(); });
    await transport.handleRequest(req, res, raw ? JSON.parse(raw) : undefined);
  };
  const server = createServer((req, res) => { void handle(req, res).catch((e) => { res.writeHead(500); res.end(String(e)); }); });
  return { server, apiCalls, setOrigin: (o: string) => { origin = o; } };
}

/** Listens on a port the OS picks, so it never holds one a throwaway Postgres (554xx) wants. */
async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  return (server.address() as AddressInfo).port;
}

/**
 * The tools Claude Code defers, by name: 2.1.332 lists them in a system
 * message ("The following deferred tools are now available via ToolSearch.
 * …"), one per line, and sends none of their schemas until ToolSearch loads
 * one.
 */
function deferredNames(body: Record<string, any>): string[] {
  const texts: string[] = [];
  for (const m of body.messages ?? []) {
    if (typeof m.content === 'string') texts.push(m.content);
    else for (const b of m.content ?? []) if (typeof b?.text === 'string') texts.push(b.text);
  }
  const header = 'The following deferred tools are now available via ToolSearch';
  const text = texts.find((t) => t.includes(header));
  if (!text) return [];
  const lines = text.slice(text.indexOf(header)).split('\n').slice(1);
  const end = lines.indexOf('');
  return end < 0 ? lines : lines.slice(0, end);
}

/** What the run's own PreToolUse hook decides for a call of this tool: 'deny', or 'none' when it lets the call through. */
async function preToolUseDecision(options: Options, toolName: string): Promise<string> {
  const matchers = options.hooks?.PreToolUse ?? [];
  const outputs = await Promise.all(matchers.flatMap((m) => m.hooks).map((h) => h({
    hook_event_name: 'PreToolUse', session_id: 'sess', transcript_path: '', cwd: '/',
    tool_name: toolName, tool_input: {}, tool_use_id: `tu-${toolName}`,
  } as never, `tu-${toolName}`, { signal: new AbortController().signal })));
  return outputs.map((o) => (o as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision).find(Boolean) ?? 'none';
}

/** Bytes of the tool definitions the model has in context: every tool sent without defer_loading. */
const upFrontBytes = (tools: SentTool[]) => tools.filter((t) => !t.defer_loading).reduce((sum, t) => sum + Buffer.byteLength(JSON.stringify(t), 'utf8'), 0);

describe.skipIf(!cliInstalled())('agent run tool loading against the bundled Claude Code and a local fake Messages API', () => {
  const api = fakeMessagesApi();
  const ordi = ordiOverHttp();
  let apiUrl = '';
  let base = '';
  let dir = '';

  beforeAll(async () => {
    apiUrl = `http://127.0.0.1:${await listen(api.server)}`;
    base = `http://127.0.0.1:${await listen(ordi.server)}`;
    ordi.setOrigin(base);
    dir = await mkdtemp(join(tmpdir(), 'ordi-tool-loading-'));
  });

  afterAll(async () => {
    await new Promise((resolve) => api.server.close(resolve));
    await new Promise((resolve) => ordi.server.close(resolve));
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  /**
   * One run through the production adapter. The only thing added to what the
   * worker passes is ANTHROPIC_BASE_URL, pointing Claude Code at the fake API:
   * the adapter builds the child's environment itself and lets no ANTHROPIC_
   * variable in from a run's extras.
   */
  async function run(name: string, mcpServers: Record<string, RuntimeMcpServer>, turns: Block[][], opts: { mcpOnly?: boolean; late?: LateReply; maxBudgetUsd?: number; reportGraceMs?: number } = {}) {
    api.play(turns, opts.late);
    const before = api.requests.length;
    let sentOptions: Options | undefined;
    /** The result messages the SDK yielded: one per query turn, more when the run goes on after its report. */
    const results: SDKResultMessage[] = [];
    const query: QueryFn = ({ prompt, options }) => {
      sentOptions = options;
      const stream = sdkQuery({ prompt, options: { ...options, env: { ...options!.env, ANTHROPIC_BASE_URL: apiUrl } } });
      return (async function* () {
        for await (const m of stream) {
          if (m.type === 'result') results.push(m);
          yield m;
        }
      })();
    };
    const events: RuntimeEvent[] = [];
    const cwd = await mkdtemp(join(dir, `${name}-cwd-`));
    const outcome: RuntimeOutcome = await createClaudeCodeAdapter(query).run({
      prompt: `Work on task AGT-1 (id ${TASK_ID}). Call get_task first.`,
      systemAppend: 'Rules of engagement.',
      cwd,
      configDir: await mkdtemp(join(dir, `${name}-config-`)),
      credential: { provider: 'anthropic', kind: 'api_key', secret: 'sk-ant-fake-local' },
      model: 'claude-sonnet-5-5',
      mcpServers,
      maxTurns: 10,
      maxBudgetUsd: opts.maxBudgetUsd ?? null,
      ...(opts.reportGraceMs ? { reportGraceMs: opts.reportGraceMs } : {}),
      // As the worker passes them (workers/agent-runs.ts) for a task run, or for an MCP-only one.
      allowedTools: allowedToolsFor(Object.keys(mcpServers), { mcpOnly: opts.mcpOnly }),
      disallowedTools: opts.mcpOnly ? MCP_ONLY_DISALLOWED_TOOLS : DISALLOWED_TOOLS,
      ...(opts.mcpOnly ? { builtInTools: false, structuredReport: false } : {}),
      signal: new AbortController().signal,
      onEvent: (e) => { events.push(e); },
    });
    const main = api.requests.slice(before).filter((r) => r.url.startsWith('/v1/messages') && !r.url.includes('count_tokens') && isMain(r.body));
    return { outcome, events, main, results, options: sentOptions, cwd };
  }

  const servers = () => runMcpServers(base, 'run-token', []);

  it('loads the run\'s core tools up front, defers the rest behind ToolSearch, and a deferred CRM tool is found and runs under dontAsk', async () => {
    const { outcome, events, main } = await run('core', servers(), [
      [{ type: 'tool_use', id: 'toolu_1', name: `${PREFIX}get_task`, input: { taskId: TASK_ID } }],
      [{ type: 'tool_use', id: 'toolu_2', name: 'ToolSearch', input: { query: `select:${PREFIX}list_deals`, max_results: 5 } }],
      [{ type: 'tool_use', id: 'toolu_3', name: `${PREFIX}list_deals`, input: {} }],
      [{ type: 'tool_use', id: 'toolu_4', name: 'StructuredOutput', input: REPORT }],
      [{ type: 'text', text: 'Done.' }],
    ]);
    expect(outcome.error).toBeNull();
    expect(outcome).toMatchObject({ status: 'succeeded', report: { status: 'done' } });

    // Turn 1: the run's core tools in full, and no other ordi tool: the rest are
    // named in Claude Code's list of deferred tools, for ToolSearch to load.
    const first = main[0]!.body;
    const sent = first.tools as SentTool[];
    const ordiTools = sent.filter((t) => t.name.startsWith(PREFIX));
    expect(ordiTools.map((t) => t.name.slice(PREFIX.length)).sort()).toEqual([...mcpRunCoreTools()].sort());
    expect(ordiTools.filter((t) => t.defer_loading)).toEqual([]);
    expect(sent.some((t) => t.name === 'ToolSearch' && !t.defer_loading)).toBe(true);
    const deferred = deferredNames(first).filter((name) => name.startsWith(PREFIX)).map((name) => name.slice(PREFIX.length));
    expect(deferred.sort()).toEqual(Object.keys(MCP_TOOLS).filter((name) => !mcpRunCoreTools().includes(name as never)).sort());

    // get_task ran on the first turn: the API saw the task read, and the result is no error.
    const results = events.filter((e): e is Extract<RuntimeEvent, { type: 'tool_result' }> => e.type === 'tool_result');
    const result = (id: string) => results.find((r) => r.toolUseId === id);
    expect(result('toolu_1')).toMatchObject({ isError: false });
    expect(result('toolu_1')!.text).toContain('Fix the flaky login test');
    expect(ordi.apiCalls).toContain(`GET /api/v1/tasks/${TASK_ID}`);

    // ToolSearch is allowed under dontAsk without being listed, and loads
    // list_deals by reference; from then on the tool goes out with
    // defer_loading, its schema resolved where the reference stands.
    expect(result('toolu_2')).toMatchObject({ isError: false });
    expect(JSON.stringify(main[2]!.body.messages)).toContain(JSON.stringify({ type: 'tool_reference', tool_name: `${PREFIX}list_deals` }));
    expect((main[2]!.body.tools as SentTool[]).find((t) => t.name === `${PREFIX}list_deals`)).toMatchObject({ defer_loading: true });
    // The deferred CRM tool then runs, allowed by mcp__ordi__*: its call reached the API.
    expect(result('toolu_3')).toMatchObject({ isError: false });
    expect(ordi.apiCalls.filter((c) => c.includes('/deals'))).not.toEqual([]);
    expect(events.filter((e) => e.type === 'tool_result' && e.isError)).toEqual([]);
  }, 90_000);

  it('an MCP-only run gets every ordi tool in full, no built-in tool and no ToolSearch', async () => {
    const { outcome, main, options } = await run('mcp-only', servers(), [[{ type: 'text', text: 'Logged 2h on AGT-1.' }]], { mcpOnly: true });
    expect(outcome.error).toBeNull();
    expect(outcome).toMatchObject({ status: 'succeeded', report: null, message: 'Logged 2h on AGT-1.' });
    const first = main[0]!.body;
    const sent = first.tools as SentTool[];
    // Every tool of ordi's catalog, none deferred, and none named for ToolSearch to load.
    const ordiTools = sent.filter((t) => t.name.startsWith(PREFIX));
    expect(ordiTools.map((t) => t.name.slice(PREFIX.length)).sort()).toEqual(Object.keys(MCP_TOOLS).sort());
    expect(ordiTools.filter((t) => t.defer_loading)).toEqual([]);
    expect(deferredNames(first)).toEqual([]);
    // Nothing of the harness's own: no ToolSearch, and no report tool either, as the run asks for none.
    // The CLI adds DeferredToolPlaceholder, an inert placeholder ("never call this tool"), sent
    // deferred; it is allowed only so, and the run's hook refuses it like any non-MCP tool.
    const others = sent.filter((t) => !t.name.startsWith(PREFIX));
    expect(others.filter((t) => !(t.name === 'DeferredToolPlaceholder' && t.defer_loading === true)).map((t) => t.name)).toEqual([]);
    expect(sent.some((t) => t.name === 'ToolSearch')).toBe(false);
    expect(await preToolUseDecision(options!, 'DeferredToolPlaceholder')).toBe('deny');
    expect(await preToolUseDecision(options!, 'ToolSearch')).toBe('deny');
    expect(await preToolUseDecision(options!, `${PREFIX}get_task`)).toBe('none');
  }, 90_000);

  it('saves most of the tool definitions an agent run sent up front with the old server-wide alwaysLoad', async () => {
    const report = [[{ type: 'tool_use', id: 'toolu_9', name: 'StructuredOutput', input: REPORT }], [{ type: 'text', text: 'Done.' }]];
    // Before ORD-65: the plain URL, loaded in full.
    const old = await run('all', { ordi: { ...servers().ordi!, url: `${base}/mcp`, alwaysLoad: true } }, report);
    const now = await run('core-again', servers(), report);
    // A person's Claude Code on the plain URL: no hint, so every ordi tool is deferred.
    const person = await run('person', { ordi: { ...servers().ordi!, url: `${base}/mcp` } }, report);
    expect((person.main[0]!.body.tools as SentTool[]).filter((t) => t.name.startsWith(PREFIX)).map((t) => t.name)).toEqual([]);
    const oldTools = old.main[0]!.body.tools as SentTool[];
    const nowTools = now.main[0]!.body.tools as SentTool[];
    // The old configuration: every ordi tool in full.
    expect(oldTools.filter((t) => t.name.startsWith(PREFIX) && !t.defer_loading).length).toBe(Object.keys(MCP_TOOLS).length);
    const ordiOnly = (tools: SentTool[]) => tools.filter((t) => t.name.startsWith(PREFIX));
    const names = (body: Record<string, any>) => Buffer.byteLength(deferredNames(body).filter((n) => n.startsWith(PREFIX)).join('\n'), 'utf8');
    const before = { all: upFrontBytes(oldTools), ordi: upFrontBytes(ordiOnly(oldTools)), ordiNames: names(old.main[0]!.body) };
    const after = { all: upFrontBytes(nowTools), ordi: upFrontBytes(ordiOnly(nowTools)), ordiNames: names(now.main[0]!.body) };
    // For the record: bytes of tool definitions in context on every turn (about 4 bytes a token),
    // and the deferred ordi tools' names Claude Code lists in their place.
    console.info(`[ORD-65] tool definitions up front: before ${before.all} B (ordi ${before.ordi} B), after ${after.all} B (ordi ${after.ordi} B + ${after.ordiNames} B of deferred names)`);
    expect(before.ordiNames).toBe(0);
    expect(after.ordi + after.ordiNames).toBeLessThan(before.ordi / 4);
    expect(after.all).toBeLessThan(before.all);
  }, 90_000);

  const lateRun = (name: string, late?: LateReply, maxBudgetUsd?: number) => run(name, servers(), [
    [{ type: 'tool_use', id: 'toolu_bg', name: 'Bash', input: { command: 'sleep 1 && echo built', run_in_background: true, description: 'Build in the background' } }],
    [{ type: 'tool_use', id: 'toolu_report', name: 'StructuredOutput', input: REPORT }],
    [{ type: 'text', text: REPORTED }],
  ], { late, maxBudgetUsd });

  /** The run went on after its report: a second result, and the first one carried the report. */
  const wentOnAfterReport = (results: SDKResultMessage[]) => {
    expect(results).toHaveLength(2);
    expect((results[0] as { structured_output?: unknown }).structured_output).toMatchObject({ status: 'done' });
    expect((results[1] as { structured_output?: unknown }).structured_output).toBeUndefined();
  };

  it('keeps the report when a background command finishes after it, adds what the late turn said, and sums the usage', async () => {
    const { outcome, events, results, main } = await lateRun('late-text', { blocks: [{ type: 'text', text: 'The build finished green.' }] });
    expect(events.find((e) => e.type === 'tool_result' && e.toolUseId === 'toolu_bg')).toMatchObject({ isError: false });
    wentOnAfterReport(results);
    expect(outcome.error).toBeNull();
    expect(outcome).toMatchObject({ status: 'succeeded', report: { status: 'done', summary: `${REPORT.summary}\n\nAfter the report: The build finished green.` } });
    // Each result counts its own query's requests (100 input tokens each from the fake), and its
    // cost is the session's total so far: what the adapter's sums rely on.
    const afterReport = (r: Captured) => JSON.stringify(r.body.messages).includes('"tool_use_id":"toolu_report"');
    expect(results[0]!.usage.input_tokens).toBe(100 * main.filter((r) => !afterReport(r)).length);
    expect(results[1]!.usage.input_tokens).toBe(100 * main.filter(afterReport).length);
    expect(results[1]!.total_cost_usd).toBeGreaterThan(results[0]!.total_cost_usd);
    // Turns and tokens of both results; the cost is the session's total, from the last one.
    expect(outcome.usage).toMatchObject({
      turns: results[0]!.num_turns + results[1]!.num_turns,
      inputTokens: results[0]!.usage.input_tokens + results[1]!.usage.input_tokens,
      costUsd: results[1]!.total_cost_usd,
    });
  }, 90_000);

  it.each([
    ['past the budget', { blocks: [{ type: 'text', text: 'Checked the build.' }], inputTokens: 5_000_000 }, 5, 'error_max_budget_usd: Reached maximum budget ($5)'],
    ['an API 400', { status: 400, error: { type: 'invalid_request_error', message: 'prompt is too long: 300000 tokens > 200000 maximum' } }, undefined, 'Prompt is too long'],
    ['a 429', { status: 429, error: { type: 'rate_limit_error', message: 'Rate limited' }, headers: { 'x-should-retry': 'false' } }, undefined, 'API Error: Request rejected (429)'],
  ] as Array<[string, LateReply, number | undefined, string]>)('a late turn that fails (%s) ends the run with its report, and says so', async (name, late, budget, reason) => {
    const { outcome, events, results } = await lateRun(`late-${name.replace(/\W+/g, '-')}`, late, budget);
    wentOnAfterReport(results);
    expect(results[1]!.is_error).toBe(true);
    expect(outcome).toMatchObject({ status: 'succeeded', error: null, retryAt: null, report: { status: 'done' } });
    expect(outcome.report!.summary.startsWith(`${REPORT.summary}\n\nA background step failed after the report: `)).toBe(true);
    expect(outcome.report!.summary).toContain(reason);
    expect(events.filter((e) => e.type === 'log' && e.message.startsWith('A turn after the report failed: ') && e.message.includes(reason))).toHaveLength(1);
    expect(outcome.usage.costUsd).toBe(results[1]!.total_cost_usd);
    if (budget) expect(outcome.usage.costUsd).toBeGreaterThan(budget);
  }, 90_000);

  it('stops a run whose background command outlives its report by the grace period, ends with the report, and ends the command', async () => {
    const started = Date.now();
    const { outcome, events, results, cwd } = await run('grace', servers(), [
      [{ type: 'tool_use', id: 'toolu_bg', name: 'Bash', input: { command: 'echo $$ > dev.pid; exec sleep 300', run_in_background: true, description: 'Start the dev server' } }],
      [{ type: 'tool_use', id: 'toolu_report', name: 'StructuredOutput', input: REPORT }],
      [{ type: 'text', text: REPORTED }],
    ], { reportGraceMs: 3_000 });
    // The CLI held the session open for the command; the grace ended it, long before the command would.
    expect(Date.now() - started).toBeLessThan(60_000);
    expect(results.length).toBeGreaterThanOrEqual(1);
    expect(outcome).toMatchObject({ status: 'succeeded', error: null, report: { status: 'done' } });
    expect(outcome.report!.summary).toContain('A background step was still running 3 s after the report and was stopped.');
    expect(events).toContainEqual({ type: 'log', message: 'Stopped the run 3 s after its report: a background step was still running' });
    // The run's end takes the command with it (ORD-62). The sweep that finds a command which left the
    // CLI's process group reads /proc, so this holds on Linux, where the workers run.
    const pid = Number((await readFile(join(cwd, 'dev.pid'), 'utf8')).trim());
    expect(pid).toBeGreaterThan(0);
    if (process.platform === 'linux') {
      await new Promise((r) => setTimeout(r, 500));
      expect(() => process.kill(pid, 0)).toThrow();
    } else {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    }
  }, 90_000);
});
