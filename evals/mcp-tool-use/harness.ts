/**
 * One sample: a model, the real ordi MCP catalog over an in-memory transport,
 * and a fake workspace behind it. The loop hands the model the listed tools,
 * runs each call through the MCP client exactly as a connected client would,
 * and records what was called, what came back and what the workspace saw.
 *
 * Two kinds of model fit: a stepped model (the Messages API, the scripted
 * test model), whose turns this loop drives, and a looping model (the Claude
 * Agent SDK), whose SDK runs the turns itself and calls back into the same
 * tool execution for every call. Either way each call lands in the fake
 * workspace and in the transcript the same way.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { OrdiClient } from '@ordi/mcp/client';
import { buildServer } from '@ordi/mcp/server';
import { mcpCallApproval } from '@ordi/shared';
import { FakeWorkspace, type ApiCall, type WorkspaceState } from './workspace';

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /**
   * The tool's `_meta` as the catalog listed it, when it has one: on an agent
   * run's connection a run core tool carries `anthropic/alwaysLoad` (ORD-65). Only the agent-sdk backend's
   * `--tool-loading=core` serves it; no backend sends it to the model.
   */
  _meta?: Record<string, unknown>;
}

/**
 * What a case does to one tool call, to reproduce a failure that happens
 * between the model and ordi, which the fake workspace cannot: a tool that is
 * not loaded yet, a request that timed out.
 *
 * - `not-run`: the call fails before it reaches ordi, and nothing happens.
 * - `lost-reply`: the call runs (the workspace sees its write) and its answer
 *   is lost: the model is shown only the error.
 */
export interface ToolFault {
  tool: string;
  /** Which call to the tool, counting from 1. Default: the first. */
  call?: number;
  kind: 'not-run' | 'lost-reply';
  /** The error the model is shown. */
  text: string;
}

export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ToolOutcome {
  id: string;
  text: string;
  isError: boolean;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface ModelStep {
  text: string;
  calls: ToolCall[];
  /** end | tool_use | refusal | max_tokens | other */
  stop: string;
  usage: Usage;
}

/** One conversation with a model. `step(null)` starts it; later steps carry the results of the calls it asked for. */
export interface ModelSession {
  step(results: ToolOutcome[] | null): Promise<ModelStep>;
}

interface ModelClock {
  /**
   * The day (YYYY-MM-DD) the model's client tells it it is, when the client
   * has a clock of its own the harness cannot set (Claude Code). A sample then
   * lives on that day: the seed, the system prompt and the checks move to it.
   * Absent: the default day, 2026-11-28.
   */
  today?(): string;
}

/** A model whose turns the harness drives, one step at a time. */
export interface SteppedModel extends ModelClock {
  readonly id: string;
  start(input: { system: string; prompt: string; tools: ToolSpec[]; reportSchema?: Record<string, unknown> }): ModelSession;
}

/**
 * Runs one tool call the way the harness does for a stepped model: through the
 * catalog's MCP client, recorded in the transcript in the order the calls were
 * asked for. Returns what the model is shown (a long result is cut).
 * `refused` records a call the model's client refused itself (it never ran):
 * an error with that text, in its place in the order.
 */
export type ToolExecutor = (call: ToolCall, opts?: { refused?: string }) => Promise<ToolOutcome>;

/** What a looping model reports when its SDK has finished the conversation. */
export interface LoopResult {
  /** The last text the model wrote. */
  answer: string;
  /** The structured final answer, when the sample asked for one (`reportSchema`). */
  report?: unknown;
  /** end | refusal | max_tokens | max_turns | error | other */
  stop: string;
  /** Model responses, as the stepped loop counts its steps. */
  turns: number;
  usage: Usage;
  /**
   * What the backend says the sample cost, in USD. `null` when it bills no
   * per-token cost (a Claude subscription); absent to price the tokens from
   * the table in model.ts, as the stepped models are.
   */
  costUsd?: number | null;
  /** Set when the conversation failed; what it did up to then is kept. */
  error?: string;
}

/** A model whose SDK runs the tool loop itself and calls `execute` for every tool call. */
export interface LoopModel extends ModelClock {
  readonly id: string;
  run(input: { system: string; prompt: string; tools: ToolSpec[]; execute: ToolExecutor; maxTurns: number; reportSchema?: Record<string, unknown> }): Promise<LoopResult>;
}

export type Model = SteppedModel | LoopModel;

export function isLoopModel(model: Model): model is LoopModel {
  return typeof (model as Partial<LoopModel>).run === 'function';
}

export interface RecordedCall extends ToolCall {
  result: string;
  isError: boolean;
  /** Set when a case's fault decided the result (ToolFault): `result` is the fault's error. */
  fault?: ToolFault['kind'];
}

export interface Transcript {
  calls: RecordedCall[];
  api: ApiCall[];
  /** Writes the API accepted, plus writes to unserved routes (marked `unserved`): what the model did to the workspace. */
  writes: ApiCall[];
  /** Reads of routes the fake workspace does not serve, and fixture errors: a fixture gap, not a model mistake. */
  unserved: string[];
  /** Writes to routes the fake workspace does not serve: counted as writes the model attempted. */
  unservedWrites: string[];
  answer: string;
  /**
   * The structured report the sample ended with, for a case that asks for one
   * (`reportSchema`); `answer` is then its summary, which is what a person
   * reads. Absent when the case asks for none, or the model gave none.
   */
  report?: Record<string, unknown>;
  /** end | tool_use | refusal | max_tokens | max_turns | error | other */
  stop: string;
  /** Set when a model step failed (an API error after retries): what the sample did up to then is kept. */
  error?: string;
  turns: number;
  usage: Usage;
  /** Size of the tool list the model was given, in characters of JSON. */
  toolListChars: number;
  /**
   * What the backend said the sample cost: `null` on a Claude subscription,
   * absent when the cost is priced from the tokens (the API backend).
   */
  costUsd?: number | null;
  /**
   * The day the sample lived on, and, when the model's client has a clock of
   * its own, the day it read at the end. A regrade grades on `today`; a sample
   * whose day changed while it ran is invalid. Absent in transcripts written
   * before samples had a day: they lived on 2026-11-28.
   */
  clock?: { today: string; endedOn?: string };
  finalState: WorkspaceState;
}

export const MAX_TURNS = 25;
/** Results longer than this are cut for the model, as a client's context would be; the transcript keeps them whole. */
const MAX_RESULT_CHARS = 30_000;

export function emptyUsage(): Usage {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
}

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
  };
}

/** Builds the MCP server a sample talks to; the real catalog unless a test swaps a tool. */
export type CatalogFactory = (client: OrdiClient) => McpServer;

/**
 * The real catalog as an agent run connects to it (`?preload=run`): the same
 * tools, the run's core tools carrying the `_meta` that loads them up front.
 * Only `--tool-loading=core` serves that `_meta`; no backend sends it to the
 * model.
 */
export const runCatalog: CatalogFactory = (client) => buildServer(client, { preload: 'run' });

/** Who an eval proposal waits on: the person the model works for. */
export const WAITING_ON = 'Olena Hrytsenko';

/**
 * The real catalog as a run whose agent asks before irreversible actions
 * connects to it (confirm policy `irreversible`, plan 2026-11-28-001 R2): a
 * destructive tool call is stored as a proposal waiting on Olena and runs
 * nothing, and the model reads the production proposal result
 * (`proposalResult` in @ordi/mcp). Each catalog numbers its own proposals.
 */
export const confirmingCatalog: CatalogFactory = (client) => {
  let n = 0;
  return buildServer(client, { preload: 'run', confirm: { propose: async () => ({ proposalId: `proposal-${++n}`, waitingOn: WAITING_ON }) } });
};

/**
 * The real catalog as a dry run of an automation connects to it (plan
 * 2026-12-24-003, R24): every tool that is not a read records its call and
 * runs nothing, and the model reads the production answer (`dryRunResult` in
 * @ordi/mcp), a call that a real run would hold waiting on Olena.
 */
export const dryRunCatalog: CatalogFactory = (client) => {
  let n = 0;
  return buildServer(client, {
    preload: 'run',
    dryRun: {
      record: async ({ tool, arguments: args }) => {
        const approval = mcpCallApproval(tool, args);
        return { n: ++n, approval, waitingOn: approval === 'never' ? null : WAITING_ON };
      },
    },
  });
};

/** The catalog a case runs against: a dry run's for one with `dryRun`, a messenger turn's for one with `messenger`, the confirming one for one with `confirm`. */
export function catalogFor(c: { confirm?: 'irreversible'; dryRun?: true; messenger?: { amounts: boolean } }): CatalogFactory | undefined {
  if (c.dryRun) return dryRunCatalog;
  if (c.messenger) {
    const restrict = c.messenger;
    let n = 0;
    // As mcp.routes.ts builds it for a messenger turn's token: restricted, asking first, and answered in the messenger.
    return (client) => buildServer(client, { preload: 'run', restrict, answersInMessenger: true, confirm: { propose: async () => ({ proposalId: `proposal-${++n}`, waitingOn: WAITING_ON }) } });
  }
  return c.confirm === 'irreversible' ? confirmingCatalog : undefined;
}

export async function connectCatalog(workspace: FakeWorkspace, build: CatalogFactory = runCatalog): Promise<{ client: Client; tools: ToolSpec[]; close: () => Promise<void> }> {
  const server = build(workspace.client());
  const client = new Client({ name: 'ordi-evals', version: '0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const listed = await client.listTools();
  const tools = listed.tools.map((t): ToolSpec => ({
    name: t.name,
    description: t.description ?? '',
    inputSchema: t.inputSchema as Record<string, unknown>,
    ...(t._meta ? { _meta: t._meta } : {}),
  }));
  return { client, tools, close: async () => { await client.close(); await server.close(); } };
}

/** Characters of JSON in the tool list as a model is given it: names, descriptions and schemas, without `_meta`. */
export function toolListChars(tools: ToolSpec[]): number {
  return JSON.stringify(tools.map(({ _meta: _, ...t }) => t)).length;
}

/** The object in a final answer written as JSON (a stepped model's structured report); null when it is not one. */
function parsedReport(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function resultText(result: unknown): string {
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return JSON.stringify(result);
  return content.map((b: any) => (b?.type === 'text' ? String(b.text) : `[${b?.type ?? 'unknown'} block]`)).join('\n');
}

export async function runSample(input: {
  model: Model;
  system: string;
  prompt: string;
  state: WorkspaceState;
  /** Narrow or reshape the tool list, e.g. for an on-demand arm. */
  tools?: (all: ToolSpec[]) => ToolSpec[];
  /** The server behind the tools; buildServer unless a test plays an older handler. */
  catalog?: CatalogFactory;
  /** Failures to play on given calls (the case's `faults`). */
  faults?: ToolFault[];
  /** The schema of the structured report the sample ends with (the case's `reportSchema`). */
  reportSchema?: Record<string, unknown>;
}): Promise<Transcript> {
  const workspace = new FakeWorkspace(input.state);
  const catalog = await connectCatalog(workspace, input.catalog);
  const tools = input.tools ? input.tools(catalog.tools) : catalog.tools;
  const calls: RecordedCall[] = [];
  /** Calls per tool that reached the tool list, for the faults. */
  const made = new Map<string, number>();
  const execute: ToolExecutor = async (call, opts) => {
    // Recorded before it runs, so calls a client runs side by side keep the order they were asked in.
    const recorded: RecordedCall = { ...call, result: '', isError: false };
    calls.push(recorded);
    let text: string;
    let isError: boolean;
    if (opts?.refused !== undefined) {
      text = opts.refused;
      isError = true;
    } else if (!tools.some((t) => t.name === call.name)) {
      text = `Unknown tool ${call.name}`;
      isError = true;
    } else {
      const nth = (made.get(call.name) ?? 0) + 1;
      made.set(call.name, nth);
      const fault = input.faults?.find((f) => f.tool === call.name && (f.call ?? 1) === nth);
      if (fault?.kind === 'not-run') {
        text = '';
        isError = true;
      } else {
        try {
          const res = await catalog.client.callTool({ name: call.name, arguments: call.input });
          text = resultText(res);
          isError = res.isError === true;
        } catch (e) {
          // Argument validation and protocol errors arrive as a rejected call.
          text = (e as Error).message;
          isError = true;
        }
      }
      if (fault) {
        text = fault.text;
        isError = true;
        recorded.fault = fault.kind;
      }
    }
    recorded.result = text;
    recorded.isError = isError;
    return { id: call.id, text: text.length > MAX_RESULT_CHARS ? `${text.slice(0, MAX_RESULT_CHARS)}\n[cut]` : text, isError };
  };
  let usage = emptyUsage();
  let answer = '';
  let stop = 'other';
  let turns = 0;
  let error: string | undefined;
  let costUsd: number | null | undefined;
  let report: unknown;
  const reportSchema = input.reportSchema ? { reportSchema: input.reportSchema } : {};
  try {
    if (isLoopModel(input.model)) {
      try {
        const run = await input.model.run({ system: input.system, prompt: input.prompt, tools, execute, maxTurns: MAX_TURNS, ...reportSchema });
        ({ answer, report, stop, turns, usage, costUsd, error } = run);
      } catch (e) {
        // The SDK failed outright: the calls it made so far stay in the transcript.
        error = e instanceof Error ? e.message : String(e);
        stop = 'error';
      }
    } else {
      const session = input.model.start({ system: input.system, prompt: input.prompt, tools, ...reportSchema });
      let results: ToolOutcome[] | null = null;
      while (turns < MAX_TURNS) {
        let step: ModelStep;
        try {
          step = await session.step(results);
        } catch (e) {
          // A failed step ends the sample, but what it did so far (calls,
          // writes, tokens already paid for) stays in the transcript.
          error = e instanceof Error ? e.message : String(e);
          stop = 'error';
          break;
        }
        turns += 1;
        usage = addUsage(usage, step.usage);
        if (step.text) answer = step.text;
        stop = step.stop;
        if (step.stop !== 'tool_use' || step.calls.length === 0) break;
        results = [];
        for (const call of step.calls) results.push(await execute(call));
      }
      if (turns >= MAX_TURNS && stop === 'tool_use') stop = 'max_turns';
      if (input.reportSchema) report = parsedReport(answer);
    }
  } finally {
    await catalog.close();
  }
  const reported = input.reportSchema && report && typeof report === 'object' && !Array.isArray(report) ? report as Record<string, unknown> : undefined;
  if (typeof reported?.summary === 'string') answer = reported.summary;
  return {
    calls,
    api: workspace.calls,
    writes: workspace.writes,
    unserved: workspace.unserved,
    unservedWrites: workspace.unservedWrites,
    answer,
    ...(reported ? { report: reported } : {}),
    stop,
    ...(error === undefined ? {} : { error }),
    turns,
    usage,
    toolListChars: toolListChars(tools),
    ...(costUsd === undefined ? {} : { costUsd }),
    finalState: workspace.state,
  };
}
