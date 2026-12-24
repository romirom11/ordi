/**
 * Where the run machinery hands an assistant turn to the assistant domain
 * (plan 2026-11-28-001, U5). A turn is a run of a conversation that belongs
 * to the person themselves (agent_user_id is theirs, with no agent profile):
 * the assistant decides its limits, its prompt, and what its end means for
 * the conversation. The assistant registers these when its routes load, so
 * the agents domain does not import it back.
 */
import type { RunRow } from './runs';

/** The limits an assistant turn runs with, in the shape of an agent profile's. */
export interface AssistantRunProfile {
  model: string | null;
  maxTurns: number;
  maxRunMinutes: number;
}

export interface AssistantTurnStart {
  prompt: string;
  /** The turn with the conversation so far, for a session the runtime could not resume. */
  promptIfSessionLost: string;
  systemAppend: string;
  /** The person's first message, when the conversation still needs a title (R21); null otherwise. */
  titleSource: string | null;
  /** The turn only answers with a text: it is given no tools at all, ordi's included. */
  noTools?: boolean;
  /** The shape of the answer, when it is JSON for the server to read and not prose. */
  answerSchema?: Record<string, unknown>;
}

export interface AssistantHooks {
  profile(): AssistantRunProfile;
  start(run: RunRow): Promise<AssistantTurnStart>;
  /** Why this turn may no longer start, or null: asked for in a messenger, and access there has ended since. */
  startRefusal(run: RunRow): Promise<string | null>;
  /** The turn ended, however it ended: its answer, the next queued message, the title. */
  finished(run: RunRow, extra: { title: string | null }): Promise<void>;
  /** A proposal made in a conversation was decided (R5): the outcome becomes the next turn. */
  proposalDecided(proposalId: string): Promise<void>;
}

let hooks: AssistantHooks | null = null;

export function registerAssistantHooks(h: AssistantHooks): void {
  hooks = h;
}

export function assistantHooks(): AssistantHooks | null {
  return hooks;
}

/** A conversation's turn run by the person themselves: the ordi assistant, not an agent's conversation. */
export function isAssistantTurn(run: Pick<RunRow, 'subject'>, hasProfile: boolean): boolean {
  return run.subject === 'conversation' && !hasProfile;
}

/**
 * A run a person makes as themselves, with no agent profile behind it: an
 * assistant turn, or the run of a personal automation (plan 2026-11-28-001,
 * R33), which is a conversation-less assistant turn of its owner.
 */
export function isPersonRun(run: Pick<RunRow, 'subject'>, hasProfile: boolean): boolean {
  return (run.subject === 'conversation' || run.subject === 'automation') && !hasProfile;
}
