/**
 * Payment reminders for agents: what Settings → Finance does, with the same
 * permission (finance.settings).
 *
 * A rule that is on emails clients by itself. So under the confirm policy
 * every change waits for a person but one that turns a rule off, and it is
 * tied to the rule as it was read: approving it never turns on a day the
 * person did not see.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { reminderDay } from '@ordi/shared';
import type { OrdiClient } from './client';
import { wrap } from './format';
import { apiPath } from './paths';
import { proposeCall, type ConfirmPolicy } from './proposals';

interface Rule { id: string; offsetDays: number; active: boolean; updatedAt: string }

export function registerReminderTools(server: McpServer, client: OrdiClient, opts: { confirm?: ConfirmPolicy } = {}): void {
  const { confirm } = opts;
  const list = () => client.get<{ data: Rule[]; mailConfigured: boolean }>('/reminder-rules');
  const view = (r: Rule) => ({ id: r.id, when: reminderDay(r.offsetDays), days: r.offsetDays, active: r.active });

  server.tool('list_reminder_rules', 'When ordi emails clients a reminder to pay an open invoice, counted in days from its due date. With no active rule nobody is reminded. mailConfigured false means no reminder can go out.', {},
    () => wrap(async () => {
      const res = await list();
      return { mailConfigured: res.mailConfigured, rules: res.data.map(view) };
    }));

  server.tool('preview_payment_reminder', 'The reminder letter a client reads, in English and Ukrainian, for a made-up invoice: before (or on) the due date and after it. A client gets the language of their invoice.', {},
    () => wrap(() => client.get('/reminder-rules/preview')));

  server.tool('set_reminder_rule', 'Add a payment reminder rule, or change the one ruleId names. While it is on, ordi emails the client of every open invoice on that day by itself. A new rule also writes once about invoices already past its day that got no later reminder.', {
    ruleId: z.string().optional().describe('The rule to change (list_reminder_rules); left out, a new one is added'),
    days: z.number().int().min(-365).max(365).optional().describe('Days from the due date: -3 is three days before, 0 the due date, 7 a week after. Needed for a new rule'),
    active: z.boolean().optional().describe('false turns the rule off; a new rule is on'),
    expectedUpdatedAt: z.string().optional().describe('Leave out: ordi sets it when a change waits for approval'),
  }, ({ ruleId, days, active, expectedUpdatedAt }) => wrap(async () => {
    if (!ruleId && days === undefined) throw new Error('A new rule needs days, counted from the due date.');
    if (confirm && active !== false) {
      const change = { ...(ruleId ? { ruleId } : {}), ...(days !== undefined ? { days } : {}), ...(active !== undefined ? { active } : {}) };
      if (!ruleId) return proposeCall(confirm, { tool: 'set_reminder_rule', arguments: change });
      const rule = (await list()).data.find((r) => r.id === ruleId);
      if (!rule) throw new Error('Reminder rule not found. list_reminder_rules has those there are.');
      if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== rule.updatedAt) throw new Error('[conflict] The reminder rule changed since then. Read it again with list_reminder_rules and decide on what it is now.');
      return proposeCall(confirm, { tool: 'set_reminder_rule', arguments: { ...change, expectedUpdatedAt: rule.updatedAt }, target: ruleId });
    }
    const body = { ...(days !== undefined ? { offsetDays: days } : {}), ...(active !== undefined ? { active } : {}) };
    let id = ruleId;
    if (id) await client.patch(apiPath`/reminder-rules/${id}`, { ...body, ...(expectedUpdatedAt !== undefined ? { expectedUpdatedAt } : {}) });
    else id = (await client.post<{ id: string }>('/reminder-rules', body)).id;
    return view((await list()).data.find((r) => r.id === id)!);
  }));

  server.tool('delete_reminder_rule', 'Delete a payment reminder rule. To stop it for a while, turn it off with set_reminder_rule.', { ruleId: z.string() },
    ({ ruleId }) => wrap(() => client.del(apiPath`/reminder-rules/${ruleId}`)));
}
