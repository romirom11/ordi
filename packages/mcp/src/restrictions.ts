/**
 * The catalog of a messenger turn (plan 2026-12-24-006, KD7, KTD8): always
 * without the secrets, the pay and the automation tools and with people's private data taken
 * out of the results, and while amounts are off without the finance tools and
 * with the amounts taken out of every other tool's result. One
 * place: annotateTools calls it for each tool as it registers, so a direct
 * call, tool_call and a proposal's refusal all pass through it.
 */
import type { RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  AMOUNTS_HIDDEN_NOTE, MCP_AUTOMATION_TOOLS, MCP_COMPOSED_TEXT_TOOLS, MCP_FINANCE_TOOLS, MCP_PAY_TOOLS, MCP_SECRET_TOOLS, PRIVATE_HIDDEN_NOTE, readsPeople, resultTextWithoutAmounts, resultTextWithoutPrivate,
} from '@ordi/shared';

export interface Restrictions {
  /** Whether the turn may read amounts of money ("Show amounts in messengers"). */
  amounts: boolean;
}

const NEVER = new Set<string>([...MCP_SECRET_TOOLS, ...MCP_PAY_TOOLS, ...MCP_AUTOMATION_TOOLS]);
const FINANCE = new Set<string>(MCP_FINANCE_TOOLS);
const COMPOSED = new Set<string>(MCP_COMPOSED_TEXT_TOOLS);

/** Whether the restricted catalog lists this tool at all. */
export function restrictedOut(name: string, restrict: Restrictions): boolean {
  return NEVER.has(name) || (!restrict.amounts && FINANCE.has(name));
}

type Block = { type: string; text?: string } & Record<string, unknown>;

/** A tool's result without what the turn may not read, and the note that it was there. */
export function restrictedResult(name: string, result: unknown, restrict: Restrictions): unknown {
  const r = result as { content?: Block[]; isError?: boolean } | null;
  if (!r || !Array.isArray(r.content)) return result;
  let amounts = 0;
  let personal = 0;
  const content = r.content.map((block) => {
    if (block.type !== 'text' || typeof block.text !== 'string') return block;
    const open = resultTextWithoutPrivate(name, block.text);
    personal += open.removed;
    if (restrict.amounts) return { ...block, text: open.text };
    const clean = resultTextWithoutAmounts(open.text, { sentences: r.isError === true || COMPOSED.has(name) });
    amounts += clean.removed;
    return { ...block, text: clean.text };
  });
  if (personal) content.push({ type: 'text', text: PRIVATE_HIDDEN_NOTE });
  if (amounts) content.push({ type: 'text', text: AMOUNTS_HIDDEN_NOTE });
  // structuredContent would repeat the result as it was: no tool here sends any.
  const { structuredContent: _dropped, ...rest } = r as Record<string, unknown>;
  return { ...rest, content };
}

/** Takes the tool out of the catalog, or what the turn may not read out of its results. False: it is gone. */
export function restrictTool(name: string, tool: RegisteredTool, restrict: Restrictions): boolean {
  if (restrictedOut(name, restrict)) return false;
  if (!restrict.amounts || readsPeople(name)) {
    const runs = tool.handler as (...args: unknown[]) => unknown;
    tool.update({ callback: (async (...args: unknown[]) => restrictedResult(name, await runs(...args), restrict)) as never });
  }
  return true;
}
