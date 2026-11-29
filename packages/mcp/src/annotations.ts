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
 */
import type { McpServer, RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { MCP_PRELOAD_RUN, MCP_SOMETIMES_APPROVAL_TOOLS, MCP_TOOLS, mcpCallNeedsApproval, mcpToolNeedsApproval, type McpToolMeta } from '@ordi/shared';
import { proposingHandler, type ConfirmPolicy } from './proposals';

/** The tool `_meta` key Claude Code reads: true keeps the tool out of its tool search, always in the prompt. */
export const ALWAYS_LOAD_META = 'anthropic/alwaysLoad';

/**
 * Which tools a connection lists as always loaded: `none` (the default), or
 * `run`, an agent run's core tools (core and runCore in MCP_TOOLS).
 */
export type Preload = 'none' | 'run';

/** The preload the `preload` query parameter of the hosted URL asks for: only exactly `preload=run`. */
export function preloadOfQuery(value: string | null | undefined): Preload {
  return value === MCP_PRELOAD_RUN ? 'run' : 'none';
}

/** The `_meta` a catalog tool is listed with: the loading hint on a run core tool of a `run` connection, nothing otherwise. */
export function toolMeta(meta: McpToolMeta, preload: Preload = 'none'): Record<string, unknown> | undefined {
  return preload === 'run' && (meta.core || meta.runCore) ? { [ALWAYS_LOAD_META]: true } : undefined;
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
 * From here on, every server.tool() registration carries its annotations,
 * and, on a `run` connection, a run core tool its loading hint. A tool missing from MCP_TOOLS is refused
 * at startup rather than served bare.
 *
 * Under a confirm policy (proposals.ts), a destructive tool's handler is
 * swapped here for one that stores the call as a proposal – for a tool that
 * waits only sometimes (update_task), for one that asks mcpCallNeedsApproval
 * per call: the same one place, so a direct call and tool_call both reach
 * the proposal.
 *
 * Returns the registry of those tools. It holds the SDK's own registered tool
 * objects, so whatever later wraps a tool – the strict input schema, a handler
 * swapped in with update() – is what a lookup in it finds; the SDK's private
 * table is never read.
 */
export function annotateTools(server: McpServer, preload: Preload = 'none', confirm?: ConfirmPolicy): ToolRegistry {
  const registry = new Map<string, RegisteredTool>();
  const register = server.tool.bind(server) as (name: string, ...rest: unknown[]) => RegisteredTool;
  server.tool = ((name: string, ...rest: unknown[]) => {
    const meta = (MCP_TOOLS as Record<string, McpToolMeta>)[name];
    if (!meta) throw new Error(`MCP tool "${name}" has no entry in MCP_TOOLS (packages/shared/src/mcp-tools.ts)`);
    const tool = register(name, ...rest);
    const _meta = toolMeta(meta, preload);
    tool.update({ title: meta.title, annotations: toolAnnotations(meta), ...(_meta ? { _meta } : {}) });
    if (confirm && mcpToolNeedsApproval(name)) tool.update({ callback: proposingHandler(name, confirm) as never });
    else if (confirm && name !== 'upsert_task' && (MCP_SOMETIMES_APPROVAL_TOOLS as readonly string[]).includes(name)) {
      // Waits only when this call does (mcpCallNeedsApproval): update_task
      // rewriting a task's text or title is proposed, moving it runs.
      const runs = tool.handler as (args: unknown, extra: unknown) => unknown;
      const proposes = proposingHandler(name, confirm);
      tool.update({
        callback: ((args: unknown, extra: unknown) => (mcpCallNeedsApproval(name, args as Record<string, unknown>) ? proposes(args) : runs(args, extra))) as never,
      });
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
