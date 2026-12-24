/**
 * Every view a finance document shows up in. A payment corrected on an
 * invoice moves its balance, the lists, the dashboard, a project's profit and
 * the journal at once, so whatever changed, all of them are read again: by
 * the screen that changed it and, over the live stream, by everyone else's.
 */
import type { QueryClient } from '@tanstack/react-query';

const FINANCE_KEYS = [
  'invoice', 'invoices', 'quote', 'quotes', 'recurring-invoices', 'send-preview', 'financeDashboard', 'profitability', 'ledger-transactions', 'widgetData',
  // A change order's: the project's list and its budget, and the request it answers.
  'change-orders', 'project-budget', 'client-requests',
] as const;

export function refreshFinance(qc: QueryClient): void {
  for (const key of FINANCE_KEYS) void qc.invalidateQueries({ queryKey: [key] });
}
