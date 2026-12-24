/**
 * What an approved call came to when the tool runs another one. Accepting a
 * suggestion answers without an error whatever became of the call inside it:
 * the answer says it (packages/mcp/src/suggestions.ts). Reported here, so the
 * card, the messenger, the activity log and the assistant's next turn all hear
 * the same.
 */
import { OUTCOME_UNKNOWN, type PersonCallOutcome } from './run-as-person';

interface Accepted { status?: string; lastError?: string; outcome?: { state?: string } }

const unknown: PersonCallOutcome = { ok: false, text: OUTCOME_UNKNOWN, unknown: true };

export function innerOutcome(tool: string, outcome: PersonCallOutcome): PersonCallOutcome {
  if (tool !== 'accept_suggestion' || !outcome.ok) return outcome;
  let said: Accepted | null;
  try { said = JSON.parse(outcome.text) as Accepted | null; } catch { return unknown; }
  if (said?.status === 'accepted') return said.outcome?.state === 'done' ? outcome : unknown;
  // Open again with the reason, or closed by itself because what it was about is over.
  return { ok: false, text: said?.lastError || 'The suggestion was no longer open, so nothing was done.' };
}
