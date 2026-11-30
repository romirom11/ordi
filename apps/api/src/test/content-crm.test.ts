/**
 * Content planning, unit U7 (plan 2026-11-30-001, KD10, R20-R21): a comment
 * or reply from the content plan linked to a CRM lead, and a lead's reply.
 *
 * The link is a sales activity on the lead (or its deal) carrying the
 * publication's id: planned until the publication is marked published, then
 * completed with the live link; cancelled when unlinked while planned. Only
 * comments and reply batches link, only for someone who can see the
 * publication and holds crm.write, never a guest. A CRM reader who cannot
 * open the brand's project sees the touch as type, channel, date and status,
 * and no read path sends them its topic or links.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getDb, schema, eq, and, inArray, sql } from '@ordi/db';
import { app, resetDb, seedRolesAndUsers, reqAs, json } from './helpers';
import { isPrivateTool, privateToolLine } from '../domains/agents/private-tools';

type Req = ReturnType<typeof reqAs>;

let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;
let owner: Req;
let manager: Req;
let member: Req;
let sales: Req;
let finance: Req;
let guest: Req;
let acme: string;
let solovei: string;
let xAccount: string;
let linkedinAccount: string;
let rubric: string;
let company: string;
let contact: string;
let lead: string;

const PUBLISH_AT = '2026-12-01T09:00:00.000Z';
const TARGET = 'https://x.com/someone/status/1';
const TOPIC = 'Our take on call analytics';

async function comment(extra: Record<string, unknown> = {}) {
  const res = await owner.post('/content/items', {
    accountId: xAccount, type: 'comment', rubricId: rubric, publishAt: PUBLISH_AT, topic: TOPIC,
    targetUrl: TARGET, parts: [{ body: 'Great point about calls.' }], ...extra,
  });
  expect(res.status).toBe(201);
  return json(res);
}

async function approvedComment(extra: Record<string, unknown> = {}) {
  const item = await comment(extra);
  const submitted = await json(owner.post(`/content/items/${item.id}/submit`, { version: item.version }));
  const res = await owner.post(`/content/items/${item.id}/approve`, { version: submitted.version });
  expect(res.status).toBe(200);
  return json(res);
}

async function touchOf(itemId: string) {
  const { db } = getDb();
  return db.select().from(schema.salesActivities).where(eq(schema.salesActivities.contentItemId, itemId));
}

/** Everything the CRM's own trail (lead and deal entries) holds, as text. */
async function crmTrail(): Promise<string> {
  const { db } = getDb();
  const rows = await db.select().from(schema.activityLog).where(inArray(schema.activityLog.entityType, ['lead', 'deal']));
  return JSON.stringify(rows);
}

async function nurtureLead(title: string): Promise<string> {
  const id = await newLead(title);
  const { db } = getDb();
  await db.update(schema.leads).set({ status: 'nurture', nurtureUntil: '2027-03-01' }).where(eq(schema.leads.id, id));
  return id;
}

async function leadRow(id: string) {
  const { db } = getDb();
  const [row] = await db.select().from(schema.leads).where(eq(schema.leads.id, id));
  return row!;
}

async function newLead(title: string, extra: Record<string, unknown> = {}) {
  const res = await owner.post('/leads', { companyId: company, title, ...extra });
  expect(res.status).toBe(201);
  return (await json(res)).id as string;
}

beforeAll(async () => {
  await resetDb();
  users = await seedRolesAndUsers();
  owner = reqAs(users.owner!.cookie);
  manager = reqAs(users.manager!.cookie);
  member = reqAs(users.member!.cookie);
  sales = reqAs(users.sales!.cookie);
  finance = reqAs(users.finance!.cookie);
  guest = reqAs(users.guest!.cookie);
  const type = await json(owner.post('/project-types', { name: 'Delivery', revenueSource: 'none' }));
  // A private project: only its members open the brand, whatever their CRM role.
  acme = (await json(owner.post('/projects', { name: 'Acme', key: 'ACM', projectTypeId: type.id, visibility: 'private' }))).id;
  await json(owner.post(`/projects/${acme}/members`, { userId: users.manager!.userId, role: 'member', canWriteTasks: true }));
  await json(owner.post(`/projects/${acme}/members`, { userId: users.member!.userId, role: 'member', canWriteTasks: true }));
  await json(owner.post(`/projects/${acme}/members`, { userId: users.guest!.userId, role: 'member', canWriteTasks: true }));

  solovei = (await json(owner.post('/content/brands', { projectId: acme, name: 'Solovei' }))).id;
  xAccount = (await json(owner.post(`/content/brands/${solovei}/accounts`, { networkId: 'cnet_x', handle: '@solovei' }))).id;
  linkedinAccount = (await json(owner.post(`/content/brands/${solovei}/accounts`, { networkId: 'cnet_linkedin', handle: 'Solovei' }))).id;
  rubric = (await json(owner.post(`/content/brands/${solovei}/rubrics`, { name: 'Analytics', targetShare: 40 }))).id;

  company = (await json(owner.post('/companies', { name: 'Prospect Co' }))).id;
  contact = (await json(owner.post('/contacts', { companyId: company, firstName: 'Olena', lastName: 'K' }))).id;
  lead = await newLead('Prospect Co: call analytics', { contactId: contact, ownerId: users.sales!.userId });
});

describe('linking a publication to the CRM', () => {
  it('links a comment to a lead as a planned social touch with the publication\'s topic, network, target and time', async () => {
    const item = await comment({ assigneeId: users.manager!.userId });
    const res = await owner.post(`/content/items/${item.id}/crm-link`, { leadId: lead, version: item.version });
    expect(res.status).toBe(201);
    const link = await json(res);
    expect(link).toMatchObject({
      status: 'planned', channel: 'x', lead: { id: lead }, company: { id: company, name: 'Prospect Co' },
      contact: { id: contact, name: 'Olena K' }, owner: { id: users.manager!.userId },
    });
    const [touch] = await touchOf(item.id);
    expect(touch).toMatchObject({
      leadId: lead, dealId: null, companyId: company, contactId: contact, type: 'social_comment', status: 'planned',
      channel: 'x', subject: TOPIC, context: TARGET, outcome: null, ownerId: users.manager!.userId,
    });
    expect(touch!.dueAt.toISOString()).toBe(PUBLISH_AT);
    // The card reads the same link back.
    expect((await json(owner.get(`/content/items/${item.id}/crm-link`))).data).toMatchObject({ activityId: touch!.id, lead: { id: lead } });
    // One live touch per publication.
    const again = await owner.post(`/content/items/${item.id}/crm-link`, { leadId: lead });
    expect(again.status).toBe(409);
    expect(await touchOf(item.id)).toHaveLength(1);
  });

  it('owns an agent\'s or an unassigned comment by whoever linked it', async () => {
    const item = await comment();
    expect((await manager.post(`/content/items/${item.id}/crm-link`, { leadId: lead })).status).toBe(201);
    expect((await touchOf(item.id))[0]!.ownerId).toBe(users.manager!.userId);
  });

  it('links only a comment or a reply batch: a post is not a touch on a lead', async () => {
    const post = await comment({ type: 'post', targetUrl: null });
    const res = await owner.post(`/content/items/${post.id}/crm-link`, { leadId: lead });
    expect(res.status).toBe(422);
    expect((await json(res)).error.message).toMatch(/comment or a reply batch/);
    const batch = await comment({ type: 'reply_batch', accountId: linkedinAccount });
    const linked = await json(owner.post(`/content/items/${batch.id}/crm-link`, { leadId: lead }));
    expect(linked.channel).toBe('linkedin');
  });

  it('needs crm.write, sight of the publication, and is never a guest\'s', async () => {
    const item = await comment();
    // member: sees the publication, reads the CRM, does not write it.
    expect((await member.post(`/content/items/${item.id}/crm-link`, { leadId: lead })).status).toBe(403);
    // sales: writes the CRM, cannot open the brand's private project.
    expect((await sales.post(`/content/items/${item.id}/crm-link`, { leadId: lead })).status).toBe(404);
    // A guest of the project, on a publication in review they can see.
    const review = await json(owner.post(`/content/items/${item.id}/submit`, { version: item.version }));
    expect((await json(guest.get(`/content/items/${review.id}`))).status).toBe('in_review');
    expect((await guest.post(`/content/items/${item.id}/crm-link`, { leadId: lead })).status).toBe(403);
    expect((await guest.get(`/content/items/${item.id}/crm-link`)).status).toBe(403);
    expect((await guest.get(`/sales-touches?leadId=${lead}`)).status).toBe(403);
    expect(await touchOf(item.id)).toHaveLength(0);
  });

  it('refuses a stale publication version with 409, and exactly one target', async () => {
    const item = await comment();
    await json(owner.patch(`/content/items/${item.id}`, { version: item.version, topic: 'Changed' }));
    expect((await owner.post(`/content/items/${item.id}/crm-link`, { leadId: lead, version: item.version })).status).toBe(409);
    expect((await owner.post(`/content/items/${item.id}/crm-link`, { leadId: lead, companyId: company })).status).toBe(400);
    expect((await owner.post(`/content/items/${item.id}/crm-link`, {})).status).toBe(400);
  });

  it('links a contact or a company through its open lead, then its open deal, and says when there is neither', async () => {
    const byContact = await comment();
    const link = await json(owner.post(`/content/items/${byContact.id}/crm-link`, { contactId: contact }));
    expect(link).toMatchObject({ lead: { id: lead }, contact: { id: contact } });

    const bare = (await json(owner.post('/companies', { name: 'No Pipeline Ltd' }))).id;
    const toBare = await comment();
    const refused = await owner.post(`/content/items/${toBare.id}/crm-link`, { companyId: bare });
    expect(refused.status).toBe(422);
    expect((await json(refused)).error.message).toMatch(/no open lead or deal/);

    const stage = (await json(owner.post('/deal-stages', { name: 'Qualified', position: 0, probability: 30 }))).id;
    const deal = (await json(owner.post('/deals', { companyId: bare, title: 'Pilot', stageId: stage }))).id;
    const onDeal = await json(owner.post(`/content/items/${toBare.id}/crm-link`, { companyId: bare }));
    expect(onDeal).toMatchObject({ lead: null, deal: { id: deal }, company: { id: bare } });
  });
});

describe('the touch follows its publication', () => {
  it('follows topic and time edits, completes on publish with the live link, and stays in history when unlinked', async () => {
    const item = await comment();
    await json(owner.post(`/content/items/${item.id}/crm-link`, { leadId: lead }));
    const moved = await json(owner.patch(`/content/items/${item.id}`, { version: item.version, topic: 'New angle', publishAt: '2026-12-02T10:00:00.000Z' }));
    let [touch] = await touchOf(item.id);
    expect(touch).toMatchObject({ subject: 'New angle', status: 'planned' });
    expect(touch!.dueAt.toISOString()).toBe('2026-12-02T10:00:00.000Z');

    const submitted = await json(owner.post(`/content/items/${moved.id}/submit`, { version: moved.version }));
    const approved = await json(owner.post(`/content/items/${item.id}/approve`, { version: submitted.version }));
    const url = 'https://x.com/solovei/status/99';
    const published = await owner.post(`/content/items/${item.id}/published`, { url, snapshotHash: approved.snapshotHash });
    expect(published.status).toBe(200);
    [touch] = await touchOf(item.id);
    expect(touch).toMatchObject({ status: 'completed', outcome: url, subject: 'New angle' });
    expect(touch!.completedAt).not.toBeNull();

    // A completed touch is history: unlinking keeps it, without the publication's words or links.
    const unlinked = await owner.del(`/content/items/${item.id}/crm-link`);
    expect(unlinked.status).toBe(200);
    expect(await json(unlinked)).toMatchObject({ status: 'completed', activityId: touch!.id });
    const { db } = getDb();
    const [kept] = await db.select().from(schema.salesActivities).where(eq(schema.salesActivities.id, touch!.id));
    expect(kept).toMatchObject({ status: 'completed', contentItemId: null, subject: null, context: null, outcome: null, type: 'social_comment', channel: 'x' });
    expect((await json(owner.get(`/content/items/${item.id}/crm-link`))).data).toBeNull();
  });

  it('keeps the publication\'s id out of the CRM\'s trail on link, completion and unlink', async () => {
    const approved = await approvedComment();
    const linked = await json(owner.post(`/content/items/${approved.id}/crm-link`, { leadId: lead }));
    await json(owner.post(`/content/items/${approved.id}/published`, { url: 'https://x.com/solovei/status/101', snapshotHash: approved.snapshotHash }));
    expect((await owner.del(`/content/items/${approved.id}/crm-link`)).status).toBe(200);
    const planned = await comment();
    await json(owner.post(`/content/items/${planned.id}/crm-link`, { leadId: lead }));
    expect((await owner.del(`/content/items/${planned.id}/crm-link`)).status).toBe(200);
    const trail = await crmTrail();
    expect(trail).toContain(linked.activityId);
    for (const id of [approved.id, planned.id]) expect(trail).not.toContain(id);
    expect(trail).not.toContain('contentItemId');
    // The publication's own trail still names where it was linked.
    const { db } = getDb();
    const own = await db.select().from(schema.activityLog).where(and(eq(schema.activityLog.entityType, 'content_item'), eq(schema.activityLog.entityId, approved.id)));
    expect(own.map((r) => r.action)).toEqual(expect.arrayContaining(['crm_linked', 'crm_unlinked']));
  });

  it('takes the new network as its channel when its account changes, or its account moves to another network', async () => {
    const item = await comment();
    await json(owner.post(`/content/items/${item.id}/crm-link`, { leadId: lead }));
    expect((await touchOf(item.id))[0]!.channel).toBe('x');
    await json(owner.patch(`/content/items/${item.id}`, { version: item.version, accountId: linkedinAccount }));
    expect((await touchOf(item.id))[0]!.channel).toBe('linkedin');

    // The account itself moves to another network: its publications' planned touches follow.
    const account = (await json(owner.post(`/content/brands/${solovei}/accounts`, { networkId: 'cnet_x', handle: '@solovei_moves' }))).id;
    const onAccount = await comment({ accountId: account });
    await json(owner.post(`/content/items/${onAccount.id}/crm-link`, { leadId: lead }));
    expect((await owner.patch(`/content/accounts/${account}`, { networkId: 'cnet_linkedin' })).status).toBe(200);
    expect((await touchOf(onAccount.id))[0]!.channel).toBe('linkedin');
  });

  it('links an already published comment as a completed touch', async () => {
    const approved = await approvedComment();
    const url = 'https://x.com/solovei/status/100';
    await json(owner.post(`/content/items/${approved.id}/published`, { url, snapshotHash: approved.snapshotHash }));
    const link = await json(owner.post(`/content/items/${approved.id}/crm-link`, { leadId: lead }));
    expect(link.status).toBe('completed');
    expect((await touchOf(approved.id))[0]).toMatchObject({ status: 'completed', outcome: url });
  });

  it('cancels a planned touch on unlink, refuses a stale touch version, and links again afresh', async () => {
    const item = await comment();
    const link = await json(owner.post(`/content/items/${item.id}/crm-link`, { leadId: lead }));
    expect((await owner.del(`/content/items/${item.id}/crm-link?version=${link.version + 5}`)).status).toBe(409);
    expect((await member.del(`/content/items/${item.id}/crm-link`)).status).toBe(403);
    const res = await owner.del(`/content/items/${item.id}/crm-link?version=${link.version}`);
    expect(await json(res)).toMatchObject({ status: 'cancelled', activityId: link.activityId });
    expect((await owner.del(`/content/items/${item.id}/crm-link`)).status).toBe(404);
    const relinked = await json(owner.post(`/content/items/${item.id}/crm-link`, { leadId: lead }));
    expect(relinked.activityId).not.toBe(link.activityId);
    const rows = await touchOf(item.id);
    expect(rows.map((r) => r.status).sort()).toEqual(['cancelled', 'planned']);
  });

  it('keeps a linked publication a comment, and cancels its planned touch when it is deleted', async () => {
    const item = await comment();
    await json(owner.post(`/content/items/${item.id}/crm-link`, { leadId: lead }));
    const retype = await owner.patch(`/content/items/${item.id}`, { version: item.version, type: 'post' });
    expect(retype.status).toBe(422);
    expect((await owner.del(`/content/items/${item.id}`)).status).toBe(200);
    expect((await touchOf(item.id))[0]!.status).toBe('cancelled');
  });

  it('cancels the planned touches of a deleted brand\'s publications, and keeps the completed ones', async () => {
    const brand = (await json(owner.post('/content/brands', { projectId: acme, name: 'Short-lived' }))).id;
    const account = (await json(owner.post(`/content/brands/${brand}/accounts`, { networkId: 'cnet_x', handle: '@short' }))).id;
    const brandRubric = (await json(owner.post(`/content/brands/${brand}/rubrics`, { name: 'Short', targetShare: 100 }))).id;
    const brandLead = await newLead('Short-lived brand lead');
    const planned = await comment({ accountId: account, rubricId: brandRubric });
    await json(owner.post(`/content/items/${planned.id}/crm-link`, { leadId: brandLead }));
    const approved = await approvedComment({ accountId: account, rubricId: brandRubric });
    await json(owner.post(`/content/items/${approved.id}/published`, { url: 'https://x.com/short/status/1', snapshotHash: approved.snapshotHash }));
    await json(owner.post(`/content/items/${approved.id}/crm-link`, { leadId: brandLead }));
    // Another brand's touch on the same lead is left alone.
    const other = await comment();
    await json(owner.post(`/content/items/${other.id}/crm-link`, { leadId: brandLead }));

    expect((await owner.del(`/content/brands/${brand}`)).status).toBe(200);
    expect((await touchOf(planned.id))[0]!.status).toBe('cancelled');
    expect((await touchOf(approved.id))[0]!.status).toBe('completed');
    expect((await touchOf(other.id))[0]!.status).toBe('planned');
    const work = await json(owner.get('/sales-work?scope=all&limit=200'));
    const next = Object.values(work).flatMap((b: any) => b.rows).find((r: any) => r.id === brandLead)?.nextActivity;
    expect(next?.contentItemId ?? null).not.toBe(planned.id);
    const { db } = getDb();
    const cancelled = await db.select().from(schema.activityLog).where(and(
      eq(schema.activityLog.entityType, 'lead'), eq(schema.activityLog.entityId, brandLead), eq(schema.activityLog.action, 'sales_activity_cancelled'),
    ));
    expect(cancelled).toHaveLength(1);
  });

  it('brings a nurture lead back when a touch is planned ahead on it, as scheduling a step does', async () => {
    const asleep = await nurtureLead('Nurture lead for a touch');
    const item = await comment({ publishAt: '2030-01-15T09:00:00.000Z' });
    await json(owner.post(`/content/items/${item.id}/crm-link`, { leadId: asleep }));
    expect(await leadRow(asleep)).toMatchObject({ status: 'ready', nurtureUntil: null });
    const { db } = getDb();
    const [woken] = await db.select().from(schema.activityLog).where(and(
      eq(schema.activityLog.entityType, 'lead'), eq(schema.activityLog.entityId, asleep), eq(schema.activityLog.action, 'updated'),
    ));
    expect(woken).toBeDefined();

    // A touch that already happened is history: the lead sleeps on.
    const stillAsleep = await nurtureLead('Nurture lead for a published comment');
    const approved = await approvedComment();
    await json(owner.post(`/content/items/${approved.id}/published`, { url: 'https://x.com/solovei/status/102', snapshotHash: approved.snapshotHash }));
    await json(owner.post(`/content/items/${approved.id}/crm-link`, { leadId: stillAsleep }));
    expect(await leadRow(stillAsleep)).toMatchObject({ status: 'nurture', nurtureUntil: '2027-03-01' });

    // A reply's follow-up wakes it the same way.
    const replied = await nurtureLead('Nurture lead that replied');
    await json(sales.post(`/leads/${replied}/replies`, { channel: 'x', text: 'Ping me in spring', followUp: { dueAt: '2030-03-01T09:00:00.000Z' } }));
    expect(await leadRow(replied)).toMatchObject({ status: 'ready', nurtureUntil: null });
  });

  it('leaves a touch to its publication: the sales-activity routes refuse to edit, complete or cancel it', async () => {
    const item = await comment({ topic: 'Off-project topic' });
    const link = await json(owner.post(`/content/items/${item.id}/crm-link`, { leadId: lead }));
    const edit = await owner.patch(`/sales-activities/${link.activityId}`, { subject: 'Rewritten', version: link.version });
    expect(edit.status).toBe(422);
    // A stale version from a writer off the brand's project is refused before any 409 could hand back the row.
    const stale = await sales.patch(`/sales-activities/${link.activityId}`, { subject: 'Rewritten', version: link.version + 9 });
    expect(stale.status).toBe(422);
    expect(await stale.text()).not.toContain('Off-project topic');
    for (const action of ['complete', 'cancel']) {
      const res = await sales.post(`/sales-activities/${link.activityId}/${action}`, { version: link.version + 9 });
      expect(res.status, action).toBe(422);
      expect(await res.text()).not.toContain('Off-project topic');
    }
    expect((await touchOf(item.id))[0]).toMatchObject({ status: 'planned', subject: 'Off-project topic' });
  });
});

describe('who reads a touch', () => {
  let itemId: string;
  let activityId: string;
  let touchLead: string;

  beforeAll(async () => {
    touchLead = await newLead('Reader matrix lead', { ownerId: users.sales!.userId });
    const item = await comment({ topic: 'Secret launch angle', targetUrl: 'https://x.com/target/status/7' });
    itemId = item.id;
    activityId = (await json(owner.post(`/content/items/${item.id}/crm-link`, { leadId: touchLead }))).activityId;
  });

  function expectHidden(row: any) {
    expect(row).toMatchObject({ id: activityId, type: 'social_comment', channel: 'x', status: 'planned', subject: null, context: null, contentItemId: null });
    expect(JSON.stringify(row)).not.toMatch(/Secret launch|target\/status|Great point/);
  }

  it('shows the topic and link to a reader who can open the brand\'s project', async () => {
    const [row] = (await json(manager.get(`/sales-activities?leadId=${touchLead}`))).data;
    expect(row).toMatchObject({ id: activityId, subject: 'Secret launch angle', context: 'https://x.com/target/status/7', contentItemId: itemId });
    const [touch] = (await json(manager.get(`/sales-touches?leadId=${touchLead}`))).data;
    expect(touch).toMatchObject({
      hidden: false,
      publication: { id: itemId, topic: 'Secret launch angle', targetUrl: 'https://x.com/target/status/7', account: { handle: '@solovei', network: { kind: 'x' } } },
    });
  });

  it('shows channel, date and status only to a CRM reader off the project, on every read path', async () => {
    for (const reader of [sales, finance]) {
      const [row] = (await json(reader.get(`/sales-activities?leadId=${touchLead}`))).data;
      expectHidden(row);
      const [touch] = (await json(reader.get(`/sales-touches?leadId=${touchLead}`))).data;
      expect(touch).toMatchObject({ id: activityId, hidden: true, publication: null, subject: null, context: null, channel: 'x', status: 'planned' });
      const leads = (await json(reader.get(`/leads?companyId=${company}`))).data;
      expectHidden(leads.find((l: any) => l.id === touchLead).nextActivity);
    }
    const work = await json(sales.get('/sales-work?scope=all&limit=200'));
    const rows = Object.values(work).flatMap((b: any) => b.rows);
    expectHidden(rows.find((r: any) => r.id === touchLead).nextActivity);
    const csv = await (await sales.get(`/export/leads.csv?companyId=${company}`)).text();
    expect(csv).toContain('Reader matrix lead');
    expect(csv).not.toContain('Secret launch');
    // And it reaches nobody through the publication either.
    expect((await sales.get(`/content/items/${itemId}`)).status).toBe(404);
    expect((await sales.get(`/content/items/${itemId}/crm-link`)).status).toBe(404);
  });
});

describe('a lead\'s reply', () => {
  it('records a completed reply and plans the follow-up it calls for', async () => {
    const replyLead = await newLead('Replied lead', { contactId: contact });
    const res = await sales.post(`/leads/${replyLead}/replies`, {
      channel: 'linkedin', text: 'Sounds interesting.\nCan you send the deck?', url: 'https://www.linkedin.com/messaging/thread/1',
      receivedAt: '2026-11-29T15:00:00.000Z', followUp: { dueAt: '2026-12-01T09:00:00.000Z', subject: 'Send the deck' },
    });
    expect(res.status).toBe(201);
    const { activityId, followUpActivityId } = await json(res);
    const { db } = getDb();
    const [reply] = await db.select().from(schema.salesActivities).where(eq(schema.salesActivities.id, activityId));
    expect(reply).toMatchObject({
      leadId: replyLead, contactId: contact, type: 'reply', status: 'completed', channel: 'linkedin',
      subject: 'Sounds interesting.', context: 'Sounds interesting.\nCan you send the deck?', outcome: 'https://www.linkedin.com/messaging/thread/1',
    });
    expect(reply!.completedAt!.toISOString()).toBe('2026-11-29T15:00:00.000Z');
    const [next] = await db.select().from(schema.salesActivities).where(eq(schema.salesActivities.id, followUpActivityId));
    expect(next).toMatchObject({ type: 'follow_up', status: 'planned', channel: 'linkedin', subject: 'Send the deck' });
    // The reply is a CRM record: any CRM reader sees it in the touches.
    const touches = (await json(finance.get(`/sales-touches?leadId=${replyLead}`))).data;
    expect(touches).toEqual([expect.objectContaining({ id: activityId, type: 'reply', hidden: false, context: 'Sounds interesting.\nCan you send the deck?' })]);
  });

  it('logs a DM without a follow-up, and needs crm.write and a live, unconverted lead', async () => {
    const dmLead = await newLead('DM lead');
    const res = await owner.post(`/leads/${dmLead}/replies`, { channel: 'x', text: 'DM: thanks!' });
    expect(res.status).toBe(201);
    expect((await json(res)).followUpActivityId).toBeNull();
    expect((await member.post(`/leads/${dmLead}/replies`, { channel: 'x', text: 'no' })).status).toBe(403);
    expect((await guest.post(`/leads/${dmLead}/replies`, { channel: 'x', text: 'no' })).status).toBe(403);
    expect((await owner.post(`/leads/${dmLead}/replies`, { channel: 'x', text: '' })).status).toBe(400);
    expect((await owner.post('/leads/01JZZZZZZZZZZZZZZZZZZZZZZZ/replies', { channel: 'x', text: 'hi' })).status).toBe(404);
  });
});

describe('the seeded CRM fields', () => {
  it('adds LinkedIn profile and Priority once, and leaves a workspace\'s own field of the same key alone', async () => {
    const file = fileURLToPath(new URL('../../../../packages/db/drizzle/0067_content_crm_touches.sql', import.meta.url));
    const inserts = readFileSync(file, 'utf8').split('--> statement-breakpoint').map((s) => s.trim())
      .filter((s) => s.includes('INSERT INTO "custom_field_definitions"'));
    expect(inserts).toHaveLength(2);
    const { db } = getDb();
    const defs = schema.customFieldDefinitions;
    // A workspace that already keeps a priority of its own.
    await db.delete(defs).where(eq(defs.entityType, 'leads'));
    await db.delete(defs).where(eq(defs.entityType, 'contacts'));
    await db.insert(defs).values({ id: 'cfd_own_priority', entityType: 'leads', key: 'priority', label: 'Our priority', type: 'text' });
    for (let i = 0; i < 2; i++) for (const statement of inserts) await db.execute(sql.raw(statement));
    const leadsFields = await db.select().from(defs).where(eq(defs.entityType, 'leads'));
    expect(leadsFields).toEqual([expect.objectContaining({ id: 'cfd_own_priority', label: 'Our priority', type: 'text' })]);
    const contactFields = await db.select().from(defs).where(and(eq(defs.entityType, 'contacts'), eq(defs.key, 'linkedin_profile')));
    expect(contactFields).toEqual([expect.objectContaining({ label: 'LinkedIn profile', type: 'url' })]);
    // On a workspace without one, Priority arrives with its three options.
    await db.delete(defs).where(eq(defs.entityType, 'leads'));
    await db.execute(sql.raw(inserts[1]!));
    const [priority] = await db.select().from(defs).where(eq(defs.entityType, 'leads'));
    expect(priority).toMatchObject({ key: 'priority', type: 'select', options: [{ value: 'A', label: 'A' }, { value: 'B', label: 'B' }, { value: 'C', label: 'C' }] });

    // A project's own field of either key is not shadowed by a workspace-wide one.
    await db.delete(defs).where(eq(defs.entityType, 'leads'));
    await db.delete(defs).where(eq(defs.entityType, 'contacts'));
    await db.insert(defs).values([
      { id: 'cfd_project_priority', entityType: 'leads', key: 'priority', label: 'Project priority', type: 'text', projectId: acme },
      { id: 'cfd_project_linkedin', entityType: 'contacts', key: 'linkedin_profile', label: 'Project LinkedIn', type: 'text', projectId: acme },
    ]);
    for (const statement of inserts) await db.execute(sql.raw(statement));
    expect((await db.select().from(defs).where(eq(defs.entityType, 'leads'))).map((d) => d.id)).toEqual(['cfd_project_priority']);
    expect((await db.select().from(defs).where(eq(defs.entityType, 'contacts'))).map((d) => d.id)).toEqual(['cfd_project_linkedin']);
  });
});

describe('the run log', () => {
  it('keeps the touch tools to a neutral line, with no id and no text', () => {
    const id = '01JABCDEFGHJKMNPQRSTVWXYZ0';
    const leadId = '01JLEADLEADLEADLEADLEADLE0';
    for (const tool of ['mcp__ordi__link_content_to_lead', 'list_lead_touches', 'mcp__ordi__log_lead_reply']) expect(isPrivateTool(tool), tool).toBe(true);
    expect(privateToolLine('link_content_to_lead', { id, leadId })).toBe('linked a publication to the CRM');
    expect(privateToolLine('link_content_to_lead', { id, unlink: true })).toBe('unlinked a publication from the CRM');
    expect(privateToolLine('list_lead_touches', { leadId })).toBe('listed social touches');
    // A prospect's DM is their words, not the run log's.
    expect(privateToolLine('log_lead_reply', { leadId, channel: 'linkedin', text: 'DM: our budget is 40k' })).toBe('logged a lead\'s reply');
    // A line the worker already wrote is kept as it is; anything else is rewritten.
    expect(privateToolLine('log_lead_reply', 'logged a lead\'s reply')).toBe('logged a lead\'s reply');
    expect(privateToolLine('log_lead_reply', 'DM: our budget is 40k')).toBe('logged a lead\'s reply');
    expect(privateToolLine('link_content_to_lead', `linked publication ${id} to the CRM`)).toBe('linked a publication to the CRM');
  });
});
