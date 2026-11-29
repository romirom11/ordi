import { describe, it, expect } from 'vitest';
import { MCP_CLIENTS, mcpUrlFor, shellQuote, signInSetup, tokenSetup } from './mcpClients';

const URL = 'https://ordi.example.com/api/v1/mcp';
const ORIGIN = 'https://ordi.example.com';

describe('signInSetup', () => {
  it('gives every client one thing to paste, holding ordi’s address and no token', () => {
    for (const client of MCP_CLIENTS) {
      const { snippet } = signInSetup(client, URL);
      expect(snippet).toContain(URL);
      expect(snippet).not.toMatch(/Bearer|TOKEN/);
    }
  });

  it('is a command for Claude Code and config for Cursor and Codex', () => {
    expect(signInSetup('claude-code', URL).snippet).toBe(`claude mcp add --transport http ordi '${URL}'`);
    expect(JSON.parse(signInSetup('cursor', URL).snippet)).toEqual({ mcpServers: { ordi: { url: URL } } });
    expect(signInSetup('codex', URL).snippet).toBe(`[mcp_servers.ordi]\nurl = "${URL}"`);
  });
});

describe('tokenSetup', () => {
  it('sends the token as a bearer header where the client connects over HTTP', () => {
    expect(tokenSetup('claude-code', URL, ORIGIN, 'ordi_x').main.snippet).toContain('--header "Authorization: Bearer ordi_x"');
    expect(JSON.parse(tokenSetup('cursor', URL, ORIGIN, 'ordi_x').main.snippet).mcpServers.ordi.headers).toEqual({ Authorization: 'Bearer ordi_x' });
    expect(tokenSetup('codex', URL, ORIGIN, 'ordi_x').main.snippet).toContain('http_headers = { Authorization = "Bearer ordi_x" }');
  });

  it('runs the stdio server for Claude Desktop, whose config takes nothing else', () => {
    const { main, stdio } = tokenSetup('claude-desktop', URL, ORIGIN, 'ordi_x');
    expect(JSON.parse(main.snippet).mcpServers.ordi.env).toEqual({ ORDI_API_URL: ORIGIN, ORDI_API_TOKEN: 'ordi_x' });
    expect(stdio).toBeNull();
  });

  it('offers stdio as the fallback for every other client', () => {
    for (const client of MCP_CLIENTS.filter((c) => c !== 'claude-desktop')) {
      expect(tokenSetup(client, URL, ORIGIN, 'ordi_x').stdio?.snippet).toContain('ORDI_API_TOKEN');
    }
  });
});

describe('tools on demand', () => {
  it('puts the option on the address only when asked', () => {
    expect(mcpUrlFor(ORIGIN, false)).toBe(URL);
    expect(mcpUrlFor(ORIGIN, true)).toBe(`${URL}?tools=on-demand`);
  });

  it('carries it into every snippet: the address for HTTP, the environment for stdio', () => {
    const onDemandUrl = mcpUrlFor(ORIGIN, true);
    for (const client of MCP_CLIENTS) {
      expect(signInSetup(client, onDemandUrl).snippet).toContain(onDemandUrl);
      const { main, stdio } = tokenSetup(client, onDemandUrl, ORIGIN, 'ordi_x', true);
      for (const snippet of [main.snippet, stdio?.snippet ?? '']) {
        if (snippet.includes('ORDI_API_TOKEN')) expect(snippet, client).toMatch(/ORDI_MCP_TOOLS"?\s*[=:]\s*"?on-demand/);
        else if (snippet) expect(snippet, client).toContain(onDemandUrl);
      }
    }
    expect(JSON.parse(tokenSetup('claude-desktop', onDemandUrl, ORIGIN, 'ordi_x', true).main.snippet).mcpServers.ordi.env.ORDI_MCP_TOOLS).toBe('on-demand');
  });

  it('leaves the stdio environment alone without it', () => {
    for (const client of MCP_CLIENTS) {
      const { main, stdio } = tokenSetup(client, URL, ORIGIN, 'ordi_x');
      expect(`${main.snippet}${stdio?.snippet ?? ''}`, client).not.toContain('ORDI_MCP_TOOLS');
    }
  });
});

describe('shell commands', () => {
  /** Every copied snippet that is a shell command, for both addresses. */
  function commands(): Array<{ label: string; snippet: string; url: string }> {
    const out: Array<{ label: string; snippet: string; url: string }> = [];
    for (const onDemand of [false, true]) {
      const url = mcpUrlFor(ORIGIN, onDemand);
      for (const client of MCP_CLIENTS) {
        const { main, stdio } = tokenSetup(client, url, ORIGIN, 'ordi_x', onDemand);
        const snippets = [['sign-in', signInSetup(client, url).snippet], ['token', main.snippet], ['stdio', stdio?.snippet ?? '']] as const;
        for (const [kind, snippet] of snippets) {
          if (snippet.startsWith('claude ')) out.push({ label: `${client} ${kind} ${onDemand ? 'on demand' : 'all'}`, snippet, url });
        }
      }
    }
    return out;
  }

  it('quotes every address, so zsh does not take the ? of tools=on-demand for a glob', () => {
    const found = commands();
    expect(found.length).toBe(6);
    for (const { label, snippet, url } of found) {
      // Outside single quotes nothing is left that a shell would expand or split on.
      const unquoted = snippet.replace(/'[^']*'/g, '');
      expect(unquoted, label).not.toMatch(/:\/\/|[?*[\]&]/);
      if (!snippet.includes('ORDI_API_URL')) expect(snippet, label).toContain(`'${url}'`);
      else expect(snippet, label).toContain(`'ORDI_API_URL=${ORIGIN}'`);
    }
    expect(signInSetup('claude-code', mcpUrlFor(ORIGIN, true)).snippet).toBe(`claude mcp add --transport http ordi '${URL}?tools=on-demand'`);
  });

  it('quotes a single quote the way a POSIX shell reads it back', () => {
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
  });
});
