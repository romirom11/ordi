/** The finance dashboard for agents: the same endpoints, and the same permissions, as the page. */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { OrdiClient } from './client';
import { wrap } from './format';
import { apiPath, queryOf } from './paths';

interface MonthRow { month: string; currency: string; moneyIn: number; payments: number; otherIncome: number; moneyOut: number; difference: number; owed: number }
interface MoneyByMonth { period: { from: string; to: string }; currencies: { currency: string }[]; months: MonthRow[]; payrollHidden: boolean }

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export function registerFinanceMonthsTools(server: McpServer, client: OrdiClient): void {
  server.tool('get_money_by_month', 'Money in, money out and what clients owed at the end of each month, per currency. moneyIn is payments by the day they came, in the currency received, plus income added by hand (otherIncome); moneyOut is recorded expenses, subscriptions included. The last 12 months unless a period is given.', {
    from: day.optional().describe('First day, YYYY-MM-DD'),
    to: day.optional().describe('Last day, YYYY-MM-DD'),
    currency: z.string().optional().describe('Only this currency, such as USD'),
  }, ({ from, to, currency }) => wrap(async () => {
    const res = await client.get<MoneyByMonth>(apiPath`/finance/months${queryOf({ from, to })}`);
    const only = currency?.toUpperCase();
    return {
      period: res.period,
      currencies: res.currencies.map((c) => c.currency),
      months: only ? res.months.filter((m) => m.currency === only) : res.months,
      ...(res.payrollHidden ? { note: 'Payroll was recorded in this period and is not in moneyOut: that needs finance.read_costs or people.read_compensation.' } : {}),
    };
  }));

  server.tool('get_finance_summary', 'The finance dashboard: invoiced (less credit notes) and paid in a period, and as of today what is owed with its aging, overdue invoices, expected payments, top debtors and unbilled hours. Amounts are per currency. The period is this year to date unless given.', {
    from: day.optional().describe('First day, YYYY-MM-DD'),
    to: day.optional().describe('Last day, YYYY-MM-DD'),
  }, ({ from, to }) => wrap(() => client.get(apiPath`/finance/dashboard${queryOf({ from, to })}`)));
}
