/**
 * Tools on demand, for clients that list every tool up front.
 *
 * Claude Code and claude.ai defer tools on their side: they load a schema
 * only when the model looks for it. Codex, Cursor and most others put every
 * schema into the model's context on every turn – about 87 KB (~22K tokens)
 * for ordi's ~95 tools. A connection opened with `?tools=on-demand` lists only
 * the core tools (`core: true` in MCP_TOOLS) plus two more:
 *
 * - tool_search(query) finds tools by what they do and returns their schemas,
 *   within a byte budget;
 * - tool_call(name, arguments) runs one of them.
 *
 * The endpoint is stateless, so this proxy pair is the only form: a server
 * that adds tools to its list mid-session needs a session to remember them.
 *
 * tool_call is not a second implementation of the tools. It looks the tool up
 * in the registry annotateTools captured, validates the arguments with the
 * tool's own (strict) input schema, and calls the tool's registered handler,
 * so access checks, scrubbing and any wrapper on a tool apply exactly as for a
 * direct call, and every failure reads the same. Only the tools this mode
 * hid are reached that way: one disabled or removed anywhere else is refused
 * as a direct call refuses it. Scoring is plain token matching over names,
 * titles and descriptions: no embedding store, and a bounded query.
 */
import type { McpServer, RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import { normalizeObjectSchema, safeParseAsync, getParseErrorMessage } from '@modelcontextprotocol/sdk/server/zod-compat.js';
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import { ErrorCode, McpError, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { MCP_TOOLS, MCP_TOOLS_ON_DEMAND, type McpToolMeta } from '@ordi/shared';
import { ALWAYS_LOAD_META, type ToolRegistry } from './annotations';
import { strictInputSchema } from './arguments';

/** How a connection lists its tools: every tool, or the core set plus tool_search and tool_call. */
export type ToolsMode = 'all' | 'on-demand';

/**
 * The mode ORDI_MCP_TOOLS asks the stdio server for: on-demand, in any case
 * and with spaces around it. Anything else lists every tool.
 */
export function toolsMode(value: string | null | undefined): ToolsMode {
  return value?.trim().toLowerCase() === MCP_TOOLS_ON_DEMAND ? 'on-demand' : 'all';
}

/**
 * The mode the `tools` query parameter of the hosted URL asks for: only
 * exactly `tools=on-demand`. The protected-resource metadata repeats the
 * option back as that exact text, and a client compares the advertised
 * resource with its own URL (RFC 9728), so a looser match – `On-Demand`,
 * ` on-demand` – would turn the mode on under a resource the client's URL
 * does not equal.
 */
export function toolsModeOfQuery(value: string | null | undefined): ToolsMode {
  return value === MCP_TOOLS_ON_DEMAND ? 'on-demand' : 'all';
}

/** At most this many tools per search. */
export const SEARCH_LIMIT = 10;
/** The whole tool_search result stays within this many bytes of JSON (~3K tokens). */
export const SEARCH_BUDGET_BYTES = 12_000;
/** The longest query tool_search takes, in characters. */
export const QUERY_MAX = 500;
/** The longest tool name tool_call takes; no catalog name comes near it. */
export const NAME_MAX = 100;
/** At most this many distinct query words are scored, so the cost of a search has a ceiling whatever it is given. */
export const QUERY_WORDS_MAX = 32;
/** A name longer than this is no misspelling of a catalog name: the edit-distance check is skipped. */
const SPELLING_MAX = 64;

export const SEARCH_NEXT = 'Call tool_call with name and arguments.';
const SCHEMA_LEFT_OUT = 'A tool with schemaOmitted did not fit this answer: call tool_search with its exact name to get its schema.';

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'to', 'of', 'for', 'in', 'on', 'at', 'by', 'and', 'or', 'with', 'from', 'as', 'is', 'it',
  'be', 'this', 'that', 'how', 'do', 'can', 'i', 'me', 'my', 'we', 'our', 'you', 'your', 'tool', 'tools',
]);

/** Lower-case words, with a plural -s / -es / -ies folded onto the singular so "invoices" finds "invoice". */
export function words(text: string): string[] {
  return text.toLowerCase().split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w && !STOP_WORDS.has(w))
    .map((w) => {
      if (w.length > 4 && w.endsWith('ies')) return `${w.slice(0, -3)}y`;
      if (w.length > 4 && /(?:ches|shes|sses|xes)$/.test(w)) return w.slice(0, -2);
      if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1);
      return w;
    });
}

interface Indexed { name: string; meta: McpToolMeta; nameWords: Set<string>; titleWords: Set<string>; descWords: Set<string> }

/** How well one word lands in a set: the word itself, or (for words of 4+ letters) one starting with the other. */
function hit(word: string, set: Set<string>): number {
  if (set.has(word)) return 1;
  if (word.length < 4) return 0;
  for (const w of set) if (w.length >= 4 && (w.startsWith(word) || word.startsWith(w))) return 0.5;
  return 0;
}

/**
 * A word in the name counts 3, in the title 2, in the description 1, scaled
 * by how rare the word is across the catalog – "milestone" says more than
 * "create". The exact tool name ranks first. Ties keep catalog order.
 */
function score(query: string, queryWords: string[], tool: Indexed, rarity: (word: string) => number): number {
  if (query.trim().toLowerCase() === tool.name) return 1000;
  let total = 0;
  for (const w of queryWords) {
    total += rarity(w) * Math.max(3 * hit(w, tool.nameWords), 2 * hit(w, tool.titleWords), hit(w, tool.descWords));
  }
  return total;
}

function index(registry: ToolRegistry): Indexed[] {
  return [...registry].map(([name, tool]) => {
    const meta = (MCP_TOOLS as Record<string, McpToolMeta>)[name]!;
    return {
      name, meta,
      nameWords: new Set(words(name.replace(/_/g, ' '))),
      titleWords: new Set(words(meta.title)),
      descWords: new Set(words(tool.description ?? '')),
    };
  });
}

/** The registered tools that best match the query, best first. */
export function rankTools(registry: ToolRegistry, query: string): string[] {
  const queryWords = [...new Set(words(query.replace(/_/g, ' ')))].slice(0, QUERY_WORDS_MAX);
  const tools = index(registry);
  const rarities = new Map(queryWords.map((w) => {
    const df = tools.filter((t) => hit(w, t.nameWords) || hit(w, t.titleWords) || hit(w, t.descWords)).length;
    return [w, 1 + Math.log(tools.length / (1 + df))];
  }));
  const rarity = (w: string): number => rarities.get(w) ?? 1;
  return tools
    .map((tool, order) => ({ name: tool.name, order, score: score(query, queryWords, tool, rarity) }))
    .filter((t) => t.score > 0)
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .map((t) => t.name);
}

/** The input schema exactly as tools/list advertises it. */
function jsonSchema(tool: RegisteredTool): Record<string, unknown> {
  const object = normalizeObjectSchema(tool.inputSchema);
  return object
    ? toJsonSchemaCompat(object, { strictUnions: true, pipeStrategy: 'input' }) as Record<string, unknown>
    : { type: 'object', properties: {} };
}

const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

export interface SearchResult {
  tools: Array<{ name: string; title: string; kind: McpToolMeta['kind']; description: string; inputSchema?: Record<string, unknown>; schemaOmitted?: true }>;
  next: string;
  /** Every tool name, when nothing matched – so the model is never left with nothing to try. */
  available?: string[];
}

/**
 * Up to SEARCH_LIMIT matching tools with their schemas, best first, within
 * SEARCH_BUDGET_BYTES. A tool whose schema would cross the budget is listed by
 * name and description only; one for which not even that fits is left out.
 */
export function searchTools(registry: ToolRegistry, query: string, budget = SEARCH_BUDGET_BYTES): SearchResult {
  const names = rankTools(registry, query).slice(0, SEARCH_LIMIT);
  if (!names.length) {
    return {
      tools: [],
      next: 'No tool matched. Try other words for what you want to do, or one of the names in available.',
      available: [...registry.keys()],
    };
  }
  const result: SearchResult = { tools: [], next: SEARCH_NEXT };
  for (const name of names) {
    const tool = registry.get(name)!;
    const meta = (MCP_TOOLS as Record<string, McpToolMeta>)[name]!;
    const brief = { name, title: meta.title, kind: meta.kind, description: tool.description ?? '' };
    const full = { ...brief, inputSchema: jsonSchema(tool) };
    if (bytes({ ...result, tools: [...result.tools, full] }) <= budget) {
      result.tools.push(full);
      continue;
    }
    const short = { ...brief, schemaOmitted: true as const };
    const next = { tools: [...result.tools, short], next: `${SEARCH_NEXT} ${SCHEMA_LEFT_OUT}` };
    if (bytes(next) > budget) continue;
    result.tools.push(short);
    result.next = next.next;
  }
  return result;
}

/** Edit distance, for "did you mean". */
function distance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = row;
  }
  return prev[b.length]!;
}

/** Up to five known names close to an unknown one: near-misspellings, or else the names sharing its words. */
export function closeMatches(registry: ToolRegistry, name: string): string[] {
  const wanted = name.trim().toLowerCase();
  const spelled = wanted.length > SPELLING_MAX ? [] : [...registry.keys()]
    .map((known) => ({ known, d: distance(wanted, known) }))
    .filter(({ d }) => d <= Math.max(2, Math.floor(wanted.length / 4)))
    .sort((a, b) => a.d - b.d)
    .map(({ known }) => known);
  return (spelled.length ? spelled : rankTools(registry, wanted)).slice(0, 5);
}

function errorResult(message: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text: message }] };
}

/**
 * Runs a registered tool the way the SDK runs a direct call: the same
 * validation (and failure text) on its input schema, then its handler with
 * the request's own context.
 */
async function runTool(name: string, tool: RegisteredTool, args: unknown, extra: unknown): Promise<CallToolResult> {
  if (!tool.inputSchema) return await (tool.handler as (extra: unknown) => CallToolResult | Promise<CallToolResult>)(extra);
  const schema = normalizeObjectSchema(tool.inputSchema) ?? tool.inputSchema;
  const parsed = await safeParseAsync(schema, args);
  if (!parsed.success) {
    // Thrown, not returned: the SDK turns it into the error result a direct
    // call with the same arguments gets, word for word.
    const message = getParseErrorMessage('error' in parsed ? parsed.error : 'Unknown error');
    throw new McpError(ErrorCode.InvalidParams, `Input validation error: Invalid arguments for tool ${name}: ${message}`);
  }
  return await (tool.handler as (args: unknown, extra: unknown) => CallToolResult | Promise<CallToolResult>)(parsed.data, extra);
}

/**
 * Switches a built server to tools on demand: every tool outside the core
 * set leaves tools/list, and tool_search and tool_call are added. They are
 * registered with registerTool, past the catalog wrappers, because they are
 * not catalog tools – they have no MCP_TOOLS entry, and tool_call's own
 * arguments are the target tool's to check.
 */
export function enableToolsOnDemand(server: McpServer, registry: ToolRegistry): void {
  // The tools hidden here are the ones tool_search and tool_call exist to
  // reach. A tool disabled anywhere else stays out of reach through them too.
  const hidden = new Set<string>();
  for (const [name, tool] of registry) {
    // A listed core tool is always loaded, as the proxies are: a client that
    // defers tools of its own must not put the few listed here behind a
    // second search.
    if ((MCP_TOOLS as Record<string, McpToolMeta>)[name]?.core) {
      if (tool.enabled) tool.update({ _meta: { ...tool._meta, [ALWAYS_LOAD_META]: true } });
      continue;
    }
    if (!tool.enabled) continue;
    tool.disable();
    hidden.add(name);
    // From now on its switch is someone else's: disabled again, it is out of
    // reach like any tool disabled elsewhere; enabled, it is listed again.
    const update = tool.update.bind(tool);
    tool.update = (updates) => {
      if ('enabled' in updates) hidden.delete(name);
      update(updates);
    };
  }
  const reachable = (name: string, tool: RegisteredTool): boolean => tool.enabled || hidden.has(name);
  /** The registry as tool_search and tool_call see it: without the tools disabled elsewhere. */
  const live = (): ToolRegistry => new Map([...registry].filter(([name, tool]) => reachable(name, tool)));

  server.registerTool('tool_search', {
    title: 'Find an ordi tool',
    description: 'This connection lists only the most used ordi tools; tool_search finds the rest – CRM, deals, invoices, milestones, cycles, knowledge base, time, leave and more. Describe what you want to do in a few words (e.g. "create milestone", "overdue invoices", "log time"). Returns up to 10 matching tools, best first, each with its inputSchema and its kind (read, write, or destructive: deletes, overwrites or sends something that cannot be called back). Then run one with tool_call.',
    inputSchema: strictInputSchema(z.object({
      query: z.string().min(1).max(QUERY_MAX).describe('What you want to do, or a tool name'),
    })),
    annotations: { title: 'Find an ordi tool', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    // The way to every hidden tool: a client that defers tools of its own
    // must not put it behind a second search.
    _meta: { [ALWAYS_LOAD_META]: true },
  }, ({ query }) => ({ content: [{ type: 'text', text: JSON.stringify(searchTools(live(), query)) }] }));

  server.registerTool('tool_call', {
    title: 'Run an ordi tool',
    description: 'Run an ordi tool found with tool_search, or any tool listed here: name is the tool\'s name, arguments its arguments as its inputSchema describes. It behaves exactly as calling the tool directly – the same checks, permissions, results and errors. Before a destructive one, confirm with the person as you would for the tool itself.',
    inputSchema: strictInputSchema(z.object({
      name: z.string().max(NAME_MAX).describe('The tool name, e.g. create_milestone'),
      arguments: z.record(z.unknown()).optional().describe('The tool\'s arguments as one object; omit for a tool without arguments'),
    })),
    // It can run any tool, the destructive ones included.
    annotations: { title: 'Run an ordi tool', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    _meta: { [ALWAYS_LOAD_META]: true },
  }, async ({ name, arguments: args }, extra) => {
    const tool = registry.get(name);
    if (!tool) {
      const close = closeMatches(live(), name);
      return errorResult(`Unknown tool "${name}".${close.length ? ` Close matches: ${close.join(', ')}.` : ''} Call tool_search to find a tool by what it does.`);
    }
    // The SDK's own refusal of a disabled tool, word for word.
    if (!reachable(name, tool)) throw new McpError(ErrorCode.InvalidParams, `Tool ${name} disabled`);
    // Arguments left out are no arguments, {}: what "omit for a tool without
    // arguments" promises. A required field still fails with "Required".
    return runTool(name, tool, args ?? {}, extra);
  });
}
