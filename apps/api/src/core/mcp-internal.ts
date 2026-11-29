/**
 * A run token whose confirm policy is `irreversible` works only through
 * ordi's own MCP endpoint (plan 2026-11-28-001, R2). The endpoint is where a
 * destructive call becomes a proposal; the same token sent straight to the
 * REST API – it sits in the agent CLI's MCP config, which a task agent with
 * a shell can read – would step around it and send the invoice itself.
 *
 * So the MCP route's in-process client marks every request it makes with a
 * secret this process draws at start (sent to localhost only, never to the
 * agent), and the auth middleware refuses such a token on any request that
 * lacks it. The connector gateway checks the run token itself and is not
 * behind the middleware; file links are signed and need no token.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';

export const MCP_INTERNAL_HEADER = 'x-ordi-mcp-internal';

const SECRET = randomBytes(32).toString('hex');

/** The headers the MCP route's own API client sends. */
export function mcpInternalHeaders(): Record<string, string> {
  return { [MCP_INTERNAL_HEADER]: SECRET };
}

/** Whether a request carries this process's MCP marker. */
export function isMcpInternal(value: string | undefined): boolean {
  if (!value || value.length !== SECRET.length) return false;
  return timingSafeEqual(Buffer.from(value), Buffer.from(SECRET));
}
