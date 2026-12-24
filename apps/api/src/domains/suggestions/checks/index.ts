/** Every check, one line each. A kind taken out of here is no longer shown, whatever rows it left. */
import type { SuggestionCheck } from '../check';
import { contentDueNotApproved } from './content-due-not-approved';
import { contentEmptyWeek } from './content-empty-week';
import { dealWonNoProject } from './deal-won-no-project';
import { hoursNotInvoiced } from './hours-not-invoiced';
import { invoiceOverdue } from './invoice-overdue';
import { leadUnanswered } from './lead-unanswered';
import { salesStalled } from './sales-stalled';
import { taskDueNotStarted } from './task-due-not-started';
import { taskStuckInReview } from './task-stuck-in-review';

export const CHECKS: SuggestionCheck[] = [
  dealWonNoProject,
  hoursNotInvoiced,
  invoiceOverdue,
  leadUnanswered,
  salesStalled,
  taskStuckInReview,
  taskDueNotStarted,
  contentDueNotApproved,
  contentEmptyWeek,
];

export function checkOf(kind: string): SuggestionCheck | null {
  return CHECKS.find((c) => c.kind === kind) ?? null;
}
