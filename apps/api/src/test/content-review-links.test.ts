/**
 * Client approval by link (plan 2026-12-24-004, U6): what the page shows to
 * whoever holds the link, what it decides, and what the team can do about it.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, schema, eq, desc } from '@ordi/db';
import { ulid } from 'ulid';
import { app, anon, json, reqAs, resetDb, seedRolesAndUsers } from './helpers';
import { addProjectMember, drainOutbox } from './agents-helpers';
import { runPublishReminders } from '../domains/content/publishing';

vi.mock('nodemailer', () => ({ default: { createTransport: () => ({ sendMail: async () => ({}) }) } }));

let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;
let project: string;
let brand: string;
let account: string;
let otherAccount: string;
const as = (key: string) => reqAs(users[key]!.cookie);
const id = (key: string) => users[key]!.userId;
const visitor = () => anon();
const tomorrow = () => new Date(Date.now() + 86_400_000).toISOString();

async function post(body: string, status: 'draft' | 'in_review' | 'approved' = 'in_review', extra: Record<string, unknown> = {}): Promise<any> {
  let item = await json(as('member').post('/content/items', { accountId: account, topic: `Topic ${body}`, publishAt: tomorrow(), parts: [{ body }], ...extra }));
  if (status !== 'draft') item = await json(as('member').post(`/content/items/${item.id}/submit`, { version: item.version }));
  if (status === 'approved') item = await json(as('owner').post(`/content/items/${item.id}/approve`, { version: item.version }));
  expect(item.status).toBe(status);
  return item;
}
const makeLink = (items: Array<{ id: string }>, extra: Record<string, unknown> = {}, by = 'member') =>
  as(by).post('/content/review-links', { itemIds: items.map((i) => i.id), ...extra });
const tokenOf = (link: { url: string }) => link.url.split('/r/')[1]!;
const page = async (token: string): Promise<any> => json(await visitor().get(`/r/${token}`));
const shown = async (token: string, itemId: string) => (await page(token)).items.find((i: any) => i.id === itemId);
const decide = async (token: string, item: { id: string; version: number; shown: string }, body: Record<string, unknown>) =>
  visitor().post(`/r/${token}/items/${item.id}/decision`, { version: item.version, shown: item.shown, ...body });
const card = async (itemId: string): Promise<any> => json(await as('member').get(`/content/items/${itemId}`));

beforeAll(async () => {
  await resetDb();
  users = await seedRolesAndUsers();
  const type = await json(as('owner').post('/project-types', { name: 'Marketing', revenueSource: 'none' }));
  project = (await json(as('owner').post('/projects', { name: 'Acme', key: 'ACM', projectTypeId: type.id }))).id;
  const beta = (await json(as('owner').post('/projects', { name: 'Beta', key: 'BET', projectTypeId: type.id }))).id;
  await addProjectMember(users, project, id('member'));
  await addProjectMember(users, project, id('guest'));
  await addProjectMember(users, project, id('sales'), 'viewer');
  const made = await json(as('owner').post('/content/brands', { projectId: project, name: 'Solovei', bannedWords: ['revolutionary'], accounts: [{ networkId: 'cnet_x', handle: '@solovei' }] }));
  brand = made.id;
  account = made.accounts[0].id;
  otherAccount = (await json(as('owner').post('/content/brands', { projectId: beta, name: 'Other', accounts: [{ networkId: 'cnet_x', handle: '@other' }] }))).accounts[0].id;
});

beforeEach(async () => {
  const { db } = getDb();
  await db.delete(schema.contentReviewLinks);
  await db.delete(schema.contentItems);
  await db.delete(schema.notifications);
});

describe('making a link', () => {
  it('takes publications of one brand that are in review, and answers with the address', async () => {
    const item = await post('One');
    const res = await makeLink([item], { label: 'Olha at Acme', expiresInDays: 7 });
    expect(res.status).toBe(201);
    const link = await json(res);
    expect(link).toMatchObject({ state: 'open', label: 'Olha at Acme', brand: { id: brand }, createdBy: { id: id('member') }, lastOpenedAt: null, items: [{ id: item.id, status: 'in_review' }] });
    expect(Math.round((Date.parse(link.expiresAt) - Date.now()) / 86_400_000)).toBe(7);
    const [row] = await getDb().db.select().from(schema.contentReviewLinks);
    expect(JSON.stringify(row)).not.toContain(tokenOf(link));
    // The trail of the brand tells of it, without the address.
    const trail = await (await as('owner').get(`/content/brands/${brand}/activity`)).text();
    expect(trail).toContain('review_link_created');
    expect(trail).not.toContain(tokenOf(link));
  });

  it('refuses a draft, and two brands in one link', async () => {
    expect((await makeLink([await post('Draft', 'draft')])).status).toBe(422);
    const other = await json(as('owner').post('/content/items', { accountId: otherAccount, publishAt: tomorrow(), topic: 'x', parts: [{ body: 'x' }] }));
    await json(as('owner').post(`/content/items/${other.id}/submit`, { version: other.version }));
    expect((await makeLink([await post('Mine'), other], {}, 'owner')).status).toBe(422);
  });

  it('is for members of the brand\'s project who write: not a viewer, a guest or a stranger, and a read-only token never gets the address', async () => {
    const item = await post('One');
    for (const who of ['sales', 'guest']) expect((await makeLink([item], {}, who)).status, who).toBe(403);
    const link = await json(makeLink([item]));
    expect((await as('guest').get('/content/review-links')).status).toBe(403);
    expect((await json(as('sales').get('/content/review-links'))).data).toEqual([]);
    expect((await as('sales').del(`/content/review-links/${link.id}`)).status).toBe(403);
    const minted = await json(as('member').post('/auth/tokens', { name: `ro-${ulid()}`, scopes: ['projects.read', 'projects.write'], readOnly: true }));
    const res = await app.request('/api/v1/content/review-links', { headers: { authorization: `Bearer ${minted.token}` } });
    expect(await res.text()).not.toContain(tokenOf(link));
  });
});

describe('the team\'s list', () => {
  it('never drops a link that still works behind newer dead ones', async () => {
    const item = await post('One');
    const live = await json(makeLink([item], { expiresInDays: 90 }));
    await getDb().db.insert(schema.contentReviewLinks).values(Array.from({ length: 120 }, (_, i) => ({
      id: ulid(), brandId: brand, tokenHash: `dead-${i}`, token: 'x', expiresAt: new Date(Date.now() + 86_400_000), revokedAt: new Date(), createdAt: new Date(Date.now() + i), createdBy: id('member'),
    })));
    const { data } = await json(as('member').get(`/content/review-links?brandId=${brand}`));
    expect(data[0]).toMatchObject({ id: live.id, state: 'open' });
    expect(data).toHaveLength(51);
  });
});

describe('the client\'s page', () => {
  it('shows what is in review of its publications as they will go out, and nothing internal', async () => {
    const [a, b, taken] = [await post('First', 'in_review', { type: 'thread', parts: [{ body: 'First' }, { body: 'Second part' }] }), await post('Another'), await post('Taken back')];
    const outside = await post('Not in the link');
    const link = await json(makeLink([a, b, taken]));
    await json(as('member').post(`/content/items/${a.id}/comments`, { body: 'The client must not see this' }));
    await json(as('member').post(`/content/items/${taken.id}/return`, { version: taken.version, comment: 'not yet' }));

    const res = await visitor().get(`/r/${tokenOf(link)}`);
    expect(res.headers.get('cache-control')).toContain('no-store');
    const text = await res.text();
    const got = JSON.parse(text);
    expect(got).toMatchObject({ brand: { name: 'Solovei' }, settled: 1 });
    expect(got.items.map((i: any) => i.id).sort()).toEqual([a.id, b.id].sort());
    expect(got.items.find((i: any) => i.id === a.id)).toMatchObject({ version: a.version, parts: [{ body: 'First' }, { body: 'Second part' }], account: { handle: '@solovei', network: { kind: 'x' } } });
    for (const secret of ['Topic', 'must not see', 'revolutionary', outside.id, taken.id, id('member'), 'Taken back']) expect(text, secret).not.toContain(secret);
    expect((await json(as('member').get(`/content/review-links?brandId=${brand}`))).data[0].lastOpenedAt).toBeTruthy();
  });

  it('answers the same 404 for an unknown, a revoked and an expired link, on the page and on a decision', async () => {
    const item = await post('One');
    const [revoked, expired] = [await json(makeLink([item])), await json(makeLink([item]))];
    const seen = await shown(tokenOf(revoked), item.id);
    const gone = await json(as('member').del(`/content/review-links/${revoked.id}`));
    expect(gone).toMatchObject({ state: 'revoked', url: null });
    await getDb().db.update(schema.contentReviewLinks).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(schema.contentReviewLinks.id, expired.id));
    const answers = [];
    for (const token of [tokenOf(revoked), tokenOf(expired), 'a'.repeat(43)]) {
      const read = await visitor().get(`/r/${token}`);
      expect(read.status).toBe(404);
      answers.push(await read.text());
      expect((await decide(token, seen, { decision: 'approve' })).status).toBe(404);
    }
    expect(new Set(answers.map((x) => JSON.parse(x).error.message)).size).toBe(1);
    expect((await card(item.id)).status).toBe('in_review');
  });
});

describe('deciding', () => {
  it('approves what the page showed, recorded as via the link with the typed name, and as nobody of the workspace', async () => {
    const item = await post('One');
    const link = await json(makeLink([item]));
    const seen = await shown(tokenOf(link), item.id);
    const res = await decide(tokenOf(link), seen, { decision: 'approve', name: ' Olha ' });
    expect(await json(res)).toEqual({ status: 'approved' });
    const now = await card(item.id);
    expect(now).toMatchObject({ status: 'approved', approvedBy: { id: null, name: 'Olha', via: 'client_link' }, snapshot: { parts: seen.parts } });
    const trail = (await json(as('member').get(`/content/items/${item.id}/activity`))).data;
    expect(trail[0]).toMatchObject({ action: 'approved', actorId: null });
    expect(JSON.stringify(trail[0])).toContain('Olha');
    const [ev] = await getDb().db.select().from(schema.events).where(eq(schema.events.aggregateId, item.id)).orderBy(desc(schema.events.id)).limit(1);
    expect(ev).toMatchObject({ type: 'content.approved', actorId: null });
    // Decided: off the page, and it cannot be decided again.
    expect(await page(tokenOf(link))).toMatchObject({ settled: 1, items: [] });
    const late = await decide(tokenOf(link), seen, { decision: 'return', comment: 'wait' });
    expect(late.status).toBe(409);
    // Nor does the page's visitor learn what the team did with it since.
    expect(await late.text()).not.toMatch(/approved|status/);
  });

  it('returns it with the client\'s words as plain text, and tells the writer and who sent the link', async () => {
    const item = await post('One');
    const link = await json(makeLink([item], {}, 'owner'));
    const seen = await shown(tokenOf(link), item.id);
    expect((await decide(tokenOf(link), seen, { decision: 'return' })).status).toBe(400);
    const words = 'Shorter, please\n\n![x](https://evil.example/pixel.png)';
    expect(await json(decide(tokenOf(link), seen, { decision: 'return', comment: words }))).toEqual({ status: 'draft' });
    const [comment] = (await json(as('member').get(`/content/items/${item.id}/comments`))).data;
    expect(comment).toMatchObject({ authorId: null, clientName: null, kind: 'review', reviewLinkId: link.id });
    expect(JSON.stringify(comment.body)).not.toContain('"image"');
    expect(JSON.stringify(comment.body)).toContain('![x](https://evil.example/pixel.png)');
    expect(await card(item.id)).toMatchObject({ status: 'draft', returned: true });
    await drainOutbox();
    for (const who of ['member', 'owner']) {
      expect((await json(as(who).get('/notifications'))).data.map((n: any) => n.type), who).toContain('content.returned');
    }
  });

  it('says in the bell and in the email which post came back, from whom and why', async () => {
    const item = await post('One');
    const link = await json(makeLink([item]));
    // Longer than the bell shows, with an emoji where it is cut.
    const words = `Shorter,\n\nplease ${'a'.repeat(143)}😀😀`;
    await json(decide(tokenOf(link), await shown(tokenOf(link), item.id), { decision: 'return', comment: words, name: 'Olha' }));
    await drainOutbox();
    const [bell] = (await json(as('member').get('/notifications'))).data;
    expect(bell).toMatchObject({ type: 'content.returned', entityRef: 'Solovei', payload: { title: 'Topic One', clientLink: { name: 'Olha' }, comment: `Shorter, please ${'a'.repeat(143)}😀` } });
    const [mail] = await getDb().db.select().from(schema.emailDeliveries).orderBy(desc(schema.emailDeliveries.createdAt)).limit(1);
    expect(mail).toMatchObject({ to: expect.stringContaining('member'), subject: 'Olha (via client link) returned a publication of Solovei with a correction' });
  });

  it('refuses what changed while the page was open: the text, or only the account\'s handle', async () => {
    const item = await post('One');
    const link = await json(makeLink([item]));
    const seen = await shown(tokenOf(link), item.id);
    await getDb().db.update(schema.contentAccounts).set({ handle: '@renamed' }).where(eq(schema.contentAccounts.id, account));
    expect((await decide(tokenOf(link), seen, { decision: 'approve' })).status).toBe(409);
    expect((await decide(tokenOf(link), seen, { decision: 'return', comment: 'no' })).status).toBe(409);
    expect((await json(as('member').get(`/content/items/${item.id}/comments`))).data).toEqual([]);
    await getDb().db.update(schema.contentAccounts).set({ handle: '@solovei' }).where(eq(schema.contentAccounts.id, account));

    const back = await json(as('member').post(`/content/items/${item.id}/return`, { version: item.version, comment: 'typo' }));
    const edited = await json(as('member').patch(`/content/items/${item.id}`, { version: back.version, parts: [{ body: 'Two' }] }));
    await json(as('member').post(`/content/items/${item.id}/submit`, { version: edited.version }));
    expect((await decide(tokenOf(link), seen, { decision: 'approve' })).status).toBe(409);
    expect((await card(item.id)).status).toBe('in_review');
    // The same link shows the corrected text once it is in review again.
    const again = await shown(tokenOf(link), item.id);
    expect(again.parts).toEqual([{ body: 'Two' }]);
    expect((await decide(tokenOf(link), again, { decision: 'approve' })).status).toBe(200);
  });

  it('says which channel it goes to, and refuses a decision made before that channel was connected', async () => {
    const item = await post('One');
    const link = await json(makeLink([item]));
    const before = await shown(tokenOf(link), item.id);
    expect(before.channel).toBeNull();
    await getDb().db.insert(schema.contentChannels).values({ accountId: account, kind: 'telegram', token: 'x', chatId: '-100500', title: 'Solovei UA', username: 'solovei_ua', botUsername: 'b', connectedAt: new Date() });
    try {
      expect((await decide(tokenOf(link), before, { decision: 'approve' })).status).toBe(409);
      const now = await shown(tokenOf(link), item.id);
      expect(now).toMatchObject({ version: before.version, channel: { title: 'Solovei UA', username: 'solovei_ua' } });
      expect(JSON.stringify(now)).not.toContain('100500');
      expect((await decide(tokenOf(link), now, { decision: 'approve' })).status).toBe(200);
    } finally {
      await getDb().db.delete(schema.contentChannels);
    }
  });

  it('decides only the link\'s own publications, and does not say what the team has not finished', async () => {
    const [mine, outside] = [await post('Mine'), await post('Outside')];
    const link = await json(makeLink([mine]));
    const seen = await shown(tokenOf(link), mine.id);
    expect((await decide(tokenOf(link), { ...seen, id: outside.id, version: outside.version }, { decision: 'approve' })).status).toBe(404);
    await getDb().db.update(schema.contentItems).set({ blocker: 'Waiting for legal' }).where(eq(schema.contentItems.id, mine.id));
    const res = await decide(tokenOf(link), await shown(tokenOf(link), mine.id), { decision: 'approve' });
    const text = await res.text();
    expect(res.status, text).toBe(422);
    expect(text).not.toMatch(/legal|blocker/i);
  });

  it('a revoke and a decision at the same moment end in one of the two, never both ways', async () => {
    const item = await post('One');
    const link = await json(makeLink([item]));
    const seen = await shown(tokenOf(link), item.id);
    const [res] = await Promise.all([decide(tokenOf(link), seen, { decision: 'approve' }), as('member').del(`/content/review-links/${link.id}`)]);
    expect([200, 404]).toContain(res.status);
    expect((await card(item.id)).status).toBe(res.status === 200 ? 'approved' : 'in_review');
  });

  it('reminds whoever sent the link when nobody else is there to publish what the client approved', async () => {
    const item = await post('One', 'in_review', { publishAt: new Date(Date.now() + 1500).toISOString() });
    const link = await json(makeLink([item], {}, 'owner'));
    // Its writer is an agent here: a person has to post it.
    await getDb().db.update(schema.contentItems).set({ createdBy: id('agent') }).where(eq(schema.contentItems.id, item.id));
    await getDb().db.update(schema.users).set({ actorType: 'agent' }).where(eq(schema.users.id, id('agent')));
    expect((await decide(tokenOf(link), await shown(tokenOf(link), item.id), { decision: 'approve' })).status).toBe(200);
    await getDb().db.update(schema.contentItems).set({ publishAt: new Date(Date.now() - 1000) }).where(eq(schema.contentItems.id, item.id));
    await runPublishReminders();
    await drainOutbox();
    expect((await json(as('owner').get('/notifications'))).data.map((n: any) => n.type)).toContain('content.publish_due');
  });

  it('says nothing about the client\'s approval itself, and tells the publisher once when it came after the time', async () => {
    const late = await post('Late', 'in_review', { publishAt: new Date(Date.now() - 30 * 3_600_000).toISOString() });
    const ahead = await post('Ahead');
    const link = await json(makeLink([late, ahead]));
    for (const i of [late, ahead]) expect((await decide(tokenOf(link), await shown(tokenOf(link), i.id), { decision: 'approve' })).status).toBe(200);
    await drainOutbox();
    const bell = async () => (await json(as('member').get('/notifications'))).data;
    expect(await bell()).toEqual([]);
    await runPublishReminders(new Date(Date.now() + 11 * 60_000));
    await drainOutbox();
    expect(await bell()).toMatchObject([{ type: 'content.publish_due', payload: { itemId: late.id, late: true } }]);
  });
});
