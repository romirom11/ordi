/**
 * The tool catalog itself: the list tools exist (an agent can obtain ids
 * without already having them), responses are compacted, and secrets like
 * portalToken never reach the model's context.
 */
import { describe, it, expect } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildServer, decodeEntities, scrub, textToDoc } from './server';
import { OrdiClient } from './client';

function fakeApi(
  routes: Record<string, unknown>,
  posts: Array<{ path: string; body: unknown }> = [],
  patches: Array<{ path: string; body: unknown }> = [],
): OrdiClient {
  const client = new OrdiClient({ baseUrl: 'http://test', token: 't' });
  client.get = async <T>(path: string): Promise<T> => {
    const key = Object.keys(routes).find((r) => path.startsWith(r));
    if (!key) throw new Error(`unexpected GET ${path}`);
    return routes[key] as T;
  };
  client.post = async <T>(path: string, body?: unknown): Promise<T> => {
    posts.push({ path, body });
    return { id: 'new-id' } as T;
  };
  client.patch = async <T>(path: string, body?: unknown): Promise<T> => {
    patches.push({ path, body });
    return { id: 'updated-id' } as T;
  };
  return client;
}

async function connect(api: OrdiClient) {
  const server = buildServer(api);
  const client = new Client({ name: 'test', version: '0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

const FULL_PROJECT_ROW = {
  id: 'p1', key: 'SOL', name: 'Solovei', status: 'active', priority: 'none',
  companyId: null, leadId: null, startDate: null, targetDate: null,
  templateSourceId: null, settings: { estimateUnit: 'hours' }, links: [],
  version: 3, deletedAt: null, createdAt: 'x', updatedAt: 'x',
};

const FULL_COMPANY_ROW = {
  id: 'c1', name: 'Kdnx', domain: null, status: 'client', ownerId: null,
  defaultCurrency: 'USD', paymentTermsDays: 14,
  portalToken: 'super-secret', portalEnabled: true, version: 1, deletedAt: null,
};

describe('scrub', () => {
  it('drops lock counters, soft-delete markers and secrets at any depth', () => {
    const out = scrub({ a: [{ version: 1, portalToken: 's', keep: { deletedAt: null, ok: 1 } }] }) as any;
    expect(out.a[0]).toEqual({ keep: { ok: 1 } });
  });

  it('leaves primitives and meaningful nulls alone', () => {
    expect(scrub({ companyId: null, n: 0, s: '' })).toEqual({ companyId: null, n: 0, s: '' });
  });
});

describe('tool catalog', () => {
  it('exposes list_projects and list_companies', async () => {
    const client = await connect(fakeApi({}));
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain('list_projects');
    expect(names).toContain('list_companies');
    expect(names).toContain('search');
  });

  it('list_projects returns compact rows and passes filters through', async () => {
    let requested = '';
    const api = fakeApi({ '/projects': { data: [FULL_PROJECT_ROW] } });
    const inner = api.get.bind(api);
    api.get = async <T>(path: string): Promise<T> => { requested = path; return inner<T>(path); };

    const client = await connect(api);
    const res = await client.callTool({ name: 'list_projects', arguments: { status: 'active' } });
    expect(requested).toBe('/projects?status=active');
    const body = JSON.parse((res.content as any)[0].text);
    expect(body.data).toEqual([{
      id: 'p1', key: 'SOL', name: 'Solovei', status: 'active', priority: 'none',
      companyId: null, leadId: null, startDate: null, targetDate: null, customFields: {},
    }]);
  });

  it('the portal tools read, change and renew, and give back the url to send to the client', async () => {
    const requests: string[] = [];
    const answer: any = { portalToken: 'super-secret', portalEnabled: true, url: 'https://ordi.test/portal/abc', sections: ['invoices'] };
    const api = fakeApi({ '/companies/c1/portal/preview': { company: 'Kdnx' }, '/companies/c1/portal': answer, '/projects': { data: [{ id: 'p1', key: 'WEB', name: 'Website' }], nextCursor: null } });
    api.patch = async (path: string, body?: unknown): Promise<any> => { requests.push(`PATCH ${path} ${JSON.stringify(body)}`); return answer; };
    api.post = async (path: string, body?: unknown): Promise<any> => { requests.push(`POST ${path} ${JSON.stringify(body)}`); return answer; };
    const call = async (client: Client, name: string, args: Record<string, unknown>) => {
      const text = ((await client.callTool({ name, arguments: { companyId: 'c1', ...args } })).content as any)[0].text as string;
      expect(text).not.toContain('super-secret');
      return JSON.parse(text);
    };
    const client = await connect(api);
    const seen = { portalEnabled: true, url: answer.url, sections: ['invoices'], settings: '/companies/c1' };
    expect(await call(client, 'set_client_portal', { enabled: true })).toEqual(seen);
    expect(await call(client, 'set_client_portal', { sections: ['status'], projects: ['WEB'], endsOn: '2027-03-01' })).toEqual(seen);
    expect(await call(client, 'renew_client_portal_link', {})).toEqual(seen);
    expect(await call(client, 'get_client_portal', { preview: true })).toEqual({ ...seen, preview: { company: 'Kdnx' } });
    expect(requests).toEqual([
      'PATCH /companies/c1/portal {"enabled":true}',
      'PATCH /companies/c1/portal {"sections":["status"],"endsOn":"2027-03-01","projectIds":["p1"]}',
      'POST /companies/c1/portal {}',
    ]);

    // The page can lead to a link that approves posts, which a run under approval must not hold.
    const asking = buildServer(api, { confirm: { propose: async () => ({ proposalId: 'x', waitingOn: null }) } });
    const careful = new Client({ name: 'test', version: '0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await asking.connect(b);
    await careful.connect(a);
    for (const [name, args] of [['get_client_portal', {}], ['set_client_portal', { enabled: true }]] as const) {
      const said = await call(careful, name, args);
      expect(said.url, name).toBeUndefined();
      expect(said.note, name).toContain('copies it in ordi');
    }
  });

  it('the portal tools say which links stay open, and whether the client reads the note', async () => {
    const view = { shown: true, note: { text: 'Hello', at: '2026-12-24T10:00:00Z' }, noteShown: false, canWrite: false, settingsOf: 'c1' };
    const client = await connect(fakeApi({ '/projects/p1/client-note': view, '/projects': { data: [{ id: 'p1', key: 'WEB', name: 'Website' }], nextCursor: null } }));
    const { tools } = await client.listTools();
    for (const name of ['set_client_portal', 'renew_client_portal_link']) {
      expect(tools.find((x) => x.name === name)!.description, name).toMatch(/post approvals keep working\. An approval link is ended with revoke_review_link/);
    }
    const said = JSON.parse(((await client.callTool({ name: 'get_client_note', arguments: { project: 'WEB' } })).content as any)[0].text);
    expect(said).toEqual({ shownToClient: true, note: view.note, noteShownToClient: false, canWrite: false });
  });

  it('list_companies never leaks the portal token', async () => {
    const client = await connect(fakeApi({ '/companies': { data: [FULL_COMPANY_ROW], nextCursor: null } }));
    const res = await client.callTool({ name: 'list_companies', arguments: {} });
    const raw = (res.content as any)[0].text as string;
    expect(raw).not.toContain('super-secret');
    expect(raw).not.toContain('portalToken');
    const body = JSON.parse(raw);
    expect(body.data[0]).toMatchObject({ id: 'c1', name: 'Kdnx', status: 'client' });
  });
});

describe('CRM create/list tools', () => {
  it('exposes the full CRM surface: list and create for companies, contacts, deals', async () => {
    const client = await connect(fakeApi({}));
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const n of ['list_contacts', 'list_deals', 'list_deal_stages', 'create_company', 'create_contact', 'create_deal']) {
      expect(names).toContain(n);
    }
  });

  it('list_deals compacts rows and filters by company and project', async () => {
    const api = fakeApi({ '/deals': { data: [{
      id: 'd1', title: 'Retainer', companyId: 'c1', projectId: 'p1', stageId: 's1', amount: '5000', currency: 'USD',
      expectedCloseDate: null, ownerId: null, customFields: { secretish: 1 }, version: 2, deletedAt: null,
      createdBy: 'u1', createdAt: 'x', updatedAt: 'x',
    }] } });
    let requested = '';
    const inner = api.get.bind(api);
    api.get = async <T>(path: string): Promise<T> => { requested = path; return inner<T>(path); };

    const client = await connect(api);
    const res = await client.callTool({ name: 'list_deals', arguments: { companyId: 'c1', projectId: 'p1' } });
    expect(requested).toBe('/deals?companyId=c1&projectId=p1');
    const body = JSON.parse((res.content as any)[0].text);
    // customFields ride along: an agent that wrote one has to be able to read it
    // back without moving the deal to see it.
    expect(body.data).toEqual([{
      id: 'd1', title: 'Retainer', companyId: 'c1', projectId: 'p1', stageId: 's1', amount: '5000', currency: 'USD',
      expectedCloseDate: null, ownerId: null, lostReason: undefined, customFields: { secretish: 1 },
    }]);
  });

  it('create_deal passes projectId through to the API', async () => {
    const posts: Array<{ path: string; body: unknown }> = [];
    const client = await connect(fakeApi({}, posts));
    await client.callTool({ name: 'create_deal', arguments: { companyId: 'c1', title: 'SaaS lead', stageId: 's1', projectId: 'p1' } });
    expect(posts).toEqual([{ path: '/deals', body: { companyId: 'c1', title: 'SaaS lead', stageId: 's1', projectId: 'p1' } }]);
  });

  it('list_deal_stages returns id + won/lost flags for stage discovery', async () => {
    const client = await connect(fakeApi({ '/deal-stages': { data: [
      { id: 's1', name: 'Qualified', position: 0, probability: 30, isWon: false, isLost: false, createdAt: 'x' },
    ] } }));
    const res = await client.callTool({ name: 'list_deal_stages', arguments: {} });
    const body = JSON.parse((res.content as any)[0].text);
    expect(body.data).toEqual([{ id: 's1', name: 'Qualified', position: 0, probability: 30, isWon: false, isLost: false }]);
  });

  it('create_company / create_contact / create_deal POST to the CRM endpoints', async () => {
    const posts: Array<{ path: string; body: unknown }> = [];
    const client = await connect(fakeApi({}, posts));

    await client.callTool({ name: 'create_company', arguments: { name: 'Acme', status: 'lead' } });
    await client.callTool({ name: 'create_contact', arguments: { companyId: 'c1', firstName: 'Ada', email: 'ada@acme.io' } });
    await client.callTool({ name: 'create_deal', arguments: { companyId: 'c1', title: 'Website', stageId: 's1', amount: 5000 } });

    expect(posts).toEqual([
      { path: '/companies', body: { name: 'Acme', status: 'lead' } },
      { path: '/contacts', body: { companyId: 'c1', firstName: 'Ada', email: 'ada@acme.io' } },
      { path: '/deals', body: { companyId: 'c1', title: 'Website', stageId: 's1', amount: 5000 } },
    ]);
  });

  it('create_company rejects an unknown status before it reaches the API', async () => {
    const posts: Array<{ path: string; body: unknown }> = [];
    const client = await connect(fakeApi({}, posts));
    const res = await client.callTool({ name: 'create_company', arguments: { name: 'Acme', status: 'vip' } });
    expect(res.isError).toBe(true);
    expect(posts).toEqual([]);
  });
});

describe('sales workspace tools', () => {
  it('exposes lead, work, activity and conversion capabilities', async () => {
    const client = await connect(fakeApi({}));
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    for (const name of [
      'list_leads', 'get_lead', 'get_sales_work', 'list_sales_activities',
      'create_lead', 'update_lead', 'schedule_sales_activity',
      'update_sales_activity', 'complete_sales_activity', 'cancel_sales_activity', 'convert_lead',
      'list_sales_playbooks', 'save_sales_message_template', 'save_sales_sequence', 'manage_sales_sequence',
    ]) expect(names).toContain(name);
  });

  it('lists compact leads with filters', async () => {
    let requested = '';
    const api = fakeApi({ '/leads?status=ready&companyId=c1': { data: [{
      id: 'l1', companyId: 'c1', companyName: 'Acme', title: 'Workflow pilot',
      product: 'AI pilot', status: 'ready', score: 92, painSignal: 'Manual reporting',
      version: 2,
    }] } });
    const inner = api.get.bind(api);
    api.get = async <T>(path: string): Promise<T> => { requested = path; return inner<T>(path); };
    const client = await connect(api);
    const result = await client.callTool({ name: 'list_leads', arguments: { status: 'ready', companyId: 'c1' } });
    expect(requested).toBe('/leads?status=ready&companyId=c1');
    const body = JSON.parse((result.content as any)[0].text);
    expect(body.data[0]).toMatchObject({ id: 'l1', companyName: 'Acme', score: 92, painSignal: 'Manual reporting' });
  });

  it('schedules, completes and converts through the API contracts', async () => {
    const posts: Array<{ path: string; body: unknown }> = [];
    const client = await connect(fakeApi({}, posts));
    await client.callTool({ name: 'schedule_sales_activity', arguments: {
      leadId: 'l1', type: 'outreach', dueAt: '2026-07-29T09:00:00Z', channel: 'linkedin',
    } });
    await client.callTool({ name: 'complete_sales_activity', arguments: {
      activityId: 'a1', outcome: 'Replied', leadStatus: 'engaged',
    } });
    await client.callTool({ name: 'convert_lead', arguments: { leadId: 'l1', stageId: 'qualified' } });
    expect(posts).toEqual([
      { path: '/sales-activities', body: { leadId: 'l1', type: 'outreach', dueAt: '2026-07-29T09:00:00Z', channel: 'linkedin' } },
      { path: '/sales-activities/a1/complete', body: { outcome: 'Replied', leadStatus: 'engaged' } },
      { path: '/leads/l1/convert', body: { stageId: 'qualified' } },
    ]);
  });

  it('edits and cancels planned activities through the API contracts', async () => {
    const posts: Array<{ path: string; body: unknown }> = [];
    const patches: Array<{ path: string; body: unknown }> = [];
    const client = await connect(fakeApi({}, posts, patches));
    await client.callTool({
      name: 'update_sales_activity',
      arguments: {
        activityId: 'a1',
        type: 'meeting',
        dueAt: '2026-07-30T10:00:00Z',
        subject: 'Discovery call',
      },
    });
    await client.callTool({
      name: 'cancel_sales_activity',
      arguments: { activityId: 'a2' },
    });

    expect(patches).toEqual([{
      path: '/sales-activities/a1',
      body: {
        type: 'meeting',
        dueAt: '2026-07-30T10:00:00Z',
        subject: 'Discovery call',
      },
    }]);
    expect(posts).toEqual([{
      path: '/sales-activities/a2/cancel',
      body: {},
    }]);
  });

  it('manages sales playbooks and sequence enrollments through compact tools', async () => {
    const posts: Array<{ path: string; body: unknown }> = [];
    const patches: Array<{ path: string; body: unknown }> = [];
    const client = await connect(fakeApi({
      '/sales-message-templates': { data: [{ id: 'tm1', name: 'Opener' }] },
      '/sales-sequences': { data: [{ id: 'sq1', name: 'Outbound' }] },
    }, posts, patches));

    const listed = await client.callTool({ name: 'list_sales_playbooks', arguments: {} });
    const listBody = JSON.parse((listed.content as any)[0].text);
    expect(listBody.templates.data[0].id).toBe('tm1');
    expect(listBody.sequences.data[0].id).toBe('sq1');

    await client.callTool({
      name: 'save_sales_message_template',
      arguments: {
        name: 'Opener',
        activityType: 'outreach',
        channel: 'linkedin',
        body: 'Hi {{contactFirstName}}',
      },
    });
    await client.callTool({
      name: 'save_sales_sequence',
      arguments: {
        name: 'Outbound',
        steps: [{ templateId: 'tm1', delayDays: 0 }],
      },
    });
    await client.callTool({
      name: 'manage_sales_sequence',
      arguments: { action: 'enroll', sequenceId: 'sq1', leadId: 'l1' },
    });
    await client.callTool({
      name: 'manage_sales_sequence',
      arguments: { action: 'stop', enrollmentId: 'en1' },
    });

    expect(posts).toEqual([
      {
        path: '/sales-message-templates',
        body: {
          name: 'Opener',
          activityType: 'outreach',
          channel: 'linkedin',
          body: 'Hi {{contactFirstName}}',
        },
      },
      {
        path: '/sales-sequences',
        body: {
          name: 'Outbound',
          steps: [{ templateId: 'tm1', delayDays: 0 }],
        },
      },
      {
        path: '/sales-sequences/sq1/enroll',
        body: { leadId: 'l1' },
      },
      {
        path: '/sales-sequence-enrollments/en1/stop',
        body: {},
      },
    ]);
    expect(patches).toEqual([]);
  });

  it('no longer exposes the research import tools', async () => {
    const client = await connect(fakeApi({}));
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names).not.toContain('preview_research_import');
    expect(names).not.toContain('import_research');
  });

  it('requires exactly one activity parent before calling the API', async () => {
    const posts: Array<{ path: string; body: unknown }> = [];
    const client = await connect(fakeApi({}, posts));
    const result = await client.callTool({ name: 'schedule_sales_activity', arguments: {
      leadId: 'l1', dealId: 'd1', type: 'follow_up', dueAt: '2026-07-29T09:00:00Z',
    } });
    expect(result.isError).toBe(true);
    expect(posts).toHaveLength(0);
  });

  it('does not let an agent mark a lead converted without creating a deal', async () => {
    const posts: Array<{ path: string; body: unknown }> = [];
    const client = await connect(fakeApi({}, posts));
    const result = await client.callTool({
      name: 'update_lead',
      arguments: { leadId: 'l1', status: 'converted' },
    });
    expect(result.isError).toBe(true);
    const terminalFollowUp = await client.callTool({
      name: 'complete_sales_activity',
      arguments: {
        activityId: 'a1',
        leadStatus: 'disqualified',
        nextActivity: { type: 'follow_up', dueAt: '2026-07-29T09:00:00Z' },
      },
    });
    expect(terminalFollowUp.isError).toBe(true);
    expect(posts).toHaveLength(0);
  });

  it('requires a valid independent return date for nurture', async () => {
    const posts: Array<{ path: string; body: unknown }> = [];
    const client = await connect(fakeApi({}, posts));
    const missingDate = await client.callTool({
      name: 'complete_sales_activity',
      arguments: { activityId: 'a1', leadStatus: 'nurture' },
    });
    const invalidDate = await client.callTool({
      name: 'update_lead',
      arguments: { leadId: 'l1', nurtureUntil: 'next quarter' },
    });
    const conflictingFollowUp = await client.callTool({
      name: 'complete_sales_activity',
      arguments: {
        activityId: 'a1',
        leadStatus: 'nurture',
        nurtureUntil: '2026-08-27',
        nextActivity: { type: 'follow_up', dueAt: '2026-08-27T09:00:00Z' },
      },
    });
    expect(missingDate.isError).toBe(true);
    expect(invalidDate.isError).toBe(true);
    expect(conflictingFollowUp.isError).toBe(true);
    expect(posts).toHaveLength(0);
  });

  // suggestedChannel & co. used to be missing from the tool schema, so the SDK
  // silently stripped them and the "update" saved nothing.
  it('update_lead forwards the research fields and customFields', async () => {
    const patches: Array<{ path: string; body: unknown }> = [];
    const client = await connect(fakeApi({}, [], patches));
    await client.callTool({ name: 'update_lead', arguments: {
      leadId: 'l1', suggestedChannel: 'LinkedIn DM', sourceTitle: 'HN thread',
      sourceType: 'forum', signalDate: '2026-08-01',
      sourceCheckedAt: '2026-08-01T10:00:00Z', customFields: { region: 'EU' },
    } });
    expect(patches).toEqual([{
      path: '/leads/l1',
      body: {
        suggestedChannel: 'LinkedIn DM', sourceTitle: 'HN thread',
        sourceType: 'forum', signalDate: '2026-08-01',
        sourceCheckedAt: '2026-08-01T10:00:00Z', customFields: { region: 'EU' },
      },
    }]);
  });

  it('create_lead forwards the research fields and customFields', async () => {
    const posts: Array<{ path: string; body: unknown }> = [];
    const client = await connect(fakeApi({}, posts));
    await client.callTool({ name: 'create_lead', arguments: {
      companyId: 'c1', title: 'Workflow pilot',
      suggestedChannel: 'Email', sourceTitle: 'Press release', signalDate: '2026-07-30',
      customFields: { region: 'EU' },
    } });
    expect(posts).toEqual([{
      path: '/leads',
      body: {
        companyId: 'c1', title: 'Workflow pilot',
        suggestedChannel: 'Email', sourceTitle: 'Press release', signalDate: '2026-07-30',
        customFields: { region: 'EU' },
      },
    }]);
  });
});

describe('custom field tools', () => {
  it('exposes list_custom_fields and create_custom_field', async () => {
    const client = await connect(fakeApi({}));
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain('list_custom_fields');
    expect(names).toContain('create_custom_field');
  });

  it('list_custom_fields compacts definitions and filters by entity', async () => {
    let requested = '';
    const api = fakeApi({ '/custom-fields': { data: [{
      id: 'f1', entityType: 'companies', key: 'nps', label: 'NPS', type: 'number',
      options: [], required: false, position: 0, showInList: true, isSortable: false,
      indexed: false, deprecated: false, createdAt: 'x', updatedAt: 'x',
    }] } });
    const inner = api.get.bind(api);
    api.get = async <T>(path: string): Promise<T> => { requested = path; return inner<T>(path); };

    const client = await connect(api);
    const res = await client.callTool({ name: 'list_custom_fields', arguments: { entityType: 'companies' } });
    expect(requested).toBe('/custom-fields?entityType=companies');
    const body = JSON.parse((res.content as any)[0].text);
    expect(body.data).toEqual([{
      id: 'f1', entityType: 'companies', key: 'nps', label: 'NPS', type: 'number',
      options: [], required: false, deprecated: false,
    }]);
  });

  it('create_custom_field POSTs the definition; unknown entity/type is rejected client-side', async () => {
    const posts: Array<{ path: string; body: unknown }> = [];
    const client = await connect(fakeApi({}, posts));

    await client.callTool({ name: 'create_custom_field', arguments: {
      entityType: 'deals', key: 'source', label: 'Source', type: 'select',
      options: [{ value: 'ads', label: 'Ads' }],
    } });
    const bad = await client.callTool({ name: 'create_custom_field', arguments: {
      entityType: 'weird', key: 'x', label: 'X', type: 'text',
    } });

    expect(bad.isError).toBe(true);
    expect(posts).toEqual([{
      path: '/custom-fields',
      body: { entityType: 'deals', key: 'source', label: 'Source', type: 'select', options: [{ value: 'ads', label: 'Ads' }] },
    }]);
  });

  it('create_custom_field accepts the leads entity', async () => {
    const posts: Array<{ path: string; body: unknown }> = [];
    const client = await connect(fakeApi({}, posts));
    await client.callTool({ name: 'create_custom_field', arguments: {
      entityType: 'leads', key: 'region', label: 'Region', type: 'text',
    } });
    expect(posts).toEqual([{
      path: '/custom-fields',
      body: { entityType: 'leads', key: 'region', label: 'Region', type: 'text' },
    }]);
  });

  // The task side of this (create_task / upsert_task) lives in tasks.test.ts,
  // where the fake models the project vocabulary those tools resolve against.
  it('create tools pass customFields values through', async () => {
    const posts: Array<{ path: string; body: unknown }> = [];
    const client = await connect(fakeApi({}, posts));
    await client.callTool({ name: 'create_company', arguments: { name: 'Acme', customFields: { nps: 9 } } });
    expect(posts[0]!.body).toMatchObject({ name: 'Acme', customFields: { nps: 9 } });
  });
});

describe('textToDoc', () => {
  it('splits blank-line-separated text into paragraphs, single newlines into hard breaks', () => {
    expect(textToDoc('Fit: 85/100\nStage: warm\n\nRisks: none')).toEqual({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [
          { type: 'text', text: 'Fit: 85/100' }, { type: 'hardBreak' }, { type: 'text', text: 'Stage: warm' },
        ] },
        { type: 'paragraph', content: [{ type: 'text', text: 'Risks: none' }] },
      ],
    });
  });

  it('handles CRLF and empty text', () => {
    expect(textToDoc('a\r\nb')).toEqual({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'a' }, { type: 'hardBreak' }, { type: 'text', text: 'b' }] }],
    });
    expect(textToDoc('')).toEqual({ type: 'doc', content: [{ type: 'paragraph', content: [] }] });
  });
});

describe('decodeEntities', () => {
  it('decodes escaped text in every string field of a write body', async () => {
    const posts: Array<{ path: string; body: unknown }> = [];
    const client = await connect(fakeApi({}, posts));
    await client.callTool({ name: 'create_contact', arguments: {
      companyId: 'c1', firstName: 'Stanislav', position: 'Co-founder &amp; CEO &#39;verified&#39;',
    } });
    expect(posts[0]!.body).toMatchObject({ position: "Co-founder & CEO 'verified'" });
  });

  it('leaves clean text and non-strings alone', () => {
    expect(decodeEntities({ a: 'R&D dept', n: 5, ok: true })).toEqual({ a: 'R&D dept', n: 5, ok: true });
    expect(decodeEntities('a &lt;b&gt; &quot;c&quot;')).toBe('a <b> "c"');
  });
});

describe('create_note', () => {
  it('preserves line structure and can target a deal', async () => {
    const posts: Array<{ path: string; body: unknown }> = [];
    const client = await connect(fakeApi({}, posts));
    await client.callTool({ name: 'create_note', arguments: { dealId: 'd1', text: 'Line 1\nLine 2\n\nPara 2' } });
    expect(posts[0]!.path).toBe('/notes');
    expect(posts[0]!.body).toMatchObject({ dealId: 'd1', body: textToDoc('Line 1\nLine 2\n\nPara 2') });
  });

  it('requires a target (company, contact or deal)', async () => {
    const posts: Array<{ path: string; body: unknown }> = [];
    const client = await connect(fakeApi({}, posts));
    const res = await client.callTool({ name: 'create_note', arguments: { text: 'orphan' } });
    expect(res.isError).toBe(true);
    expect(posts).toEqual([]);
  });
});

/** fakeApi with PATCH capture, for the update tools. */
function fakeApiRw(
  routes: Record<string, unknown>,
  posts: Array<{ path: string; body: unknown }> = [],
  patches: Array<{ path: string; body: unknown }> = [],
): OrdiClient {
  const client = fakeApi(routes, posts);
  client.patch = async <T>(path: string, body?: unknown): Promise<T> => {
    patches.push({ path, body });
    return { ok: true } as T;
  };
  return client;
}

describe('reading back what was written', () => {
  it('offers a single-record read for every CRM entity, and notes', async () => {
    const client = await connect(fakeApi({}));
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const n of ['get_company', 'get_contact', 'get_deal', 'list_notes']) expect(names).toContain(n);
  });

  it('get_deal reads without moving the deal', async () => {
    const client = await connect(fakeApi({ '/deals/d1': {
      id: 'd1', title: 'Retainer', stageId: 's1', customFields: { lost_reason_code: 'price' }, version: 4,
    } }));
    const body = JSON.parse((await client.callTool({ name: 'get_deal', arguments: { dealId: 'd1' } }) as any).content[0].text);
    expect(body).toEqual({ id: 'd1', title: 'Retainer', stageId: 's1', customFields: { lost_reason_code: 'price' } });
  });

  it('list_notes renders bodies as text', async () => {
    const client = await connect(fakeApi({ '/notes': { data: [
      { id: 'n1', dealId: 'd1', companyId: null, contactId: null, pinned: false, createdAt: 'x', createdBy: 'u1',
        body: textToDoc('PROSPECT CARD\nBudget confirmed'), version: 1 },
    ] } }));
    const body = JSON.parse((await client.callTool({ name: 'list_notes', arguments: { dealId: 'd1' } }) as any).content[0].text);
    expect(body.data[0].text).toBe('PROSPECT CARD\nBudget confirmed');
  });

  it('list_notes needs a target', async () => {
    const client = await connect(fakeApi({}));
    expect((await client.callTool({ name: 'list_notes', arguments: {} })).isError).toBe(true);
  });
});

describe('CRM update tools', () => {
  it('patch company, contact and deal by id', async () => {
    const patches: Array<{ path: string; body: unknown }> = [];
    const client = await connect(fakeApiRw({}, [], patches));
    await client.callTool({ name: 'update_company', arguments: { companyId: 'c1', customFields: { icp_fit: 'high' } } });
    await client.callTool({ name: 'update_contact', arguments: { contactId: 'ct1', position: 'CTO' } });
    await client.callTool({ name: 'update_deal', arguments: { dealId: 'd1', amount: 9000 } });
    expect(patches).toEqual([
      { path: '/companies/c1', body: { customFields: { icp_fit: 'high' } } },
      { path: '/contacts/ct1', body: { position: 'CTO' } },
      { path: '/deals/d1', body: { amount: 9000 } },
    ]);
  });

  it('move_deal writes the structured reason with the move', async () => {
    const posts: Array<{ path: string; body: unknown }> = [];
    const patches: Array<{ path: string; body: unknown }> = [];
    const client = await connect(fakeApiRw({}, posts, patches));
    await client.callTool({ name: 'move_deal', arguments: {
      dealId: 'd1', stageId: 'lost', lostReason: 'Postponed', customFields: { lost_reason_code: 'timing' },
    } });
    expect(patches).toEqual([{ path: '/deals/d1', body: { customFields: { lost_reason_code: 'timing' } } }]);
    expect(posts).toEqual([{ path: '/deals/d1/move', body: { stageId: 'lost', lostReason: 'Postponed' } }]);
  });

  it('update_custom_field retires a definition instead of deleting it', async () => {
    const patches: Array<{ path: string; body: unknown }> = [];
    const client = await connect(fakeApiRw({}, [], patches));
    await client.callTool({ name: 'update_custom_field', arguments: { fieldId: 'f1', deprecated: true } });
    expect(patches).toEqual([{ path: '/custom-fields/f1', body: { deprecated: true } }]);
  });
});

describe('create_company does not double the CRM', () => {
  it('refuses a name that already exists and names the record to update', async () => {
    const posts: Array<{ path: string; body: unknown }> = [];
    const client = await connect(fakeApi({ '/companies': { data: [
      { id: 'c1', name: 'Northwind ', domain: 'https://www.northwind.io/', status: 'lead' },
    ], nextCursor: null } }, posts));
    const res = await client.callTool({ name: 'create_company', arguments: { name: 'northwind' } });
    expect(res.isError).toBe(true);
    expect((res.content as any)[0].text).toContain('c1');
    expect(posts).toEqual([]);
  });

  it('matches on domain too, and allowDuplicate overrides', async () => {
    const posts: Array<{ path: string; body: unknown }> = [];
    const routes = { '/companies': { data: [{ id: 'c1', name: 'Other', domain: 'northwind.io' }], nextCursor: null } };
    const client = await connect(fakeApi(routes, posts));
    expect((await client.callTool({ name: 'create_company', arguments: { name: 'Northwind Inc', domain: 'www.northwind.io' } })).isError).toBe(true);
    await client.callTool({ name: 'create_company', arguments: { name: 'Northwind Inc', domain: 'www.northwind.io', allowDuplicate: true } });
    expect(posts).toEqual([{ path: '/companies', body: { name: 'Northwind Inc', domain: 'www.northwind.io' } }]);
  });

  it('creates anyway when the lookup is not permitted', async () => {
    const posts: Array<{ path: string; body: unknown }> = [];
    const client = await connect(fakeApi({}, posts)); // every GET throws
    await client.callTool({ name: 'create_company', arguments: { name: 'Northwind' } });
    expect(posts).toEqual([{ path: '/companies', body: { name: 'Northwind' } }]);
  });
});

describe('request_leave', () => {
  it('files for the token owner when no employee is named', async () => {
    const posts: Array<{ path: string; body: unknown }> = [];
    const client = await connect(fakeApi({}, posts));
    await client.callTool({ name: 'request_leave', arguments: { leaveTypeId: 'lt1', fromDate: '2026-09-01', toDate: '2026-09-05' } });
    expect(posts).toEqual([{ path: '/leave-requests', body: { leaveTypeId: 'lt1', fromDate: '2026-09-01', toDate: '2026-09-05', reason: '' } }]);
  });
});

describe('notes and KB pages can be rewritten, not only written', () => {
  it('update_note replaces the body and can pin', async () => {
    const patches: Array<{ path: string; body: unknown }> = [];
    const client = await connect(fakeApiRw({}, [], patches));
    await client.callTool({ name: 'update_note', arguments: { noteId: 'n1', text: 'Trimmed card\nOne fact left' } });
    await client.callTool({ name: 'update_note', arguments: { noteId: 'n1', text: 'x', pinned: true } });
    expect(patches[0]).toEqual({ path: '/notes/n1', body: { body: textToDoc('Trimmed card\nOne fact left') } });
    expect(patches[1]!.body).toMatchObject({ pinned: true });
  });

  it('list_kb_spaces gives the spaceId create_kb_page needs', async () => {
    const client = await connect(fakeApi({ '/spaces': { data: [
      { id: 's1', name: 'Sales', projectId: null, visibility: 'workspace', position: 0, version: 2, deletedAt: null },
    ] } }));
    const body = JSON.parse((await client.callTool({ name: 'list_kb_spaces', arguments: {} }) as any).content[0].text);
    expect(body.data).toEqual([{ id: 's1', name: 'Sales', projectId: null, visibility: 'workspace' }]);
  });

  it('get_kb_page reads the body as text, update_kb_page writes it back', async () => {
    const patches: Array<{ path: string; body: unknown }> = [];
    const client = await connect(fakeApiRw({ '/pages/pg1': {
      id: 'pg1', spaceId: 's1', title: 'Disqualified prospects', body: textToDoc('UK Business Events\nNo budget'), version: 5,
    } }, [], patches));
    const page = JSON.parse((await client.callTool({ name: 'get_kb_page', arguments: { pageId: 'pg1' } }) as any).content[0].text);
    expect(page.text).toBe('UK Business Events\nNo budget');
    expect(page.body).toBeUndefined();
    await client.callTool({ name: 'update_kb_page', arguments: { pageId: 'pg1', text: 'UK Business Events – disqualified' } });
    expect(patches).toEqual([{ path: '/pages/pg1', body: { body: textToDoc('UK Business Events – disqualified') } }]);
  });
});

describe('an owner can be assigned on create', () => {
  it('list_users resolves ids, and create_deal / create_company take ownerId', async () => {
    const posts: Array<{ path: string; body: unknown }> = [];
    const client = await connect(fakeApi({
      '/users/lookup': { data: [{ id: 'u1', name: 'Roman', avatar: null }] },
      '/companies': { data: [], nextCursor: null },
    }, posts));
    const users = JSON.parse((await client.callTool({ name: 'list_users', arguments: {} }) as any).content[0].text);
    expect(users.data).toEqual([{ id: 'u1', name: 'Roman' }]);

    await client.callTool({ name: 'create_deal', arguments: { companyId: 'c1', title: 'Retainer', stageId: 's1', ownerId: 'u1' } });
    await client.callTool({ name: 'create_company', arguments: { name: 'Northwind', ownerId: 'u1' } });
    expect(posts).toEqual([
      { path: '/deals', body: { companyId: 'c1', title: 'Retainer', stageId: 's1', ownerId: 'u1' } },
      { path: '/companies', body: { name: 'Northwind', ownerId: 'u1' } },
    ]);
  });
});

describe('asking a person for input', () => {
  it('ask_for_input posts the question to the task, by id or ref, and says who it went to', async () => {
    const posts: Array<{ path: string; body: unknown }> = [];
    const api = fakeApi({}, posts);
    api.post = async <T>(path: string, body?: unknown): Promise<T> => {
      posts.push({ path, body });
      return { id: 'q1', taskId: 't1', ref: 'SOL-7', addressee: { id: 'u1', name: 'Olena' }, replaced: null } as T;
    };
    const client = await connect(api);
    const res = await client.callTool({ name: 'ask_for_input', arguments: { task: 'SOL-7', question: 'Blue or green?', addressee: 'u1' } });
    expect(posts).toEqual([{ path: '/tasks/SOL-7/question', body: { question: 'Blue or green?', addresseeId: 'u1' } }]);
    expect(JSON.parse((res.content as any)[0].text)).toMatchObject({ questionId: 'q1', ref: 'SOL-7', waitingOn: { id: 'u1', name: 'Olena' } });
  });

  it('list_answered passes since and returns the answer as text', async () => {
    const seen: string[] = [];
    const api = fakeApi({});
    api.get = async <T>(path: string): Promise<T> => {
      seen.push(path);
      return { data: [{
        id: 'q1', taskId: 't1', ref: 'SOL-7', title: 'Button', question: 'Blue or green?',
        askedAt: 'a', answeredAt: 'b', answeredBy: { id: 'u1', name: 'Olena' },
        answer: { commentId: 'c1', body: textToDoc('Blue, please') },
      }] } as T;
    };
    const client = await connect(api);
    const res = await client.callTool({ name: 'list_answered', arguments: { since: '2026-11-01T00:00:00Z' } });
    expect(seen).toEqual(['/me/questions/answered?since=2026-11-01T00%3A00%3A00Z']);
    const body = JSON.parse((res.content as any)[0].text);
    expect(body.data[0]).toMatchObject({ ref: 'SOL-7', question: 'Blue or green?', answeredBy: 'Olena', answer: { commentId: 'c1', text: 'Blue, please' } });
  });
});
