/**
 * Profile → Connections → Connect a client: what to paste into each client.
 * Signing in through the browser (OAuth) is the normal way and needs only
 * ordi's address; a token is the fallback for a client that cannot open a
 * browser, sent as a bearer header – or, for a client without remote MCP
 * support at all, handed to the stdio server run from the ordi repository.
 *
 * "Load tools on demand" puts `?tools=on-demand` on the address (and
 * ORDI_MCP_TOOLS=on-demand on the stdio server): the client is then given the
 * core tools plus tool_search and tool_call instead of every schema, for
 * clients that put every listed tool into the model's context (see
 * packages/mcp/src/on-demand.ts).
 */
import { MCP_TOOLS_ON_DEMAND, MCP_TOOLS_PARAM } from '@ordi/shared';

export const MCP_CLIENTS = ['claude-code', 'claude-desktop', 'cursor', 'codex', 'other'] as const;
export type McpClient = (typeof MCP_CLIENTS)[number];

/** Product names: never translated, and the name a token for the client is given. */
export const CLIENT_NAMES: Record<Exclude<McpClient, 'other'>, string> = {
  'claude-code': 'Claude Code',
  'claude-desktop': 'Claude Desktop',
  cursor: 'Cursor',
  codex: 'Codex CLI',
};

export interface Setup {
  /** Where the snippet goes: a dictionary key, see McpPanel. */
  step: string;
  /** What to copy. */
  snippet: string;
}

/**
 * One shell word, single-quoted: the address carries a `?` once tools on
 * demand is on, and zsh takes an unquoted `?` for a glob and refuses the
 * command ("no matches found").
 */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** ordi's MCP address, with the tools-on-demand option when asked for. */
export function mcpUrlFor(origin: string, onDemand: boolean): string {
  const url = `${origin}/api/v1/mcp`;
  return onDemand ? `${url}?${MCP_TOOLS_PARAM}=${MCP_TOOLS_ON_DEMAND}` : url;
}

/** The one thing to paste for a client that signs in through the browser. */
export function signInSetup(client: McpClient, mcpUrl: string): Setup {
  switch (client) {
    case 'claude-code':
      return { step: 'mcp.step.terminal', snippet: `claude mcp add --transport http ordi ${shellQuote(mcpUrl)}` };
    case 'claude-desktop':
      return { step: 'mcp.step.desktop', snippet: mcpUrl };
    case 'cursor':
      return { step: 'mcp.step.cursor', snippet: JSON.stringify({ mcpServers: { ordi: { url: mcpUrl } } }, null, 2) };
    case 'codex':
      return { step: 'mcp.step.codex', snippet: `[mcp_servers.ordi]\nurl = "${mcpUrl}"` };
    case 'other':
      return { step: 'mcp.step.other', snippet: mcpUrl };
  }
}

/** A client given a token: over HTTP with a bearer header where it can, otherwise stdio. */
export function tokenSetup(client: McpClient, mcpUrl: string, origin: string, token: string, onDemand = false): { main: Setup; stdio: Setup | null } {
  const auth = `Bearer ${token}`;
  const stdioEnv: Record<string, string> = { ORDI_API_URL: origin, ORDI_API_TOKEN: token, ...(onDemand ? { ORDI_MCP_TOOLS: MCP_TOOLS_ON_DEMAND } : {}) };
  const stdioEntry = {
    command: 'npx',
    args: ['tsx', 'packages/mcp/src/index.ts'],
    env: stdioEnv,
  };
  const stdioJson = JSON.stringify({ mcpServers: { ordi: stdioEntry } }, null, 2);
  switch (client) {
    case 'claude-code':
      return {
        main: { step: 'mcp.step.terminal', snippet: `claude mcp add --transport http ordi ${shellQuote(mcpUrl)} --header "Authorization: ${auth}"` },
        stdio: { step: 'mcp.step.stdio', snippet: `claude mcp add ordi ${Object.entries(stdioEnv).map(([k, v]) => `-e ${shellQuote(`${k}=${v}`)}`).join(' ')} -- npx tsx packages/mcp/src/index.ts` },
      };
    case 'claude-desktop':
      // Its config file takes local (stdio) servers only.
      return { main: { step: 'mcp.step.desktopConfig', snippet: stdioJson }, stdio: null };
    case 'cursor':
      return {
        main: { step: 'mcp.step.cursor', snippet: JSON.stringify({ mcpServers: { ordi: { url: mcpUrl, headers: { Authorization: auth } } } }, null, 2) },
        stdio: { step: 'mcp.step.stdio', snippet: stdioJson },
      };
    case 'codex':
      return {
        main: { step: 'mcp.step.codex', snippet: `[mcp_servers.ordi]\nurl = "${mcpUrl}"\nhttp_headers = { Authorization = "${auth}" }` },
        stdio: {
          step: 'mcp.step.stdio',
          snippet: `[mcp_servers.ordi]\ncommand = "npx"\nargs = ["tsx", "packages/mcp/src/index.ts"]\nenv = { ${Object.entries(stdioEnv).map(([k, v]) => `${k} = "${v}"`).join(', ')} }`,
        },
      };
    case 'other':
      return {
        main: { step: 'mcp.step.otherToken', snippet: JSON.stringify({ mcpServers: { ordi: { type: 'http', url: mcpUrl, headers: { Authorization: auth } } } }, null, 2) },
        stdio: { step: 'mcp.step.stdio', snippet: stdioJson },
      };
  }
}
