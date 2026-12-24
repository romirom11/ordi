/**
 * A dry run (plan 2026-12-24-003, R24): the run works on today's data and
 * changes nothing.
 *
 * A connection whose token is a dry run's is built with a DryRunPolicy. Every
 * tool that is not a read – write or destructive, one that proposes itself
 * included – then has its handler swapped (annotateTools) for one that
 * records the validated call and answers that it was recorded. The rule is
 * "not a read", never a list of writes, so a tool of a new kind is recorded
 * too; and it sits on the registered handler, so a direct call and tool_call
 * both reach it.
 *
 * A tool wrongly marked a read would still run its handler, so the client it
 * works through refuses everything but a GET (readingClient), and the API
 * refuses the same of the token (apps/api/src/core/auth.ts).
 */
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { DRY_RUN_READING_POSTS, type McpCallApproval } from '@ordi/shared';
import { toolErrorText } from './format';
import type { OrdiClient } from './client';

export interface DryRunRecord {
  /** The call's number in the run, from 1. */
  n: number;
  /** Whether a real run's call would wait for a person first, and for whom. */
  approval: McpCallApproval;
  waitingOn: string | null;
  /** A real run may not make this call at all. */
  refused?: boolean;
}

export interface DryRunPolicy {
  /** Stores the call for the person who tries the automation; nothing of it runs. */
  record(call: { tool: string; arguments: Record<string, unknown> }): Promise<DryRunRecord>;
}

/** What stands for the id of a record a recorded call would have made. No id looks like it. */
export const dryRunPlaceholder = (n: number): string => `dry-run-${n}`;

/**
 * What the model reads instead of the tool's result: that nothing happened,
 * and enough to go on. `proposed` as a real run's answer has it, so the
 * report tells of the approval the same way.
 */
export function dryRunBody({ n, approval, waitingOn }: DryRunRecord) {
  const who = waitingOn ?? 'a person';
  const waits = approval === 'always' ? ` In a real run it would not happen at once: it would wait for ${who} to approve it. Report it as waiting for approval.`
    : approval === 'maybe' ? ` In a real run it might wait for ${who} to approve it first.` : '';
  return {
    dryRun: true as const,
    ...(approval === 'always' ? { proposed: true as const, waitingOn } : {}),
    placeholder: dryRunPlaceholder(n),
    message: `Dry run: this call was recorded, not run, and nothing changed.${waits} Do not call it again for the same thing; reads still show what was there before. Go on with the rest of the job as the real run would. `
      + `Where a later call needs the id of what this one would have made, pass "${dryRunPlaceholder(n)}": it is a placeholder, not a record, so do not look it up or link to it.`,
  };
}

/** For a call a real run would get no further with: there is nothing to wait for and nothing it would have made. */
const REFUSED = {
  dryRun: true, refused: true,
  message: 'Dry run: this call was recorded, not run. A real run would be refused it: a run started by an automation may read automations and nothing else. Leave it out, do the rest, and say so in the report.',
};

export function dryRunResult(recorded: DryRunRecord): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(recorded.refused ? REFUSED : dryRunBody(recorded)) }] };
}

/** The handler a tool that is not a read gets in a dry run: record, never run. */
export function recordingHandler(tool: string, policy: DryRunPolicy, hasInput: boolean) {
  return async (args: unknown): Promise<CallToolResult> => {
    try {
      // A tool without arguments is handed the request's own context there.
      return dryRunResult(await policy.record({ tool, arguments: (hasInput && args && typeof args === 'object' ? args : {}) as Record<string, unknown> }));
    } catch (e) {
      return { isError: true, content: [{ type: 'text', text: `Dry run: the call could not be recorded, and nothing was done: ${toolErrorText(e)}` }] };
    }
  };
}

/** The client of a dry run: it reads, and sends nothing that could change something. */
export function readingClient(client: OrdiClient): void {
  const refuse = (method: string) => async (path: string): Promise<never> => {
    throw new Error(`[dry_run] This is a dry run: ${method} ${path.split('?')[0]} was not sent, and nothing changed.`);
  };
  const post = client.post;
  client.post = ((path: string, body?: unknown) => (DRY_RUN_READING_POSTS.includes(path) ? post(path, body) : refuse('POST')(path))) as OrdiClient['post'];
  client.put = refuse('PUT') as OrdiClient['put'];
  client.patch = refuse('PATCH') as OrdiClient['patch'];
  client.del = refuse('DELETE') as OrdiClient['del'];
  client.postForm = refuse('POST') as OrdiClient['postForm'];
}
