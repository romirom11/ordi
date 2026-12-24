/**
 * Irreversible actions wait for a person (plan 2026-11-28-001, KD4, R2).
 *
 * A connection whose token carries the confirm policy `irreversible` – an
 * agent run with "Ask before irreversible actions" – is built with a
 * ConfirmPolicy. Then a call to a destructive tool (mcpToolNeedsApproval:
 * its MCP_TOOLS kind), or one that waits only sometimes and does this time
 * (mcpCallNeedsApproval: update_task rewriting a task's text or title), does not run: its validated arguments go to
 * `propose`, which stores them as a proposal, and the agent is told that
 * the action waits for a person's approval. The person approves it in ordi,
 * and the stored call runs then, as them.
 *
 * The rule sits on the tool's registered handler (annotateTools swaps it),
 * so it holds for a direct call and for tool_call alike, for every runtime,
 * and no call through ordi's tools steps around it. It is a guardrail
 * against mistakes, not a sandbox (docs/deployment.md §3b). Without a policy
 * nothing changes.
 */
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { toolErrorText } from './format';

export interface ProposedCall {
  tool: string;
  /** The arguments as the tool's input schema validated them. */
  arguments: Record<string, unknown>;
  /**
   * The record the call was found to change, when the arguments do not name
   * it by id: the task an upsert_task key resolved to.
   */
  target?: string;
}

export interface StoredProposal {
  proposalId: string;
  /** The name of the person who decides, when there is one. */
  waitingOn: string | null;
  /** Why it waits, when that is not the connection's own "Ask before irreversible actions". */
  note?: string;
}

export interface ConfirmPolicy {
  /** Stores the call for a person to approve; nothing of it runs. */
  propose(call: ProposedCall): Promise<StoredProposal>;
}

/**
 * What the agent reads instead of the tool's result. Kept short: it has to
 * stop a retry and keep the agent from reporting the action as done.
 */
export function proposalMessage(waitingOn: string | null): string {
  const who = waitingOn ?? 'a person';
  return `Not done yet: this action waits for ${who} to approve it in ordi. Do not call the tool again for it. Tell the person what you proposed and that it is waiting for approval, not done.`;
}

/** What the agent reads instead of the result: the stored proposal and what to do about it. */
export function proposalBody(stored: StoredProposal) {
  return { proposed: true as const, proposalId: stored.proposalId, waitingOn: stored.waitingOn, message: [proposalMessage(stored.waitingOn), stored.note].filter(Boolean).join(' ') };
}

export function proposalResult(stored: StoredProposal): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(proposalBody(stored)) }] };
}

/** A refusal to store: the call did not run either, and the text says so. */
function notProposed(e: unknown): string {
  return `The action was not proposed, and nothing was done: ${toolErrorText(e)}`;
}

/**
 * Stores the call and returns what the agent reads, for a handler that
 * decides by itself that a call waits (upsert_task overwriting a task).
 * Throws with the refusal text when the proposal cannot be stored.
 */
export async function proposeCall(policy: ConfirmPolicy, call: ProposedCall): Promise<ReturnType<typeof proposalBody>> {
  try {
    return proposalBody(await policy.propose(call));
  } catch (e) {
    throw new Error(notProposed(e));
  }
}

/** The handler a destructive tool gets under the policy: store, never run. */
export function proposingHandler(tool: string, policy: ConfirmPolicy) {
  return async (args: unknown): Promise<CallToolResult> => {
    try {
      const stored = await policy.propose({ tool, arguments: (args && typeof args === 'object' ? args : {}) as Record<string, unknown> });
      return proposalResult(stored);
    } catch (e) {
      return { isError: true, content: [{ type: 'text', text: notProposed(e) }] };
    }
  };
}
