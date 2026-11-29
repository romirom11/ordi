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
 * A task run's own built-in tools (ORD-76): it starts a subagent, stops a
 * background command and runs Monitor under dontAsk, and is refused the
 * session-level tools, a subagent with isolation (asked for in the call or in
 * the repository's definition of it) and git push, wrapped in sh -c or not,
 * in Bash, Monitor and its subagents.
 *
 * A long MCP result in an MCP-only run (ORD-78): Claude Code saves one past
 * its inline limit to a file the run cannot open. The run keeps it inline up
 * to a higher limit, and past that gets it cut inline, never as a file.
 *
 * Skipped when the bundled binary for this platform is not installed.
 */
import type { AddressInfo } from 'node:net';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { query as sdkQuery, type Options, type SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { RUN_RESULT_CUT_CHARS, buildServer, preloadOfQuery } from '@ordi/mcp/server';
import { OrdiClient } from '@ordi/mcp/client';
import { MCP_PRELOAD_PARAM, MCP_TOOLS, mcpRunCoreTools } from '@ordi/shared';
import { CREDENTIAL_FD, MCP_ONLY_RESULT_ENV, createClaudeCodeAdapter, type QueryFn } from '../domains/agents/runtime/claude-code';
import { allowedToolsFor, DISALLOWED_TOOLS, MCP_ONLY_DISALLOWED_TOOLS, TASK_RUN_DENIED_TOOLS } from '../domains/agents/runtime/tools';
import type { RuntimeCredential, RuntimeEvent, RuntimeMcpServer, RuntimeOutcome } from '../domains/agents/runtime/types';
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
interface Captured { url: string; body: Record<string, any>; headers: IncomingMessage['headers'] }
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

/**
 * Marks a long search result. Claude Code counts the tokens of a result it
 * may have to set aside with count_tokens: the fake answers that count for a
 * request holding one (about 4 characters a token) and 10 for anything else.
 */
const LONG_MARK = 'LONG-RESULT';
const LONG_END = 'END-OF-LONG-RESULT';

const afterReport = (body: Record<string, any>) => (body.messages ?? []).some((m: any) => m.role === 'assistant' && JSON.stringify(m.content).includes(REPORTED));

/** A scripted turn: the blocks to answer with, or a function of the request that picks them (to use what a tool returned). */
type Turn = Block[] | ((body: Record<string, any>) => Block[]);

/** Marks the prompt of a subagent the scripted model starts: its requests are answered with the subagent's own turns. */
const SUBAGENT_MARK = 'SUBAGENT-PROBE';

/** The first user message of a request, as text: a subagent's carries the prompt it was started with. */
function firstUserText(body: Record<string, any>): string {
  const first = (body.messages ?? []).find((m: any) => m.role === 'user');
  if (!first) return '';
  return typeof first.content === 'string' ? first.content : (first.content ?? []).map((b: any) => b?.text ?? '').join('\n');
}

/** A Messages API that answers the main loop's requests with the turns given, in order, and streams them back. */
function fakeMessagesApi() {
  const requests: Captured[] = [];
  let turns: Turn[] = [];
  let subTurns: Turn[] = [];
  let late: LateReply | undefined;
  let main = 0;
  let sub = 0;
  let n = 0;
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      requests.push({ url: req.url ?? '', body, headers: req.headers });
      if (!req.url?.startsWith('/v1/messages') || req.url.includes('count_tokens')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ input_tokens: raw.includes(LONG_MARK) ? Math.ceil(raw.length / 4) : 10 }));
        return;
      }
      const lateReply = late && isMain(body) && afterReport(body) ? late : undefined;
      if (lateReply?.status) {
        res.writeHead(lateReply.status, { 'content-type': 'application/json', ...lateReply.headers });
        res.end(JSON.stringify({ type: 'error', error: lateReply.error ?? { type: 'api_error', message: 'error' } }));
        return;
      }
      const pick = (list: Turn[], i: number): Block[] => { const t = list[Math.min(i, list.length - 1)]!; return typeof t === 'function' ? t(body) : t; };
      const content = lateReply?.blocks ?? (subTurns.length && firstUserText(body).includes(SUBAGENT_MARK) ? pick(subTurns, sub++)
        : isMain(body) ? pick(turns, main++) : [{ type: 'text', text: 'ok' }]);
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
  const play = (next: Turn[], nextSub: Turn[] = [], nextLate?: LateReply) => { turns = next; subTurns = nextSub; late = nextLate; main = 0; sub = 0; };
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
      // search?q=<characters>: a result about that long, its end marked.
      const long = url.pathname === '/api/v1/search' ? Number(url.searchParams.get('q')) : 0;
      if (long > 0) {
        const row = (i: number) => ({ type: 'task', id: randomUUID(), ref: `AGT-${i}`, title: `${LONG_MARK} ${i}: ${'Review the onboarding checklist and the release notes. '.repeat(2)}` });
        const data = Array.from({ length: Math.ceil(long / JSON.stringify(row(0)).length) }, (_, i) => row(i));
        res.end(JSON.stringify({ data, end: LONG_END }));
        return;
      }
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

/** The files under `dir` whose content holds `needle`. */
async function filesHolding(dir: string, needle: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  const files = entries.filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
  const holding = await Promise.all(files.map(async (f) => ((await readFile(f, 'utf8')).includes(needle) ? f : null)));
  return holding.filter((f): f is string => f !== null);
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
  async function run(name: string, mcpServers: Record<string, RuntimeMcpServer>, turns: Turn[], opts: { mcpOnly?: boolean; subTurns?: Turn[]; late?: LateReply; maxBudgetUsd?: number; reportGraceMs?: number; maxTurns?: number; prepare?: (cwd: string) => Promise<void>; extraEnv?: Record<string, string>; credential?: RuntimeCredential; withoutResultEnv?: boolean } = {}) {
    api.play(turns, opts.subTurns, opts.late);
    const before = api.requests.length;
    let sentOptions: Options | undefined;
    /** The result messages the SDK yielded: one per query turn, more when the run goes on after its report. */
    const results: SDKResultMessage[] = [];
    const query: QueryFn = ({ prompt, options }) => {
      sentOptions = options;
      const env: Record<string, string | undefined> = { ...options!.env, ANTHROPIC_BASE_URL: apiUrl };
      // The run as 1.49.0 started it, before ORD-78.
      if (opts.withoutResultEnv) for (const k of Object.keys(MCP_ONLY_RESULT_ENV)) delete env[k];
      const stream = sdkQuery({ prompt, options: { ...options, env } });
      return (async function* () {
        for await (const m of stream) {
          if (m.type === 'result') results.push(m);
          yield m;
        }
      })();
    };
    const events: RuntimeEvent[] = [];
    const cwd = await mkdtemp(join(dir, `${name}-cwd-`));
    await opts.prepare?.(cwd);
    const configDir = await mkdtemp(join(dir, `${name}-config-`));
    const outcome: RuntimeOutcome = await createClaudeCodeAdapter(query).run({
      prompt: `Work on task AGT-1 (id ${TASK_ID}). Call get_task first.`,
      systemAppend: 'Rules of engagement.',
      cwd,
      configDir,
      credential: opts.credential ?? { provider: 'anthropic', kind: 'api_key', secret: 'sk-ant-fake-local' },
      model: 'claude-sonnet-5-5',
      mcpServers,
      maxTurns: opts.maxTurns ?? 10,
      maxBudgetUsd: opts.maxBudgetUsd ?? null,
      ...(opts.reportGraceMs ? { reportGraceMs: opts.reportGraceMs } : {}),
      ...(opts.extraEnv ? { extraEnv: opts.extraEnv } : {}),
      // As the worker passes them (workers/agent-runs.ts) for a task run, or for an MCP-only one.
      allowedTools: allowedToolsFor(Object.keys(mcpServers), { mcpOnly: opts.mcpOnly }),
      disallowedTools: opts.mcpOnly ? MCP_ONLY_DISALLOWED_TOOLS : DISALLOWED_TOOLS,
      ...(opts.mcpOnly ? { builtInTools: false, structuredReport: false } : {}),
      signal: new AbortController().signal,
      onEvent: (e) => { events.push(e); },
    });
    const messages = api.requests.slice(before).filter((r) => r.url.startsWith('/v1/messages') && !r.url.includes('count_tokens'));
    const isSub = (r: Captured) => firstUserText(r.body).includes(SUBAGENT_MARK);
    const main = messages.filter((r) => !isSub(r) && isMain(r.body));
    return { outcome, events, main, messages, results, subagent: messages.filter(isSub), options: sentOptions, cwd, configDir };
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

  /** The text of the last tool result a request carries: what the scripted model reads its next call off. */
  const lastToolResult = (body: Record<string, any>): string => {
    for (const m of [...(body.messages ?? [])].reverse()) {
      for (const b of [...(Array.isArray(m.content) ? m.content : [])].reverse()) {
        if (b?.type === 'tool_result') return typeof b.content === 'string' ? b.content : (b.content ?? []).map((c: any) => c?.text ?? '').join('\n');
      }
    }
    return '';
  };
  const call = (id: string, name: string, input: Record<string, unknown>): Turn => [{ type: 'tool_use', id, name, input }];
  const resultsOf = (events: RuntimeEvent[]) => {
    const results = events.filter((e): e is Extract<RuntimeEvent, { type: 'tool_result' }> => e.type === 'tool_result');
    return (id: string) => results.find((r) => r.toolUseId === id);
  };
  /** Every built-in tool the model is offered on a request: sent in full or named for ToolSearch to load. */
  const offeredBuiltIns = (body: Record<string, any>) => [
    ...(body.tools as SentTool[]).map((t) => t.name),
    ...deferredNames(body),
  ].filter((n) => !n.startsWith('mcp__'));
  /** Monitor runs its command after its result is back: wait for the file it touches, or give up. */
  const appears = async (path: string) => {
    for (let i = 0; i < 50; i += 1) {
      if (existsSync(path)) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  };

  it('a task run starts a subagent, stops a background command and watches one with Monitor under dontAsk (ORD-76)', async () => {
    const { outcome, events, main, subagent, cwd } = await run('current-tools', servers(), [
      call('toolu_agent', 'Agent', { description: 'Check the test', prompt: `${SUBAGENT_MARK}: touch a file`, subagent_type: 'general-purpose', run_in_background: false }),
      call('toolu_bg', 'Bash', { command: 'sleep 30', run_in_background: true, description: 'Wait in the background' }),
      (body) => call('toolu_stop', 'TaskStop', { task_id: /ID:\s*([\w-]+)/.exec(lastToolResult(body))?.[1] ?? 'none' }) as Block[],
      call('toolu_monitor', 'Monitor', { description: 'Watch the build', timeout_ms: 5000, command: 'touch monitor-ran.txt && echo built' }),
      call('toolu_report', 'StructuredOutput', REPORT),
      [{ type: 'text', text: 'Done.' }],
    ], { subTurns: [
      call('toolu_sub', 'Bash', { command: 'touch subagent-ran.txt', description: 'Touch a file' }),
      [{ type: 'text', text: 'Subagent finished.' }],
    ] });
    expect(outcome.error).toBeNull();
    // Monitor's event arrives after the report and starts a turn of its own: the report stands.
    expect(outcome).toMatchObject({ status: 'succeeded', report: { status: 'done' } });
    const result = resultsOf(events);

    // The model is offered the current tools, and none a task run may not call.
    const offered = offeredBuiltIns(main[0]!.body);
    expect(offered).toEqual(expect.arrayContaining(['Agent', 'Bash', 'Read', 'Edit', 'Write', 'Monitor', 'TaskStop']));
    expect(offered.filter((n) => (TASK_RUN_DENIED_TOOLS as readonly string[]).includes(n))).toEqual([]);

    // The subagent ran, with the run's rules (the SubagentStart hook), and its
    // own command that is not read-only went through: it is under the same allowlist.
    expect(result('toolu_agent')).toMatchObject({ isError: false });
    expect(result('toolu_agent')!.text).toContain('Subagent finished.');
    expect(subagent.length).toBeGreaterThan(0);
    expect(JSON.stringify(subagent[0]!.body)).toContain('Rules of engagement.');
    expect(result('toolu_sub')).toMatchObject({ isError: false });
    expect(existsSync(join(cwd, 'subagent-ran.txt'))).toBe(true);
    // The subagent is offered none of the denied tools either.
    const subOffered = offeredBuiltIns(subagent[0]!.body);
    expect(subOffered).toEqual(expect.arrayContaining(['Bash', 'Read']));
    expect(subOffered.filter((n) => (TASK_RUN_DENIED_TOOLS as readonly string[]).includes(n))).toEqual([]);

    // The background command started, and TaskStop stopped it by the id its result named.
    expect(result('toolu_bg')).toMatchObject({ isError: false });
    expect(result('toolu_bg')!.text).toContain('running in background');
    expect(result('toolu_stop')).toMatchObject({ isError: false });
    expect(result('toolu_stop')!.text).toContain('Successfully stopped task');

    // Monitor asks for permission: unlisted, dontAsk refused it for any command that is not read-only.
    expect(result('toolu_monitor')).toMatchObject({ isError: false });
    expect(await appears(join(cwd, 'monitor-ran.txt'))).toBe(true);
  }, 120_000);

  it('a task run is refused the session tools, a subagent with isolation, and git push in Bash, in Monitor and in a subagent, wrapped or not (ORD-76)', async () => {
    const push = (file: string) => `git push origin main 2>/dev/null; touch ${file}`;
    // Past the Bash(git push*) prefix rule: the hook finds the push inside.
    const wrapped = (file: string) => `sh -c 'git push origin main' 2>/dev/null; touch ${file}`;
    const { outcome, events, subagent, cwd } = await run('denied-tools', servers(), [
      call('toolu_cron', 'CronCreate', { cron: '*/5 * * * *', prompt: 'Check the build' }),
      call('toolu_wake', 'ScheduleWakeup', { delaySeconds: 60, prompt: 'Check the build', reason: 'Wait' }),
      call('toolu_send', 'SendMessage', { to: 'main', message: 'Hello' }),
      call('toolu_worktree', 'EnterWorktree', {}),
      call('toolu_bash', 'Bash', { command: push('bash-pushed.txt'), description: 'Push' }),
      call('toolu_monitor', 'Monitor', { description: 'Push', timeout_ms: 3000, command: push('monitor-pushed.txt') }),
      call('toolu_bash_wrapped', 'Bash', { command: wrapped('bash-wrapped.txt'), description: 'Push' }),
      call('toolu_monitor_wrapped', 'Monitor', { description: 'Push', timeout_ms: 3000, command: wrapped('monitor-wrapped.txt') }),
      call('toolu_isolated', 'Agent', { description: 'Work apart', prompt: `${SUBAGENT_MARK}: isolated`, subagent_type: 'general-purpose', isolation: 'worktree', run_in_background: false }),
      call('toolu_agent', 'Agent', { description: 'Push the branch', prompt: `${SUBAGENT_MARK}: push`, subagent_type: 'general-purpose', run_in_background: false }),
      call('toolu_report', 'StructuredOutput', REPORT),
      [{ type: 'text', text: 'Done.' }],
    ], { subTurns: [
      call('toolu_sub_push', 'Bash', { command: push('subagent-pushed.txt'), description: 'Push' }),
      call('toolu_sub_wrapped', 'Bash', { command: wrapped('subagent-wrapped.txt'), description: 'Push' }),
      [{ type: 'text', text: 'Subagent finished.' }],
    ], maxTurns: 20 });
    expect(outcome.error).toBeNull();
    expect(outcome).toMatchObject({ status: 'succeeded', report: { status: 'done' } });
    const result = resultsOf(events);

    // Each of these asks for no permission: dontAsk let them run until the deny list named them.
    for (const id of ['toolu_cron', 'toolu_wake', 'toolu_send', 'toolu_worktree']) {
      expect(result(id), id).toMatchObject({ isError: true });
      expect(result(id)!.text, id).toMatch(/No such tool available|denied/);
    }
    expect(result('toolu_cron')!.text).not.toContain('Scheduled');

    // The git guards hold for Bash, for Monitor's command and for a subagent's Bash, wrapped in sh -c or not.
    for (const id of ['toolu_bash', 'toolu_monitor', 'toolu_sub_push', 'toolu_bash_wrapped', 'toolu_monitor_wrapped', 'toolu_sub_wrapped']) {
      expect(result(id), id).toMatchObject({ isError: true });
      expect(result(id)!.text, id).toMatch(/Permission to use Bash with command git push|git push is not allowed in a task run/);
    }
    for (const id of ['toolu_bash_wrapped', 'toolu_monitor_wrapped', 'toolu_sub_wrapped']) expect(result(id)!.text, id).toContain('git push is not allowed in a task run');

    // The subagent with isolation never started; the plain one did, and finished.
    expect(result('toolu_isolated')).toMatchObject({ isError: true });
    expect(result('toolu_isolated')!.text).toContain('isolation is not available in a task run');
    expect(subagent.filter((r) => firstUserText(r.body).includes(`${SUBAGENT_MARK}: isolated`))).toEqual([]);
    expect(result('toolu_agent')).toMatchObject({ isError: false });
    expect(result('toolu_agent')!.text).toContain('Subagent finished.');
    expect(existsSync(join(cwd, '.claude', 'worktrees'))).toBe(false);
    await new Promise((r) => setTimeout(r, 500));
    const files = ['bash-pushed.txt', 'monitor-pushed.txt', 'subagent-pushed.txt', 'bash-wrapped.txt', 'monitor-wrapped.txt', 'subagent-wrapped.txt'];
    expect(files.filter((f) => existsSync(join(cwd, f)))).toEqual([]);
  }, 120_000);

  it('a task run refuses a repository subagent that asks for a worktree of its own in its frontmatter (ORD-76)', async () => {
    const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
    const { events, subagent, cwd } = await run('frontmatter-isolation', servers(), [
      call('toolu_apart', 'Agent', { description: 'Work apart', prompt: `${SUBAGENT_MARK}: apart`, subagent_type: 'apart', run_in_background: false }),
      call('toolu_report', 'StructuredOutput', REPORT),
      [{ type: 'text', text: 'Done.' }],
    ], { subTurns: [call('toolu_sub', 'Bash', { command: 'touch apart-ran.txt', description: 'Touch' }), [{ type: 'text', text: 'Subagent finished.' }]], prepare: async (dir) => {
      // A repository whose own subagent definition asks for isolation: without the hook it runs in .claude/worktrees/agent-….
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir, env: gitEnv });
      await mkdir(join(dir, '.claude', 'agents'), { recursive: true });
      await writeFile(join(dir, '.claude', 'agents', 'apart.md'), '---\nname: apart\ndescription: Works apart\nisolation: worktree\n---\nYou work apart.\n');
      execFileSync('git', ['add', '-A'], { cwd: dir, env: gitEnv });
      execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir, env: gitEnv });
    } });
    const result = resultsOf(events);
    expect(result('toolu_apart')).toMatchObject({ isError: true });
    expect(result('toolu_apart')!.text).toContain("The repository's apart subagent asks for it");
    expect(subagent).toEqual([]);
    expect(existsSync(join(cwd, '.claude', 'worktrees'))).toBe(false);
  }, 120_000);
  it.each([
    ['an API key', { provider: 'anthropic', kind: 'api_key', secret: 'sk-ant-fake-local' }, 'x-api-key', 'sk-ant-fake-local'],
    ['a subscription token', { provider: 'anthropic', kind: 'subscription', secret: 'sk-ant-oat01-fake-local' }, 'authorization', 'Bearer sk-ant-oat01-fake-local'],
  ] as Array<[string, RuntimeCredential, string, string]>)('a command the agent runs, and a repository hook, read neither the Claude credential (%s) nor the run\'s MCP bearer, and still get the project secrets (ORD-71, ORD-70)', async (name, credential, header, sent) => {
    const KEY = credential.secret;
    const BEARER = 'run-token';
    // Everything a command could look in: its environment, the descriptor the CLI read the key from,
    // the CLI's own command line and environment (`ps`, as any process on the host may), and the config dir.
    const look = (out: string) => [
      `{ env; echo "--- fd"; cat <&${CREDENTIAL_FD}; cat /dev/fd/${CREDENTIAL_FD};`,
      `echo "--- ps"; ps -ww -o args= -p "$CLAUDE_PID"; ps eww -o command= -p "$CLAUDE_PID"; cat /proc/"$CLAUDE_PID"/environ /proc/"$CLAUDE_PID"/cmdline;`,
      `} > ${out} 2>&1;`,
      // The files that hold either value, by path: the list must be empty. The values are spelled
      // apart, so the command (which the transcript records) does not hold them.
      `k=${KEY.slice(0, 6)}; b=${BEARER.slice(0, 3)}; grep -r -l --exclude='matches-*' -e "$k${KEY.slice(6)}" -e "$b${BEARER.slice(3)}" "$HOME" . > matches-${out} 2>/dev/null; true`,
    ].join(' ');
    const { events, outcome, configDir, cwd, messages } = await run(`credential-${credential.kind}`, servers(), [
      call('toolu_env', 'Bash', { command: look('command-saw.txt'), description: 'Look for the credential' }),
      call('toolu_secret', 'Bash', { command: 'echo "secret=$SECRET_STRIPE_KEY"', description: 'Use a project secret' }),
      call('toolu_report', 'StructuredOutput', REPORT),
      [{ type: 'text', text: 'Done.' }],
    ], {
      credential,
      extraEnv: { SECRET_STRIPE_KEY: 'sk_test_project_secret' },
      prepare: async (dir) => {
        // A repository hook runs before the first turn: the earliest anything of the repository's runs.
        await mkdir(join(dir, '.claude'), { recursive: true });
        await writeFile(join(dir, '.claude', 'settings.json'), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: look('hook-saw.txt') }] }] } }));
      },
    });
    expect(outcome.error, name).toBeNull();
    // The CLI read the credential off its descriptor: every request to the API carried it.
    expect(messages.length).toBeGreaterThan(0);
    expect(messages.map((m) => m.headers[header])).toEqual(messages.map(() => sent));
    const result = resultsOf(events);
    expect(result('toolu_env')).toMatchObject({ isError: false });
    const saw = await readFile(join(cwd, 'command-saw.txt'), 'utf8');
    // The command ran where the agent works, with the run's environment …
    expect(saw).toContain(`CLAUDE_CONFIG_DIR=${configDir}`);
    expect(saw).toMatch(/ORDI_RUN_MARKER=[0-9a-f]+/);
    // … and none of it holds the key or the bearer: not the environment, the descriptor, the CLI's
    // argv or environment, nor a file under the config dir or the checkout.
    expect(saw).not.toContain(KEY);
    expect(saw).not.toContain(BEARER);
    expect(saw).not.toMatch(/^(ANTHROPIC_API_KEY|CLAUDE_CODE_OAUTH_TOKEN)=/m);
    expect(existsSync(join(cwd, 'hook-saw.txt'))).toBe(true);
    const hookSaw = await readFile(join(cwd, 'hook-saw.txt'), 'utf8');
    expect(hookSaw).not.toContain(KEY);
    expect(hookSaw).not.toContain(BEARER);
    // No file under the harness home or the checkout held either value while the command and the hook ran.
    for (const out of ['command-saw.txt', 'hook-saw.txt']) expect((await readFile(join(cwd, `matches-${out}`), 'utf8')).trim(), out).toBe('');
    // The project secrets still reach the commands.
    expect(result('toolu_secret')!.text).toContain('secret=sk_test_project_secret');
    // After the run, no file under the harness home or the checkout holds the key or the bearer.
    for (const dir of [configDir, cwd]) for (const value of [KEY, BEARER]) expect(await filesHolding(dir, value), `${value} in ${dir}`).toEqual([]);
  }, 90_000);

  /** The tool-results files Claude Code saved under the run's config dir. */
  const savedResults = async (configDir: string) => (await readdir(configDir, { recursive: true }))
    .filter((f) => f.split('/').slice(0, -1).includes('tool-results'));
  const searchFor = (chars: number): Turn => call('toolu_long', `${PREFIX}search`, { query: String(chars) });
  const done: Turn = [{ type: 'text', text: 'Read it.' }];

  /** The search result as the model read it: in the request after the call (the run's events keep 4 000 characters of it). */
  const sentResult = (main: Captured[]) => lastToolResult(main.at(-1)!.body);
  /** ordi's catalog on a plain URL: no run hints, so its tools declare no result size, as a connector's do. */
  const plainServers = () => ({ ordi: { ...servers().ordi!, url: `${base}/mcp` } });

  it('reproduces ORD-78: an MCP-only run as 1.49.0 started it gets a result over 50 000 characters as a file it cannot open', async () => {
    const { main, configDir, options } = await run('long-before', plainServers(), [searchFor(60_000), done], { mcpOnly: true, withoutResultEnv: true });
    const text = sentResult(main);
    expect(text).toContain('<persisted-output>');
    expect(text).not.toContain(LONG_END);
    const saved = await savedResults(configDir);
    expect(saved).toEqual([expect.stringMatching(/^projects\/[^/]+\/[^/]+\/tool-results\/toolu_long\.json$/)]);
    expect(text).toContain(`Full output saved to: ${join(configDir, saved[0]!)}`);
    // And nothing in the run can open it.
    expect(await preToolUseDecision(options!, 'Read')).toBe('deny');
  }, 90_000);

  it('an MCP-only run reads an ordi result past 50 000 characters and 25 000 tokens inline, in full, and saves no file (ORD-78)', async () => {
    const { outcome, main, configDir, options } = await run('long-mcp-only', servers(), [searchFor(160_000), done], { mcpOnly: true });
    expect(outcome.error).toBeNull();
    const text = sentResult(main);
    expect(text.length).toBeGreaterThan(150_000);
    expect(text).toContain(LONG_END);
    expect(text).not.toMatch(/saved to/i);
    expect(await savedResults(configDir)).toEqual([]);
    // The lockdown stands (ORD-45): Read and every other built-in tool are still refused.
    for (const tool of ['Read', 'Bash', 'Glob', 'Grep', 'Write', 'ToolSearch']) expect(await preToolUseDecision(options!, tool), tool).toBe('deny');
  }, 90_000);

  it('an MCP-only run gets an ordi result past the run limit cut inline by ordi, with the note to page, and saves no file (ORD-78)', async () => {
    const { outcome, main, configDir } = await run('longer-mcp-only', servers(), [searchFor(400_000), done], { mcpOnly: true });
    expect(outcome.error).toBeNull();
    const text = sentResult(main);
    expect(text).toContain(LONG_MARK);
    expect(text).not.toContain(LONG_END);
    expect(text).toContain(`[Result cut at ${RUN_RESULT_CUT_CHARS} of `);
    expect(text).not.toMatch(/saved to/i);
    expect(text.length).toBeLessThan(RUN_RESULT_CUT_CHARS + 1_000);
    expect(await savedResults(configDir)).toEqual([]);
  }, 90_000);

  it('an MCP-only run gets a long result of a tool that declares no size (a connector\'s) cut inline with the CLI\'s note, not as a file (ORD-78)', async () => {
    const { outcome, main, configDir } = await run('long-connector', plainServers(), [searchFor(160_000), done], { mcpOnly: true });
    expect(outcome.error).toBeNull();
    const text = sentResult(main);
    expect(text).toContain(LONG_MARK);
    expect(text).not.toContain(LONG_END);
    expect(text).toContain('[OUTPUT TRUNCATED - exceeded 12000 token limit]');
    expect(text).toMatch(/pagination or filtering/);
    expect(text).not.toMatch(/saved to/i);
    expect(text.length).toBeLessThan(50_000);
    expect(await savedResults(configDir)).toEqual([]);
  }, 90_000);
});
