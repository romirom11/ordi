/** A project's budget for agents: the same numbers, permissions and changes as the card on the project's page. */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { PROJECT_BUDGET_PERIODS, projectBudgetPath, type ProjectBudgetView } from '@ordi/shared';
import type { OrdiClient } from './client';
import { wrap } from './format';
import { apiPath, queryOf } from './paths';
import { resolveProjectId } from './tasks';

const projectArg = () => z.string().describe('Project key (e.g. CONTENT) or id');
const revArg = () => z.string().optional().describe('rev from get_project_budget: refused when the budget changed since');

const withUrl = (view: ProjectBudgetView) => ({ ...view, url: projectBudgetPath(view.projectId) });

export function registerProjectBudgetTools(server: McpServer, client: OrdiClient): void {
  server.tool('get_project_budget', 'A project\'s budget and how far it goes, in two parts: hours, and money (only with finance.read; the key is absent without it). '
    + 'Each part: budget (null: none set for it), which is what a person set plus the accepted change orders in changes, used and share, forecast at the end with its basis (estimates: what is left on open tasks; pace: the last four weeks up to the end date or the month\'s end), or missing with why there is no forecast; '
    + 'runsOut, the day it ends at the present pace when that is before the project ends; state ok, high (75% used), forecast_over or used_up. '
    + 'used money is billable hours at their own rates plus expenses in the budget\'s currency. Beside it and in no total: unratedHours, otherCurrencies, otherChanges (change orders accepted in another currency), and hours that are notBillable. '
    + 'Never add currencies together. costs and margin only with finance.read_costs. payrollHidden: the workspace has payroll among its expenses and the money here is counted without it, which needs finance.read_costs too; it does not say that this project has any.', {
    project: projectArg(),
  }, ({ project }) => wrap(async () => withUrl(await client.get<ProjectBudgetView>(apiPath`/projects/${await resolveProjectId(client, project)}/budget`))));

  server.tool('set_project_budget', 'Set or change a project\'s budget: money in one currency, hours, or both. What you leave out stays as it is; null removes that part, as long as the other one stays: remove_project_budget takes away the whole budget. '
    + 'Accepted change orders are added on top by ordi: give the amount and the hours without them. '
    + 'Needs project admin, and finance.read for the amount. Returns the budget as get_project_budget does.', {
    project: projectArg(),
    amount: z.number().positive().nullable().optional().describe('Before tax'),
    currency: z.string().length(3).optional().describe('ISO code such as EUR; needed with the first amount, kept when left out'),
    hours: z.number().positive().nullable().optional(),
    period: z.enum(PROJECT_BUDGET_PERIODS).optional().describe('total: the whole project (a new budget\'s default). month: each month, for a retainer. Applies to the parts given in this call, or to both when only the period is given'),
    rev: revArg(),
  }, ({ project, currency, ...change }) => wrap(async () => {
    const path = apiPath`/projects/${await resolveProjectId(client, project)}/budget`;
    // Taking the whole budget away asks for approval, and that is asked of the other tool.
    if ((change.amount === null || change.hours === null) && change.amount == null && change.hours == null) {
      const now = await client.get<ProjectBudgetView>(path);
      const stays = (change.amount === undefined && !!now.money) || (change.hours === undefined && now.hours.budget !== null);
      if (!stays) throw new Error('That would leave the project with no budget. To take it away use remove_project_budget.');
      // What stays has to be there still when this is saved.
      change.rev ??= now.rev ?? undefined;
    }
    return withUrl(await client.put<ProjectBudgetView>(path, { ...change, ...(currency ? { currency: currency.toUpperCase() } : {}) }));
  }));

  server.tool('remove_project_budget', 'Remove a project\'s budget, its money and its hours; to remove one of two use set_project_budget with null. Logged hours and expenses stay. Needs project admin.', {
    project: projectArg(),
    rev: revArg(),
  }, ({ project, rev }) => wrap(async () => client.del(apiPath`/projects/${await resolveProjectId(client, project)}/budget${queryOf({ rev })}`)));
}
