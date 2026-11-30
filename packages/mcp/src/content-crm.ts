/**
 * CRM touches over MCP (content plan 2026-11-30-001, U7, R29):
 * link_content_to_lead, list_lead_touches and log_lead_reply.
 *
 * A public comment or reply from the content plan is linked to the lead it
 * answers, and shows on the lead as a sales activity: planned until the
 * publication is marked published, then completed with the live link. A
 * lead's reply is logged as it arrives, with the follow-up it calls for.
 *
 * A DM is never a publication: it is private and one-to-one, so it is
 * logged on the lead with log_lead_reply (what they wrote) or with the
 * sales-activity tools (what we send), never with create_content. Every
 * description here says so, since it is the mistake an agent working both
 * the content plan and the CRM is likely to make.
 *
 * link_content_to_lead and list_lead_touches carry a publication's topic and
 * links, so the API keeps their calls out of the run log
 * (apps/api/src/domains/agents/private-tools.ts).
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { SALES_ACTIVITY_TYPES, contentItemPath } from '@ordi/shared';
import type { OrdiClient } from './client';
import { wrap } from './format';
import { apiPath, queryOf } from './paths';

type Row = Record<string, any>;

/** Said by every tool here: where a DM goes. */
export const DM_RULE = 'A DM is never a publication: log a lead\'s DM with log_lead_reply, and a DM you send with schedule_sales_activity or complete_sales_activity (channel = the network), never with create_content.';

/** One touch, compact: what, where, when, its status and link. */
export function touchOut(t: Row) {
  const p = t.publication as Row | null;
  return {
    activityId: t.id,
    kind: t.type === 'reply' ? 'reply' : 'publication',
    status: t.status,
    channel: t.channel,
    when: t.completedAt ?? t.dueAt,
    ...(t.hidden ? { hidden: 'a publication of a brand you cannot open: only its channel, date and status are shown' } : {}),
    ...(p ? {
      publication: {
        id: p.id, url: contentItemPath(String(p.id)), type: p.type, status: p.status, topic: p.topic, brand: p.brand?.name,
        account: p.account?.handle, targetUrl: p.targetUrl, publishedUrl: p.publishedUrl,
      },
    } : {}),
    ...(t.type === 'reply' ? { text: t.context, permalink: t.outcome } : {}),
    leadId: t.leadId, dealId: t.dealId, contactId: t.contactId,
  };
}

function exactlyOne(args: { leadId?: string; contactId?: string; companyId?: string }): void {
  const n = [args.leadId, args.contactId, args.companyId].filter((v) => v && v.trim()).length;
  if (n !== 1) throw new Error('Give exactly one of leadId, contactId or companyId.');
}

export function registerContentCrmTools(server: McpServer, client: OrdiClient): void {
  server.tool('link_content_to_lead', 'Link a comment or reply batch from the content plan to the lead it answers, so the lead\'s card shows it as a social touch. Give exactly one of leadId, contactId or companyId; a contact or company is linked through its open lead (or its open deal when it has no open lead), so create the lead first with create_lead when there is none. '
    + 'Only a comment or a reply batch links: a public answer under someone\'s post. The touch is planned until the publication is marked published, and mark_published completes it with the live link by itself. One publication links to one lead: unlink: true takes the link off (a planned touch is cancelled; a completed one stays in the lead\'s history). '
    + DM_RULE, {
    id: z.string().describe('The publication\'s id (a comment or reply batch)'),
    leadId: z.string().optional().describe('The lead it answers'),
    contactId: z.string().optional().describe('Or the contact: linked through their open lead'),
    companyId: z.string().optional().describe('Or the company: linked through its open lead or deal'),
    version: z.number().int().optional().describe('The publication\'s version from get_content: refused if it changed since'),
    unlink: z.boolean().optional().describe('true to take the link off instead'),
  }, ({ id, leadId, contactId, companyId, version, unlink }) => wrap(async () => {
    if (unlink) {
      if (leadId || contactId || companyId) throw new Error('unlink takes only the publication id.');
      return client.del<Row>(apiPath`/content/items/${id}/crm-link`);
    }
    exactlyOne({ leadId, contactId, companyId });
    const link = await client.post<Row>(apiPath`/content/items/${id}/crm-link`, { leadId, contactId, companyId, version });
    return {
      linked: id, activityId: link.activityId, status: link.status, channel: link.channel, dueAt: link.dueAt,
      lead: link.lead, deal: link.deal, company: link.company, contact: link.contact,
    };
  }));

  server.tool('list_lead_touches', 'List the social touches of a lead, contact or company, newest first: comments and replies from the content plan linked to them (what, where, when, status, link), and the replies they sent back, DMs included. '
    + 'A touch of a brand you cannot open shows only its channel, date and status. ' + DM_RULE, {
    leadId: z.string().optional(),
    contactId: z.string().optional(),
    companyId: z.string().optional(),
    limit: z.number().int().min(1).max(200).optional().describe('Defaults to 100'),
  }, ({ leadId, contactId, companyId, limit }) => wrap(async () => {
    exactlyOne({ leadId, contactId, companyId });
    const res = await client.get<{ data: Row[] }>(apiPath`/sales-touches${queryOf({ leadId, contactId, companyId, limit })}`);
    return { touches: res.data.map(touchOut) };
  }));

  server.tool('log_lead_reply', 'Log what a lead wrote back – a reply under a post, a DM, an email – as a completed reply on the lead, and optionally plan the follow-up it calls for in the same call. channel is where it came: linkedin, x, email… '
    + DM_RULE, {
    leadId: z.string(),
    channel: z.string().min(1).describe('Where the reply came: linkedin, x, email, telegram…'),
    text: z.string().min(1).describe('What they wrote, as they wrote it'),
    url: z.string().url().optional().describe('A link to the reply or the conversation'),
    receivedAt: z.string().optional().describe('ISO date-time it arrived; defaults to now'),
    contactId: z.string().optional().describe('Who replied, when not the lead\'s contact'),
    followUp: z.object({
      dueAt: z.string().describe('ISO date-time'),
      subject: z.string().optional().describe('What to do, e.g. "Send the deck"'),
      type: z.enum(SALES_ACTIVITY_TYPES).optional().describe('Defaults to follow_up'),
    }).optional().describe('The next step the reply calls for'),
  }, ({ leadId, ...body }) => wrap(() => client.post(apiPath`/leads/${leadId}/replies`, body)));
}
