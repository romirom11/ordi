/**
 * Every tool goes out with a title and read/write hints, taken from the one
 * table in @ordi/shared (MCP_TOOLS). Clients show the title to people and use
 * the hints to decide what needs a confirmation; the Claude directory refuses
 * a server whose tools lack them.
 *
 * The hints are attached as each tool registers, the same way buildServer
 * wraps the client: one place, no per-call boilerplate in the catalog.
 */
import type { McpServer, RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { MCP_TOOLS, type McpToolMeta } from '@ordi/shared';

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
 * From here on, every server.tool() registration carries its annotations. A
 * tool missing from MCP_TOOLS is refused at startup rather than served bare.
 *
 * Returns the registry of those tools. It holds the SDK's own registered tool
 * objects, so whatever later wraps a tool – the strict input schema, a handler
 * swapped in with update() – is what a lookup in it finds; the SDK's private
 * table is never read.
 */
export function annotateTools(server: McpServer): ToolRegistry {
  const registry = new Map<string, RegisteredTool>();
  const register = server.tool.bind(server) as (name: string, ...rest: unknown[]) => RegisteredTool;
  server.tool = ((name: string, ...rest: unknown[]) => {
    const meta = (MCP_TOOLS as Record<string, McpToolMeta>)[name];
    if (!meta) throw new Error(`MCP tool "${name}" has no entry in MCP_TOOLS (packages/shared/src/mcp-tools.ts)`);
    const tool = register(name, ...rest);
    tool.update({ title: meta.title, annotations: toolAnnotations(meta) });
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
