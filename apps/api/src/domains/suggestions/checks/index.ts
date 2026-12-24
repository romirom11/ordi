/** Every check, one line each. A kind taken out of here is no longer shown, whatever rows it left. */
import type { SuggestionCheck } from '../check';
import { dealWonNoProject } from './deal-won-no-project';

export const CHECKS: SuggestionCheck[] = [
  dealWonNoProject,
];

export function checkOf(kind: string): SuggestionCheck | null {
  return CHECKS.find((c) => c.kind === kind) ?? null;
}
