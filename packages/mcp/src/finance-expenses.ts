/** Expenses for agents: what the Expenses screen does, on the same endpoints and with the same permissions. */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { OrdiClient } from './client';
import { decodeEntities, wrap } from './format';
import { apiPath, queryOf } from './paths';

interface Named { id: string; name: string; key?: string | null }
interface Project extends Named { companyId?: string | null }
interface Expense {
  id: string; date: string; description: string; amount: string; currency: string; billable: boolean;
  categoryName: string | null; projectId: string | null; projectName: string | null; companyId: string | null; companyName: string | null;
}

/** What the API answers when a correction made the expense payroll and the caller may not see payroll. */
type Hidden = { id: string; payrollHidden: true };

const DEFAULT_LIMIT = 100;

/** One of the rows by id, key or name in any case; an unknown one is answered with what there is. */
function pick<T extends Named>(rows: T[], ref: string, what: string): T {
  const wanted = ref.trim().toLowerCase();
  const exact = rows.find((r) => r.id.toLowerCase() === wanted || r.key?.toLowerCase() === wanted);
  if (exact) return exact;
  const named = rows.filter((r) => r.name.trim().toLowerCase() === wanted);
  if (named.length === 1) return named[0]!;
  const list = (some: T[]) => some.map((r) => (r.key ? `${r.name} (${r.key})` : r.name)).join(', ') || '(none)';
  if (named.length > 1) throw new Error(`Several ${what} are called "${ref}": ${named.map((r) => `${r.name} (${r.key ?? r.id})`).join(', ')}. Pass the ${named[0]!.key ? 'key' : 'id'}.`);
  throw new Error(`"${ref}" is not one of the ${what} this token can see. There are: ${list(rows)}.`);
}

const view = (e: Expense) => ({
  id: e.id, date: e.date, description: e.description, amount: Number(e.amount), currency: e.currency, category: e.categoryName,
  project: e.projectName, projectId: e.projectId, client: e.companyName, companyId: e.companyId, billable: e.billable,
});

function totals(rows: Expense[]) {
  const cents = new Map<string, number>();
  for (const e of rows) cents.set(e.currency, (cents.get(e.currency) ?? 0) + Math.round(Number(e.amount) * 100));
  return [...cents].map(([currency, c]) => ({ currency, amount: c / 100 }));
}

const day = (what: string) => z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD').describe(what);
const CATEGORY = 'Name or id of an expense category (see list_expense_categories)';
const PROJECT = 'Id, key or name of a project (see list_projects)';

export function registerExpenseTools(server: McpServer, client: OrdiClient): void {
  const categories = async () => (await client.get<{ data: Named[] }>('/expense-categories')).data;
  const category = async (ref: string) => pick(await categories(), ref, 'expense categories');
  const project = async (ref: string) => pick((await client.get<{ data: Project[] }>('/projects')).data, ref, 'projects');

  server.tool('list_expenses', 'Expenses, newest first, with the total per currency of everything that matches. Amounts in different currencies are never added together.', {
    from: day('First day, YYYY-MM-DD').optional(), to: day('Last day, YYYY-MM-DD').optional(),
    category: z.string().optional().describe(`${CATEGORY}, or "none" for expenses without one`),
    project: z.string().optional().describe(PROJECT),
    companyId: z.string().optional().describe('The client it was for (see list_companies)'),
    limit: z.number().int().min(1).max(500).optional().describe(`How many to list, ${DEFAULT_LIMIT} by default; count and totals cover all of them`),
  }, ({ from, to, category: cat, project: proj, companyId, limit }) => wrap(async () => {
    const categoryId = cat && (cat.trim().toLowerCase() === 'none' ? 'none' : (await category(cat)).id);
    const projectId = proj && (await project(proj)).id;
    const { data, payrollHidden } = await client.get<{ data: Expense[]; payrollHidden?: boolean }>(apiPath`/expenses${queryOf({ from, to, categoryId, projectId, companyId })}`);
    return {
      count: data.length, totals: totals(data), expenses: data.slice(0, limit ?? DEFAULT_LIMIT).map(view),
      ...(payrollHidden ? { note: 'Payroll expenses are not in the list or the totals: they are shown in ordi to people with finance.read_costs, and never in a messenger.' } : {}),
    };
  }));

  server.tool('list_expense_categories', 'The categories an expense can be put in.', {},
    () => wrap(async () => ({ categories: (await categories()).map(({ id, name }) => ({ id, name })) })));

  server.tool('create_expense_category', 'Add a category expenses can be put in. Requires finance.settings.', { name: z.string().min(1) },
    ({ name }) => wrap(() => client.post('/expense-categories', { name: decodeEntities(name) })));

  server.tool('create_expense', 'Record money the workspace has spent. It pays nothing. The client of the project is filled in unless companyId names another.', {
    amount: z.number().positive(), currency: z.string().length(3).describe('ISO code, e.g. USD'),
    date: day('The day it was paid, YYYY-MM-DD'), description: z.string().describe('What was bought'),
    category: z.string().optional().describe(CATEGORY), project: z.string().optional().describe(PROJECT),
    companyId: z.string().optional().describe('The client it was for (see list_companies)'),
    billable: z.boolean().optional().describe('The client is to be charged for it'),
  }, ({ category: cat, project: proj, companyId, description, ...rest }) => wrap(async () => {
    const [inCategory, onProject] = [cat ? await category(cat) : null, proj ? await project(proj) : null];
    const { id } = await client.post<{ id: string }>('/expenses', {
      ...rest, description: decodeEntities(description), categoryId: inCategory?.id ?? null, projectId: onProject?.id ?? null,
      companyId: companyId ?? onProject?.companyId ?? null,
    });
    return { id, ...rest, category: inCategory?.name ?? null, project: onProject?.name ?? null };
  }));

  server.tool('update_expense', 'Correct an expense. Only what you pass changes; null clears the category, project or client. A new project brings its client along unless companyId is passed too.', {
    expenseId: z.string().describe('See list_expenses'),
    amount: z.number().positive().optional(), currency: z.string().length(3).optional(),
    date: day('The day it was paid, YYYY-MM-DD').optional(), description: z.string().optional(),
    category: z.string().nullable().optional().describe(CATEGORY), project: z.string().nullable().optional().describe(PROJECT),
    companyId: z.string().nullable().optional().describe('The client it was for (see list_companies)'),
    billable: z.boolean().optional(),
  }, ({ expenseId, category: cat, project: proj, companyId, description, ...rest }) => wrap(async () => {
    const onProject = proj ? await project(proj) : null;
    const forClient = companyId !== undefined ? companyId : onProject?.companyId ?? undefined;
    const saved = await client.patch<Expense | Hidden>(apiPath`/expenses/${expenseId}`, {
      ...rest, ...(description === undefined ? {} : { description: decodeEntities(description) }),
      ...(cat === undefined ? {} : { categoryId: cat === null ? null : (await category(cat)).id }),
      ...(proj === undefined ? {} : { projectId: onProject?.id ?? null }),
      ...(forClient === undefined ? {} : { companyId: forClient }),
    });
    if (!('payrollHidden' in saved)) return view(saved);
    return { id: saved.id, note: 'Saved. The expense is payroll now, so this token no longer sees it: that needs finance.read_costs.' };
  }));

  server.tool('delete_expense', 'Delete an expense. It leaves every list and total, and its ledger entry is reversed. To correct one, use update_expense.', { expenseId: z.string().describe('See list_expenses') },
    ({ expenseId }) => wrap(() => client.del(apiPath`/expenses/${expenseId}`)));
}
