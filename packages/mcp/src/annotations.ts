/**
 * Every tool goes out with a title and read/write hints, taken from the one
 * table in @ordi/shared (MCP_TOOLS). Clients show the title to people and use
 * the hints to decide what needs a confirmation; the Claude directory refuses
 * a server whose tools lack them.
 *
 * The hints are attached as each tool registers, the same way buildServer
 * wraps the client: one place, no per-call boilerplate in the catalog.
 *
 * So is the loading hint, on the connections that ask for it. Claude Code
 * (and so every agent run) defers MCP tools behind its own tool search and
 * loads a schema only when the model looks for it. An agent run's connection
 * (`?preload=run`) lists its core tools (mcpRunCoreTools: get_task,
 * comment_on_task, ask_for_input and the other tools almost every run needs)
 * with `_meta["anthropic/alwaysLoad"]: true`, so their schemas are in the
 * prompt from the first turn; the rest stay one search away (ORD-65). Any
 * other connection lists no hint, so a person's Claude Code keeps every ordi
 * tool deferred until it is needed. A client that knows no such key ignores
 * it.
 *
 * A run connection also lists every tool with
 * `_meta["anthropic/maxResultSizeChars"]` (ORD-78). Claude Code saves an MCP
 * result over 50 000 characters to a file and hands the model a 2 KB preview;
 * a conversation's or an automation's run has only MCP tools and cannot open
 * the file, so a long result was lost. With the hint the CLI keeps a result
 * up to RUN_MAX_RESULT_CHARS inline, and the connection cuts a longer one
 * itself, with a note, so none goes to a file.
 */
import type { McpServer, RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { MCP_PRELOAD_RUN, MCP_SELF_PROPOSING_TOOLS, MCP_SOMETIMES_APPROVAL_TOOLS, MCP_TOOLS, mcpCallNeedsApproval, mcpToolNeedsApproval, savesAutomation, type McpToolMeta } from '@ordi/shared';
import { proposingHandler, type ConfirmPolicy } from './proposals';
import { recordingHandler, type DryRunPolicy } from './dry-run';
import { restrictTool, type Restrictions } from './restrictions';

/** The tool `_meta` key Claude Code reads: true keeps the tool out of its tool search, always in the prompt. */
export const ALWAYS_LOAD_META = 'anthropic/alwaysLoad';

/** The tool `_meta` key Claude Code reads for how long a result it keeps inline, in characters (at most 500 000). */
export const MAX_RESULT_SIZE_META = 'anthropic/maxResultSizeChars';

/** How long a result Claude Code keeps inline on a run connection (it takes at most 500 000). */
export const RUN_MAX_RESULT_CHARS = 210_000;

/** Where a run connection cuts a longer result: below RUN_MAX_RESULT_CHARS, with room for the note. */
export const RUN_RESULT_CUT_CHARS = 200_000;

type ToolResult = { content?: Array<{ type: string; text?: string }> } & Record<string, unknown>;

/**
 * A result whose text runs past RUN_RESULT_CUT_CHARS, cut there with a note
 * on how to read the rest; any other result as it is.
 */
export function cutLongResult(result: unknown): unknown {
  const r = result as ToolResult | null;
  if (!r || !Array.isArray(r.content)) return result;
  const total = r.content.reduce((n, b) => n + (b.type === 'text' ? (b.text ?? '').length : 0), 0);
  if (total <= RUN_RESULT_CUT_CHARS) return result;
  let left = RUN_RESULT_CUT_CHARS;
  const content: Array<{ type: string; text?: string }> = [];
  for (const block of r.content) {
    if (block.type !== 'text') { content.push(block); continue; }
    if (left <= 0) break;
    const text = block.text ?? '';
    content.push({ ...block, text: text.slice(0, left) });
    left -= text.length;
  }
  content.push({ type: 'text', text: `[Result cut at ${RUN_RESULT_CUT_CHARS} of ${total} characters. Call the tool again with a filter, a smaller limit or its cursor to read the rest.]` });
  return { ...r, content };
}

/**
 * Which tools a connection lists as always loaded: `none` (the default), or
 * `run`, an agent run's core tools (core and runCore in MCP_TOOLS).
 */
export type Preload = 'none' | 'run';

/** The preload the `preload` query parameter of the hosted URL asks for: only exactly `preload=run`. */
export function preloadOfQuery(value: string | null | undefined): Preload {
  return value === MCP_PRELOAD_RUN ? 'run' : 'none';
}

/**
 * The `_meta` a catalog tool is listed with: on a `run` connection the result
 * size every tool may keep inline, and the loading hint on a run core tool;
 * nothing on any other connection.
 */
export function toolMeta(meta: McpToolMeta, preload: Preload = 'none'): Record<string, unknown> | undefined {
  if (preload !== 'run') return undefined;
  return { [MAX_RESULT_SIZE_META]: RUN_MAX_RESULT_CHARS, ...(meta.core || meta.runCore ? { [ALWAYS_LOAD_META]: true } : {}) };
}

export function toolAnnotations(meta: McpToolMeta): ToolAnnotations {
  const readOnly = meta.kind === 'read';
  return {
    title: meta.title,
    readOnlyHint: readOnly,
    destructiveHint: meta.kind === 'destructive',
    idempotentHint: readOnly || meta.idempotent === true,
    openWorldHint: meta.openWorld === true,
  };
}

/** The catalog's tools as they registered, by name, until removed: what tool_search reads and tool_call runs (on-demand.ts). */
export type ToolRegistry = ReadonlyMap<string, RegisteredTool>;

/**
 * Tools that store their proposal themselves, once they have looked up what
 * the call names (MCP_SELF_PROPOSING_TOOLS): delete_brand proposes by the id
 * of the brand the proposer found (content-brands.ts), not by a name the approver
 * could read as another brand; upsert_task, update_content and
 * upsert_content decide whether the call waits at all only after reading
 * the record it would overwrite.
 */
const PROPOSES_ITSELF = new Set<string>(MCP_SELF_PROPOSING_TOOLS);

/**
 * From here on, every server.tool() registration carries its annotations,
 * and, on a `run` connection, its result size, a run core tool its loading
 * hint, and a handler that cuts a result past RUN_RESULT_CUT_CHARS. A tool
 * missing from MCP_TOOLS is refused at startup rather than served bare.
 *
 * Under a confirm policy (proposals.ts), a destructive tool's handler is
 * swapped here for one that stores the call as a proposal – for a tool that
 * waits only sometimes (update_task), for one that asks mcpCallNeedsApproval
 * per call: the same one place, so a direct call and tool_call both reach
 * the proposal. Under `confirmSaves` alone only saving an automation waits.
 *
 * In a dry run (dry-run.ts) every tool that is not a read is swapped the same
 * way, for one that records the call: it comes before the confirm policy, and
 * a tool that proposes itself is no exception.
 *
 * Under restrictions (a messenger turn, restrictions.ts), a tool that may not
 * be there is taken out as it registers, and the others lose what it may not read.
 *
 * Returns the registry of those tools. It holds the SDK's own registered tool
 * objects, so whatever later wraps a tool – the strict input schema, a handler
 * swapped in with update() – is what a lookup in it finds; the SDK's private
 * table is never read.
 */
export function annotateTools(server: McpServer, preload: Preload = 'none', confirm?: ConfirmPolicy, dryRun?: DryRunPolicy, restrict?: Restrictions, confirmSaves?: ConfirmPolicy): ToolRegistry {
  const registry = new Map<string, RegisteredTool>();
  const register = server.tool.bind(server) as (name: string, ...rest: unknown[]) => RegisteredTool;
  server.tool = ((name: string, ...rest: unknown[]) => {
    const meta = (MCP_TOOLS as Record<string, McpToolMeta>)[name];
    if (!meta) throw new Error(`MCP tool "${name}" has no entry in MCP_TOOLS (packages/shared/src/mcp-tools.ts)`);
    const tool = register(name, ...rest);
    const _meta = toolMeta(meta, preload);
    tool.update({ title: meta.title, annotations: toolAnnotations(meta), ...(_meta ? { _meta } : {}) });
    if (dryRun) {
      if (meta.kind !== 'read') tool.update({ callback: recordingHandler(name, dryRun, !!tool.inputSchema) as never });
    } else if (confirm && mcpToolNeedsApproval(name) && !PROPOSES_ITSELF.has(name)) tool.update({ callback: proposingHandler(name, confirm) as never });
    else if ((confirm ?? confirmSaves) && !PROPOSES_ITSELF.has(name) && (MCP_SOMETIMES_APPROVAL_TOOLS as readonly string[]).includes(name)) {
      // Waits only when this call does (mcpCallNeedsApproval): update_task
      // rewriting a task's text or title is proposed, moving it runs.
      const waits = confirm ? mcpCallNeedsApproval : savesAutomation;
      const runs = tool.handler as (args: unknown, extra: unknown) => unknown;
      const proposes = proposingHandler(name, (confirm ?? confirmSaves)!);
      tool.update({
        callback: ((args: unknown, extra: unknown) => (waits(name, args as Record<string, unknown>) ? proposes(args) : runs(args, extra))) as never,
      });
    }
    // Before the cut below, which would leave JSON nobody can read.
    if (restrict && !restrictTool(name, tool, restrict)) { tool.remove(); return tool; }
    if (preload === 'run') {
      const runs = tool.handler as (...args: unknown[]) => unknown;
      tool.update({ callback: (async (...args: unknown[]) => cutLongResult(await runs(...args))) as never });
    }
    registry.set(name, tool);
    // remove() is update({ name: null }): a tool removed (or renamed away from
    // its catalog name) leaves the registry too, so tool_call cannot reach
    // what the SDK no longer serves.
    const update = tool.update.bind(tool);
    tool.update = (updates) => {
      if ('name' in updates && updates.name !== name && registry.get(name) === tool) registry.delete(name);
      update(updates);
    };
    return tool;
  }) as McpServer['tool'];
  return registry;
}
