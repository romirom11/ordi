/**
 * The CRM touch tools (content plan 2026-11-30-001, U7, R29), against a fake
 * API: link_content_to_lead links and unlinks by the publication's id,
 * list_lead_touches hands back compact rows and says when a brand is out of
 * sight, log_lead_reply posts the reply with its follow-up, and every one of
 * them says that a DM is never a publication.
 */
import { describe, it, expect } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MCP_TOOLS, mcpToolNeedsApproval } from '@ordi/shared';
import { buildServer } from './server';
import { OrdiClient } from './client';
import { DM_RULE, touchOut } from './content-crm';

const ITEM = '01JITEM0000000000000000001';
const LEAD = '01JLEAD0000000000000000001';
type Call = { method: string; path: string; body?: any };

function fake(routes: Record<string, (call: Call) => unknown>) {
  const api = new OrdiClient({ baseUrl: 'http://test', token: 't' });
  const calls: Call[] = [];
  const handle = (call: Call) => {
    calls.push(call);
    const key = `${call.method} ${call.path.split('?')[0]}`;
    if (routes[key]) return routes[key]!(call);
    throw new Error(`unexpected ${key}`);
  };
  api.get = async <T>(path: string): Promise<T> => handle({ method: 'GET', path }) as T;
  api.post = async <T>(path: string, body?: unknown): Promise<T> => handle({ method: 'POST', path, body }) as T;
  api.del = async <T>(path: string): Promise<T> => handle({ method: 'DELETE', path }) as T;
  return { api, calls };
}

async function connect(api: OrdiClient) {
  const server = buildServer(api);
  const client = new Client({ name: 'test', version: '0' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  await client.connect(ct);
  return client;
}

const body = (res: any) => JSON.parse(res.content[0].text);
const NAMES = ['link_content_to_lead', 'list_lead_touches', 'log_lead_reply'];

describe('the catalog', () => {
  it('lists the three tools with their titles and kinds; none waits for approval', async () => {
    const client = await connect(fake({}).api);
    const byName = new Map((await client.listTools()).tools.map((t) => [t.name, t]));
    expect(byName.get('link_content_to_lead')?.annotations).toMatchObject({ title: 'Link a comment or reply to a lead', readOnlyHint: false, destructiveHint: false });
    expect(byName.get('list_lead_touches')?.annotations).toMatchObject({ title: 'List a lead\'s social touches', readOnlyHint: true });
    expect(byName.get('log_lead_reply')?.annotations).toMatchObject({ title: 'Log a lead\'s reply', readOnlyHint: false, destructiveHint: false });
    for (const name of NAMES) {
      expect(MCP_TOOLS).toHaveProperty(name);
      expect(mcpToolNeedsApproval(name)).toBe(false);
    }
  });

  it('says in every touch tool that a DM is logged in the CRM, never as a publication', async () => {
    const client = await connect(fake({}).api);
    const desc = new Map((await client.listTools()).tools.map((t) => [t.name, t.description ?? '']));
    for (const name of NAMES) expect(desc.get(name), name).toContain(DM_RULE);
    expect(DM_RULE).toMatch(/log_lead_reply/);
    expect(DM_RULE).toMatch(/schedule_sales_activity or complete_sales_activity/);
    expect(DM_RULE).toMatch(/never with create_content/);
    expect(desc.get('link_content_to_lead')).toMatch(/Only a comment or a reply batch links/);
    expect(desc.get('link_content_to_lead')).toMatch(/mark_published completes it/);
  });
});

describe('link_content_to_lead', () => {
  it('links by the publication id to exactly one record, and answers with the touch', async () => {
    const { api, calls } = fake({
      [`POST /content/items/${ITEM}/crm-link`]: () => ({
        activityId: 'a1', status: 'planned', channel: 'x', dueAt: '2026-12-01T09:00:00.000Z',
        lead: { id: LEAD, title: 'Prospect' }, deal: null, company: { id: 'c1', name: 'Prospect Co' }, contact: null, version: 1,
      }),
    });
    const client = await connect(api);
    const res = await client.callTool({ name: 'link_content_to_lead', arguments: { id: ITEM, leadId: LEAD, version: 4 } });
    expect(body(res)).toMatchObject({ linked: ITEM, activityId: 'a1', status: 'planned', lead: { id: LEAD } });
    expect(calls).toEqual([{ method: 'POST', path: `/content/items/${ITEM}/crm-link`, body: { leadId: LEAD, version: 4 } }]);

    const two = await client.callTool({ name: 'link_content_to_lead', arguments: { id: ITEM, leadId: LEAD, companyId: 'c1' } });
    expect(two.isError).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it('unlinks with unlink: true, and takes nothing but the id then', async () => {
    const { api, calls } = fake({ [`DELETE /content/items/${ITEM}/crm-link`]: () => ({ ok: true, activityId: 'a1', status: 'cancelled' }) });
    const client = await connect(api);
    expect(body(await client.callTool({ name: 'link_content_to_lead', arguments: { id: ITEM, unlink: true } }))).toMatchObject({ status: 'cancelled' });
    expect((await client.callTool({ name: 'link_content_to_lead', arguments: { id: ITEM, unlink: true, leadId: LEAD } })).isError).toBe(true);
    expect(calls.map((c) => c.method)).toEqual(['DELETE']);
  });
});

describe('list_lead_touches', () => {
  it('reads one record\'s touches as compact rows, a hidden one as channel, date and status', async () => {
    const touches = [
      {
        id: 'a1', type: 'social_comment', status: 'completed', channel: 'x', dueAt: '2026-12-01T09:00:00.000Z', completedAt: '2026-12-01T09:05:00.000Z',
        hidden: false, leadId: LEAD, dealId: null, contactId: null, subject: 'Topic', context: 'https://x.com/t/1', outcome: 'https://x.com/s/2',
        publication: { id: ITEM, type: 'comment', status: 'published', topic: 'Topic', targetUrl: 'https://x.com/t/1', publishedUrl: 'https://x.com/s/2', brand: { name: 'Solovei' }, account: { handle: '@solovei', network: { kind: 'x' } } },
      },
      { id: 'a2', type: 'social_comment', status: 'planned', channel: 'linkedin', dueAt: '2026-12-02T09:00:00.000Z', completedAt: null, hidden: true, publication: null, leadId: LEAD, dealId: null, contactId: null, subject: null, context: null, outcome: null },
      { id: 'a3', type: 'reply', status: 'completed', channel: 'linkedin', dueAt: '2026-11-29T15:00:00.000Z', completedAt: '2026-11-29T15:00:00.000Z', hidden: false, publication: null, leadId: LEAD, dealId: null, contactId: null, subject: 'Thanks', context: 'Thanks, send it', outcome: 'https://linkedin.com/r/3' },
    ];
    const { api, calls } = fake({ 'GET /sales-touches': () => ({ data: touches }) });
    const client = await connect(api);
    const out = body(await client.callTool({ name: 'list_lead_touches', arguments: { leadId: LEAD } }));
    expect(calls[0]!.path).toBe(`/sales-touches?leadId=${LEAD}`);
    expect(out.touches[0]).toMatchObject({ kind: 'publication', when: '2026-12-01T09:05:00.000Z', publication: { id: ITEM, topic: 'Topic', account: '@solovei', publishedUrl: 'https://x.com/s/2' } });
    expect(out.touches[1]).toMatchObject({ kind: 'publication', status: 'planned', channel: 'linkedin' });
    expect(out.touches[1].hidden).toMatch(/cannot open/);
    expect(out.touches[1]).not.toHaveProperty('publication');
    expect(out.touches[2]).toMatchObject({ kind: 'reply', text: 'Thanks, send it', permalink: 'https://linkedin.com/r/3' });
    // Only an ordi page is a `url`: the reply's external link is its permalink.
    expect(out.touches[2]).not.toHaveProperty('url');
    expect(out.touches[0].publication.url).toBe(`/content?item=${ITEM}`);
    expect((await client.callTool({ name: 'list_lead_touches', arguments: {} })).isError).toBe(true);
  });

  it('keeps a hidden touch free of anything but its channel, date and status', () => {
    const out = touchOut({ id: 'a', type: 'social_comment', status: 'planned', channel: 'x', dueAt: 'd', completedAt: null, hidden: true, publication: null, subject: null, context: null });
    expect(Object.keys(out).sort()).toEqual(['activityId', 'channel', 'contactId', 'dealId', 'hidden', 'kind', 'leadId', 'status', 'when']);
  });
});

describe('log_lead_reply', () => {
  it('posts the reply and its follow-up to the lead', async () => {
    const { api, calls } = fake({ [`POST /leads/${LEAD}/replies`]: () => ({ activityId: 'r1', followUpActivityId: 'f1' }) });
    const client = await connect(api);
    const res = await client.callTool({ name: 'log_lead_reply', arguments: {
      leadId: LEAD, channel: 'linkedin', text: 'DM: send the deck', followUp: { dueAt: '2026-12-01T09:00:00.000Z', subject: 'Send the deck' },
    } });
    expect(body(res)).toEqual({ activityId: 'r1', followUpActivityId: 'f1' });
    expect(calls[0]).toEqual({ method: 'POST', path: `/leads/${LEAD}/replies`, body: { channel: 'linkedin', text: 'DM: send the deck', followUp: { dueAt: '2026-12-01T09:00:00.000Z', subject: 'Send the deck' } } });
  });
});
