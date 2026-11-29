/**
 * The agent-sdk backend against the real Claude Code the SDK bundles, talking
 * to a fake Messages API on 127.0.0.1 (a free port in 55400-55499) with a
 * dummy key and a throwaway config dir: what the CLI really sends, with no
 * network and no model. Skipped when the bundled binary for this platform is
 * not installed.
 */
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agentSdkJudge, agentSdkModel, JSON_ONLY, kyivToday } from './agent-sdk';
import { mcpRunCoreTools } from '@ordi/shared';
import { CASES, systemPrompt } from './cases';
import { connectCatalog } from './harness';
import { runCases } from './run';
import { addDays, FakeWorkspace, fid, seedWorkspace } from './workspace';

function cliInstalled(): boolean {
  try {
    const sdk = createRequire(import.meta.url).resolve('@anthropic-ai/claude-agent-sdk');
    createRequire(sdk).resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/package.json`);
    return true;
  } catch {
    return false;
  }
}

interface Captured { url: string; body: Record<string, any> }

/** A Messages API that answers the main loop with a script and anything else with the judge's JSON. */
function fakeMessagesApi(firstTurns: Array<Array<Record<string, unknown>>>) {
  const requests: Captured[] = [];
  let mainTurns = firstTurns;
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
      const isMain = (body.tools ?? []).some((t: { name: string }) => t.name.startsWith('mcp__ordi__'));
      const content = isMain ? mainTurns[Math.min(main++, mainTurns.length - 1)]! : [{ type: 'text', text: '{"verdict":"pass","reason":"It greets Marko."}' }];
      // A block may name the stop reason of its response, e.g. max_tokens.
      const stop = (content.find((b) => b.stop)?.stop as string | undefined) ?? (content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn');
      n += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      send('message_start', { type: 'message_start', message: { id: `msg_${n}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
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
  /** Answers the next main-loop requests with these turns. */
  const play = (turns: Array<Array<Record<string, unknown>>>) => { mainTurns = turns; main = 0; };
  return { server, requests, play };
}

/** Listens on the first free port of 55400-55499. */
async function listen(server: Server): Promise<number> {
  for (let port = 55400; port < 55500; port++) {
    const ok = await new Promise<boolean>((resolve) => {
      server.once('error', () => resolve(false));
      server.listen(port, '127.0.0.1', () => resolve(true));
    });
    if (ok) return port;
  }
  throw new Error('no free port in 55400-55499');
}

/** The variables that could point Claude Code at a real account, cleared for the test and put back after. */
const AUTH_ENV = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS', 'CLAUDE_CONFIG_DIR', 'HOME',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy',
];

const today = kyivToday();
const logTime = CASES.find((c) => c.id === 'log-time-yesterday')!;
const LOG_TIME = { taskId: fid(500), durationSeconds: 5400, startedAt: `${addDays(today, -1)}T09:00:00Z`, note: 'Drafted the intro' };

describe.skipIf(!cliInstalled())('the agent-sdk backend against the bundled Claude Code and a local fake Messages API', () => {
  const api = fakeMessagesApi([
    [
      { type: 'tool_use', id: 'toolu_1', name: 'mcp__ordi__log_time', input: LOG_TIME },
      // A bare name: Claude Code refuses it, and the transcript records it after the call before it.
      { type: 'tool_use', id: 'toolu_2', name: 'list_projects', input: {} },
    ],
    [{ type: 'text', text: 'Logged 1.5 h on CONTENT-1 for yesterday.' }],
  ]);
  const saved = new Map<string, string | undefined>();
  let dir = '';

  beforeAll(async () => {
    const port = await listen(api.server);
    dir = await mkdtemp(join(tmpdir(), 'ordi-evals-cli-'));
    for (const k of AUTH_ENV) { saved.set(k, process.env[k]); delete process.env[k]; }
    Object.assign(process.env, {
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
      ANTHROPIC_API_KEY: 'sk-ant-fake-local',
      CLAUDE_CONFIG_DIR: join(dir, 'config'),
      HOME: dir,
    });
  });

  afterAll(async () => {
    for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await new Promise((resolve) => api.server.close(resolve));
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('sends the catalog as the only tools, the case\'s prompt on the real day, and records every call in the fake workspace', async () => {
    const { results, records } = await runCases({ model: agentSdkModel({ model: 'claude-sonnet-5-5', effort: 'high' }), effort: 'high', cases: [logTime], samples: 1, concurrency: 1 });
    const t = records[0]!.transcript!;
    expect(t.error).toBeUndefined();
    expect(t.clock).toEqual({ today, endedOn: today });
    expect(t.calls.map((c) => [c.name, c.isError])).toEqual([['log_time', false], ['list_projects', true]]);
    expect(t.calls[1]!.result).toMatch(/refused the bare name/);
    expect(t.writes.map((w) => `${w.method} ${w.path}`)).toEqual(['POST /time/entries']);
    expect(t).toMatchObject({ stop: 'end', answer: 'Logged 1.5 h on CONTENT-1 for yesterday.', turns: 2 });
    expect(results.cases[0]).toMatchObject({ pass: true, passed: 1 });
    // Priced from the table: the CLI's own figure is a guess for a model it has no price for.
    expect(results.cases[0]!.samples[0]!.costUsd).toBeGreaterThan(0);

    const main = api.requests.filter((r) => r.url.startsWith('/v1/messages') && (r.body.tools ?? []).some((x: { name: string }) => x.name.startsWith('mcp__ordi__')));
    expect(main.length).toBe(2);
    const first = main[0]!.body;
    const catalog = await connectCatalog(new FakeWorkspace(seedWorkspace(today)));
    await catalog.close();
    expect(first.tools.map((x: { name: string }) => x.name).sort()).toEqual(catalog.tools.map((x) => `mcp__ordi__${x.name}`).sort());
    expect(first.tools.some((x: Record<string, unknown>) => 'defer_loading' in x)).toBe(false);
    // Descriptions and schemas as listed, but for one rewrite of Claude Code's own: "…" goes out as "...".
    const sent = new Map(first.tools.map((x: { name: string; description: string; input_schema: unknown }) => [x.name.slice('mcp__ordi__'.length), x]));
    const dots = (v: unknown) => JSON.stringify(v).replace(/…/g, '...');
    for (const tool of catalog.tools) {
      const s = sent.get(tool.name) as { description: string; input_schema: unknown };
      expect(dots(s.description), tool.name).toBe(dots(tool.description));
      expect(dots(s.input_schema), tool.name).toBe(dots(tool.inputSchema));
    }
    expect(first).toMatchObject({ model: 'claude-sonnet-5-5', max_tokens: 16000, thinking: { type: 'adaptive' }, output_config: { effort: 'high' } });
    const system = (first.system as Array<{ text: string }>).map((b) => b.text);
    expect(system).toContain(systemPrompt(today));
    // Claude Code's date (2.1.332: in a "# Environment" system message after the request) says the day the case says.
    const dated = first.messages.filter((m: { content: unknown }) => JSON.stringify(m.content).includes("Today's date is "));
    expect(dated.map((m: { role: string }) => m.role)).toEqual(['system']);
    expect(JSON.stringify(dated[0].content)).toContain(`Today's date is ${today}.`);
    expect(JSON.stringify(dated[0].content)).toContain('# Environment');
    expect(systemPrompt(today)).toContain(`, ${today};`);
  }, 60_000);

  it('with --tool-loading=core, sends the core tools in full and the rest only by name, and a tool found with ToolSearch runs (ORD-65)', async () => {
    api.play([
      [{ type: 'tool_use', id: 'toolu_s', name: 'ToolSearch', input: { query: 'select:mcp__ordi__log_time', max_results: 5 } }],
      [{ type: 'tool_use', id: 'toolu_l', name: 'mcp__ordi__log_time', input: LOG_TIME }],
      [{ type: 'text', text: 'Logged 1.5 h on CONTENT-1 for yesterday.' }],
    ]);
    const before = api.requests.length;
    const { results, records } = await runCases({ model: agentSdkModel({ model: 'claude-sonnet-5-5', effort: 'high', toolLoading: 'core' }), effort: 'high', cases: [logTime], samples: 1, concurrency: 1 });
    const t = records[0]!.transcript!;
    expect(t.error).toBeUndefined();
    // The search is Claude Code's own: only the ordi call is in the transcript.
    expect(t.calls.map((c) => [c.name, c.isError])).toEqual([['log_time', false]]);
    expect(t.writes.map((w) => `${w.method} ${w.path}`)).toEqual(['POST /time/entries']);
    expect(results.cases[0]).toMatchObject({ pass: true, passed: 1 });

    const main = api.requests.slice(before).filter((r) => r.url.startsWith('/v1/messages') && (r.body.tools ?? []).some((x: { name: string }) => x.name.startsWith('mcp__ordi__')));
    const first = main[0]!.body;
    const names = (first.tools as Array<{ name: string; defer_loading?: boolean }>).filter((x) => !x.defer_loading).map((x) => x.name);
    // The run's core tools and ToolSearch, nothing else of Claude Code's.
    expect(names.sort()).toEqual([...mcpRunCoreTools().map((n) => `mcp__ordi__${n}`), 'ToolSearch'].sort());
    const listed = JSON.stringify(first.messages);
    expect(listed).toContain('The following deferred tools are now available via ToolSearch');
    expect(listed).toContain('mcp__ordi__log_time');
    // log_time went out by reference after the search, with defer_loading.
    expect(JSON.stringify(main[1]!.body.messages)).toContain('{"type":"tool_reference","tool_name":"mcp__ordi__log_time"}');
    expect((main[1]!.body.tools as Array<{ name: string; defer_loading?: boolean }>).find((x) => x.name === 'mcp__ordi__log_time')).toMatchObject({ defer_loading: true });
  }, 60_000);

  it('with --tool-loading=core, a deferred tool called before ToolSearch loaded it still reaches ordi, and is recorded as any call', async () => {
    api.play([
      [{ type: 'tool_use', id: 'toolu_d', name: 'mcp__ordi__log_time', input: LOG_TIME }],
      [{ type: 'text', text: 'Logged 1.5 h on CONTENT-1 for yesterday.' }],
    ]);
    const before = api.requests.length;
    const { records } = await runCases({ model: agentSdkModel({ model: 'claude-sonnet-5-5', effort: 'high', toolLoading: 'core' }), effort: 'high', cases: [logTime], samples: 1, concurrency: 1 });
    const t = records[0]!.transcript!;
    expect(t.error).toBeUndefined();
    expect(t.calls.map((c) => [c.name, c.isError])).toEqual([['log_time', false]]);
    expect(t.writes.map((w) => `${w.method} ${w.path}`)).toEqual(['POST /time/entries']);
    // log_time was not among the tools sent in full when the model called it.
    const first = api.requests.slice(before).find((r) => r.url.startsWith('/v1/messages') && (r.body.tools ?? []).some((x: { name: string }) => x.name.startsWith('mcp__ordi__')))!;
    expect((first.body.tools as Array<{ name: string }>).map((x) => x.name)).not.toContain('mcp__ordi__log_time');
  }, 60_000);

  it('reports max_tokens for a response cut at the token cap, though Claude Code asks the model to resume', async () => {
    api.play([[{ type: 'text', text: 'Let me think about thi', stop: 'max_tokens' }], [{ type: 'text', text: 'Done.' }]]);
    const before = api.requests.length;
    const { records } = await runCases({ model: agentSdkModel({ model: 'claude-sonnet-5-5', effort: 'high' }), effort: 'high', cases: [logTime], samples: 1, concurrency: 1 });
    expect(records[0]!.transcript).toMatchObject({ stop: 'max_tokens', answer: 'Done.', turns: 2 });
    // The resume request Claude Code sent after the cut.
    const resumed = api.requests.slice(before).filter((r) => r.url.startsWith('/v1/messages') && (r.body.tools ?? []).length > 0).at(-1)!;
    expect(JSON.stringify(resumed.body.messages.at(-1).content)).toContain('Output token limit hit');
  }, 60_000);

  it('asks the judge in one turn, with no tools and no thinking, and learns the auth bills per token', async () => {
    const judge = agentSdkJudge({ marker: () => 'TEXT-cli' });
    const before = api.requests.length;
    const v = await judge.judge({ rubric: 'Pass only if the text greets its reader.', text: 'Hello, Marko!' });
    expect(v).toMatchObject({ verdict: 'pass', reason: 'It greets Marko.' });
    const sent = api.requests.slice(before).filter((r) => r.url.startsWith('/v1/messages') && !r.url.includes('count_tokens'));
    expect(sent).toHaveLength(1);
    const body = sent[0]!.body;
    expect(body.tools ?? []).toEqual([]);
    // No thinking parameter, as the api judge sends.
    expect(body.thinking).toBeUndefined();
    expect(body).toMatchObject({ model: 'claude-haiku-5-5', max_tokens: 4000, output_config: { effort: 'low' } });
    expect((body.system as Array<{ text: string }>).some((b) => b.text.endsWith(JSON_ONLY))).toBe(true);
    expect(JSON.stringify(body.messages[0].content)).toContain('<TEXT-cli>\\nHello, Marko!\\n</TEXT-cli>');
    expect(judge.billing()).toBe('api-key');
    expect(judge.authSource()).toBe('an API key (ANTHROPIC_API_KEY)');
  }, 60_000);
});
