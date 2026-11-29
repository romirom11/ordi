/**
 * Where the run machinery hands an automation's run to the automations
 * domain (plan 2026-11-28-001, U6). The automation decides the run's limits
 * (R29, R42), its prompt and rules, and what its end means: the last run on
 * the automation's card and the report in its owner's Inbox. The automations
 * domain registers these when its routes load, so the agents domain does not
 * import it back – as the assistant does (assistant-hooks.ts).
 */
import type { RunRow } from './runs';

export interface AutomationRunLimits {
  maxTurns: number;
  maxRunMinutes: number;
}

export interface AutomationHooks {
  /** The automation's limits for its run; null when the automation is gone. */
  limits(run: RunRow): Promise<AutomationRunLimits | null>;
  /** The brief and the rules the run starts with. */
  start(run: RunRow): Promise<{ prompt: string; systemAppend: string }>;
  /** The run ended, however it ended. */
  finished(run: RunRow): Promise<void>;
}

let hooks: AutomationHooks | null = null;

export function registerAutomationHooks(h: AutomationHooks): void {
  hooks = h;
}

export function automationHooks(): AutomationHooks | null {
  return hooks;
}
