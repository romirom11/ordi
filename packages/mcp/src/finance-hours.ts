/** Billing hours for agents: the preview, rates for one person, and pricing the hours logged without a rate. Same endpoints and permissions as the screens. */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { OrdiClient } from './client';
import { wrap } from './format';
import { apiPath, queryOf } from './paths';
import { resolveProjectId } from './tasks';

interface Rate { id: string; userId: string | null; userName?: string | null; hourlyRate: string; currency: string }

const projectArg = () => z.string().describe('Project key (e.g. CONTENT) or id');

export function registerFinanceHoursTools(server: McpServer, client: OrdiClient): void {
  server.tool('preview_invoice_from_time', 'What create_invoice_from_time would make, without creating anything: the exact lines, hours and total, one invoice per currency. '
    + 'Also lists the client\'s projects with unbilled hours in the period, and the hours that have no rate.', {
    companyId: z.string(),
    from: z.string().describe('YYYY-MM-DD'),
    to: z.string().describe('YYYY-MM-DD, included'),
    projectIds: z.array(z.string()).optional().describe('Leave out for every project of the client you can open'),
    grouping: z.enum(['task', 'user', 'single']).optional().describe('One line per task (the default), per person, or a single line'),
    currency: z.string().length(3).optional().describe('Only the invoice in this currency, e.g. EUR'),
    includeUnrated: z.boolean().optional().describe('Also put hours that have no rate on the invoice, at 0'),
  }, ({ projectIds, ...sel }) => wrap(() => client.get(apiPath`/invoices/from-time/preview${queryOf({ ...sel, projectIds: projectIds?.join(',') })}`)));

  server.tool('set_person_rate', 'Set the hourly rate of one person on a project, or remove it with hourlyRate null, so that the project\'s default applies again. '
    + 'It applies to time logged from now on. Needs project admin.', {
    project: projectArg(),
    userId: z.string().describe('From list_users'),
    hourlyRate: z.number().min(0).nullable().describe('Amount per hour; null removes the person\'s own rate'),
    currency: z.string().length(3).optional().describe('ISO code such as USD. Left out: the one the rate has, or for a new rate the client\'s'),
  }, ({ project, userId, hourlyRate, currency }) => wrap(async () => {
    const projectId = await resolveProjectId(client, project);
    const own = async () => (await client.get<{ data: Rate[] }>(apiPath`/time/rates?projectId=${projectId}`)).data.find((r) => r.userId === userId);
    if (hourlyRate === null) {
      const rate = await own();
      if (rate) await client.del(apiPath`/time/rates/${rate.id}`);
      return { projectId, userId, rate: null };
    }
    await client.post('/time/rates', { projectId, userId, hourlyRate: Math.round(hourlyRate * 100) / 100, ...(currency ? { currency: currency.toUpperCase() } : {}) });
    const saved = await own();
    return { projectId, userId, rate: saved ? { hourlyRate: Number(saved.hourlyRate), currency: saved.currency } : null };
  }));

  server.tool('apply_rate_to_unbilled_time', 'Give the project\'s unbilled hours that have no rate the rates it has now: the person\'s own, else the default. '
    + 'Hours that are billed or already have a rate stay as they are. It cannot be undone, so confirm the rates with the person first. Needs project admin.', { project: projectArg() },
  ({ project }) => wrap(async () => client.post('/time/rates/apply', { projectId: await resolveProjectId(client, project) })));

  server.tool('list_projects_without_rate', 'Client projects that have no hourly rate at all, with the unbilled hours waiting for one', {},
    () => wrap(async () => ({ projects: (await client.get<{ data: unknown[] }>('/time/rates/missing')).data })));
}
