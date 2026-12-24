/**
 * Publishing to a Telegram channel (plan 2026-12-24-004, U5) against a mocked
 * Bot API: what is sent is the approved snapshot, once, and whatever cannot
 * be told apart from "sent" is never sent again.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, schema, eq, desc } from '@ordi/db';
import { ulid } from 'ulid';
import { resetDb, seedRolesAndUsers, reqAs, json, anon } from './helpers';
import { addProjectMember, drainOutbox } from './agents-helpers';
import { decrypt } from '../lib/crypto';
import { deliveriesSettled, runDeliveries } from '../domains/content/deliveries';
import { runPublishReminders } from '../domains/content/publishing';
import { channelRef, telegram } from '../domains/content/publishers/telegram';

vi.mock('nodemailer', () => ({ default: { createTransport: () => ({ sendMail: async () => ({}) }) } }));
vi.mock('../lib/s3', async (original) => ({
  ...(await original<typeof import('../lib/s3')>()),
  getObject: async () => ({ body: new Response('file bytes').body, contentType: 'image/png', contentLength: 10 }),
}));

const TOKEN = `123456789:${'A'.repeat(35)}`;
const CHAT = -1001234567890;
let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;
let brand: string;
let account: string;
let brandProject: string;
const as = (key: string) => reqAs(users[key]!.cookie);
const id = (key: string) => users[key]!.userId;
const minutes = (n: number) => new Date(Date.now() + n * 60_000);

// ── The mocked Bot API ──
type Sent = { method: string; body: Record<string, any> };
let calls: Sent[] = [];
/** What the next sends answer, in order; then each succeeds. */
let answers: Array<() => Response | Promise<Response>> = [];
let nextId = 100;
let chat: Record<string, unknown>;
let member: Record<string, unknown>;
/** Runs once, in the middle of a check of the channel. */
let beforeChat: (() => Promise<void>) | null = null;
const tg = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const refused = (code: number, description: string, parameters?: object) => () => tg({ ok: false, error_code: code, description, ...(parameters ? { parameters } : {}) }, code);
const realFetch = globalThis.fetch;

async function botApi(url: string, init: RequestInit): Promise<Response> {
  expect(url.startsWith(`https://api.telegram.org/bot${TOKEN}/`)).toBe(true);
  const method = url.split('/').pop()!;
  const body = init.body instanceof FormData
    ? Object.fromEntries([...init.body.entries()].map(([k, v]) => [k, typeof v === 'string' ? v : `file:${v.name}`]))
    : JSON.parse(String(init.body ?? '{}'));
  if (method === 'getMe') return tg({ ok: true, result: { id: 77, is_bot: true, username: 'ordi_test_bot' } });
  if (method === 'getChat') { const f = beforeChat; beforeChat = null; await f?.(); }
  if (method === 'getChat') return tg({ ok: true, result: chat });
  if (method === 'getChatMember') return tg({ ok: true, result: member });
  calls.push({ method, body });
  const answer = answers.shift();
  if (answer) return answer();
  const message = () => ({ message_id: nextId++, chat: { id: chat.id, username: chat.username } });
  return tg({ ok: true, result: method === 'sendMediaGroup' ? [message(), message()] : message() });
}

async function approved(parts: string[], at: Date = minutes(-1), extra: Record<string, unknown> = {}): Promise<any> {
  const item = await json(as('member').post('/content/items', {
    accountId: account, topic: parts[0]!.slice(0, 20), type: parts.length > 1 ? 'thread' : 'post', publishAt: at.toISOString(), parts: parts.map((body) => ({ body })), ...extra,
  }));
  const sent = await json(as('member').post(`/content/items/${item.id}/submit`, { version: item.version }));
  const done = await json(as('owner').post(`/content/items/${item.id}/approve`, { version: sent.version }));
  expect(done.status).toBe('approved');
  return done;
}
const card = async (itemId: string) => json(await as('member').get(`/content/items/${itemId}`));
const connect = (body: Record<string, unknown> = {}) => as('member').put(`/content/accounts/${account}/channel`, { token: TOKEN, channel: '@solovei_ua', ...body });
const settle = async (itemId: string, answer: Record<string, unknown>) => as('member').post(`/content/items/${itemId}/delivery/settle`, { attempt: (await card(itemId)).delivery.attempt, ...answer });
const publishNow = async (item: { id: string; snapshotHash: string }) => {
  const res = await as('member').post(`/content/items/${item.id}/publish-now`, { snapshotHash: item.snapshotHash });
  await deliveriesSettled();
  return res;
};
/** The minute after a wait is over. */
const laterRun = () => runDeliveries(minutes(20));

beforeAll(async () => {
  await resetDb();
  users = await seedRolesAndUsers();
  const type = await json(as('owner').post('/project-types', { name: 'Marketing', revenueSource: 'none' }));
  const project = (await json(as('owner').post('/projects', { name: 'Acme', key: 'ACM', projectTypeId: type.id }))).id;
  brandProject = project;
  await addProjectMember(users, project, id('member'));
  await addProjectMember(users, project, id('guest'));
  const made = await json(as('owner').post('/content/brands', {
    projectId: project, name: 'Solovei', accounts: [{ networkId: 'cnet_telegram', handle: '@solovei_ua' }, { networkId: 'cnet_x', handle: '@solovei' }],
  }));
  brand = made.id;
  account = made.accounts[0].id;
  globalThis.fetch = ((u: string, init: RequestInit) => botApi(String(u), init)) as typeof fetch;
});
afterAll(() => { globalThis.fetch = realFetch; });

beforeEach(async () => {
  const { db } = getDb();
  await db.delete(schema.contentItems);
  await db.delete(schema.contentChannels);
  await db.delete(schema.notifications);
  calls = [];
  answers = [];
  chat = { id: CHAT, type: 'channel', title: 'Solovei UA', username: 'solovei_ua' };
  member = { status: 'administrator', can_post_messages: true };
});

describe('connecting a channel', () => {
  it('checks the bot and the channel, keeps the token encrypted and never shows it', async () => {
    const res = await connect();
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text).channel).toMatchObject({ kind: 'telegram', title: 'Solovei UA', username: 'solovei_ua', botUsername: 'ordi_test_bot' });
    const [row] = await getDb().db.select().from(schema.contentChannels);
    expect(row!.token).not.toContain('AAAA');
    expect(decrypt(row!.token!)).toBe(TOKEN);
    const shown = text + await (await as('member').get('/content/brands')).text() + await (await as('owner').get(`/content/brands/${brand}/activity`)).text();
    expect(shown).not.toContain('AAAA');
    // A guest of the project is not told how the brand publishes.
    expect(await (await as('guest').get('/content/brands')).text()).not.toContain('ordi_test_bot');
  });

  it('says what to do when the bot cannot post there', async () => {
    member = { status: 'administrator', can_post_messages: false };
    const res = await connect();
    expect(res.status).toBe(422);
    expect((await json(res)).error.message).toBe('@ordi_test_bot cannot post in Solovei UA. Make it an administrator who can post messages.');
    chat = { id: 5, type: 'private' };
    expect((await json(await connect())).error.message).toMatch(/is not a channel/);
    expect((await connect({ token: 'not-a-token' })).status).toBe(400);
    expect((await as('guest').put(`/content/accounts/${account}/channel`, { token: TOKEN, channel: '@solovei_ua' })).status).toBe(403);
    const x = (await json(as('owner').get(`/content/brands/${brand}`))).accounts[1].id;
    expect((await as('member').put(`/content/accounts/${x}/channel`, { token: TOKEN, channel: '@solovei_ua' })).status).toBe(422);
  });

  it('keeps a saved token with its channel: another one needs the token pasted again', async () => {
    await connect();
    expect((await connect({ token: undefined })).status).toBe(200);
    chat = { id: CHAT - 5, type: 'channel', title: 'Another client', username: 'other_client' };
    const res = await connect({ token: undefined, channel: '@other_client' });
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).toContain('Paste the bot token to connect another channel');
    expect(text).not.toContain('Another client');
    expect((await getDb().db.select().from(schema.contentChannels))[0]!.chatId).toBe(String(CHAT));
  });

  it('does not write a saved token back over a disconnect made while Telegram was being asked', async () => {
    await connect();
    beforeChat = async () => { await as('member').del(`/content/accounts/${account}/channel`); };
    expect((await connect({ token: undefined })).status).toBe(409);
    expect((await getDb().db.select().from(schema.contentChannels))[0]!.token).toBeNull();
  });

  it('withdraws the approvals when it is connected to another channel, and only then', async () => {
    await connect();
    const item = await approved(['Text'], minutes(60));
    await connect(); // the same one again, say with a new token
    expect((await card(item.id)).status).toBe('approved');
    expect(await json(await as('member').del(`/content/accounts/${account}/channel`))).toMatchObject({ handle: '@solovei_ua', channel: null });
    expect(await card(item.id)).toMatchObject({ status: 'approved', delivery: null });
    chat = { id: CHAT - 1, type: 'channel', title: 'Another', username: 'another' };
    await connect({ channel: '@another' });
    expect((await card(item.id)).status).toBe('draft');
  });

  it('reads a channel as people paste it', () => {
    expect(['@name_1', 'name_1', 't.me/name_1', 'https://t.me/s/name_1/', '-1001234567890'].map(channelRef)).toEqual(['@name_1', '@name_1', '@name_1', '@name_1', '-1001234567890']);
    expect(['https://evil.test/name', 'a b', '12'].map(channelRef)).toEqual([null, null, null]);
  });
});

describe('what a snapshot takes', () => {
  const file = (mime: string, size = 1000) => ({ fileKey: 'k', filename: `f.${mime.split('/')[1]}`, mime, size });
  const plan = (parts: string[], files: ReturnType<typeof file>[] = [], type = 'post') => telegram.plan({ type, parts: parts.map((body) => ({ body })) }, files);

  it('puts the media with the first part, and a long text after them', () => {
    expect(plan(['Hi'])).toMatchObject({ steps: [{ method: 'sendMessage', text: 'Hi' }] });
    expect(plan(['Hi', 'Two'], [file('image/png')], 'thread')).toMatchObject({ steps: [{ method: 'sendPhoto', text: 'Hi' }, { method: 'sendMessage', text: 'Two' }] });
    const long = 'x'.repeat(1025);
    expect(plan([long], [file('image/png'), file('video/mp4')])).toMatchObject({ steps: [{ method: 'sendMediaGroup', text: '' }, { method: 'sendMessage', text: long }] });
  });

  it('says beforehand what Telegram would refuse', () => {
    expect(plan(['x'.repeat(4097)])).toEqual({ problem: { code: 'part_too_long', part: 1, length: 4097, limit: 4096 } });
    expect(plan(['Hi'], [], 'comment')).toEqual({ problem: { code: 'type', type: 'comment' } });
    expect(plan(['Hi'], [file('image/png'), file('application/pdf')])).toEqual({ problem: { code: 'mixed_media' } });
    expect(plan(['Hi'], [file('image/png', 11 * 1024 * 1024)])).toEqual({ problem: { code: 'file_too_big', filename: 'f.png', limitMb: 10 } });
    expect(plan(['Hi'], Array.from({ length: 11 }, () => file('image/png')))).toEqual({ problem: { code: 'too_many_media', count: 11, limit: 10 } });
  });
});

describe('sending', () => {
  beforeEach(async () => { await connect(); });

  it('sends the approved text as it is, at its time, once, and marks it published with its link', async () => {
    const text = 'New: <b>not bold</b> & *not italic*\n\nhttps://ordi.test';
    const item = await approved([text, 'Second'], minutes(-1));
    const later = await approved(['Later'], minutes(30));
    expect((await card(later.id)).delivery).toMatchObject({ state: 'scheduled', channel: { title: 'Solovei UA' }, canPublishNow: true });
    // It is on the list, and nobody's job.
    expect(await json(as('member').get('/content/publish-queue'))).toMatchObject({ due: expect.arrayContaining([expect.objectContaining({ id: item.id, delivery: expect.objectContaining({ state: 'scheduled' }) })]), yours: [] });
    // Two workers in the same minute.
    await Promise.all([runDeliveries(), runDeliveries()]);
    await runDeliveries();
    expect(calls).toEqual([
      { method: 'sendMessage', body: { chat_id: String(CHAT), text } },
      { method: 'sendMessage', body: { chat_id: String(CHAT), text: 'Second' } },
    ]);
    const done = await card(item.id);
    expect(done).toMatchObject({ status: 'published', delivery: { state: 'published', sent: 2, steps: 2 } });
    expect(done.publishedUrl).toMatch(/^https:\/\/t\.me\/solovei_ua\/\d+$/);
    expect((await card(later.id)).status).toBe('approved');
    // Nobody is asked to publish by hand what ordi sends.
    await runPublishReminders();
    await drainOutbox();
    expect(await getDb().db.select().from(schema.notifications).where(eq(schema.notifications.type, 'content.publish_due'))).toEqual([]);
  });

  it('sends the pinned media with the text under them', async () => {
    const { db } = getDb();
    const item = await approved(['Look'], minutes(30));
    const asset = ulid();
    await db.insert(schema.contentAssets).values({ id: asset, brandId: brand, type: 'cover', title: 'Cover', createdBy: id('member') });
    const attachment = ulid();
    await db.insert(schema.attachments).values({ id: attachment, fileKey: 'k/cover.png', filename: 'cover.png', size: 10, mime: 'image/png', createdBy: id('member') });
    const version = ulid();
    await db.insert(schema.contentAssetVersions).values({ id: version, assetId: asset, versionNo: 1, attachmentId: attachment, createdBy: id('member') });
    const withMedia = await json(as('member').post(`/content/items/${item.id}/assets`, { version: item.version, assetVersionId: version }));
    expect(withMedia.status).toBe('draft');
    const sent = await json(as('member').post(`/content/items/${item.id}/submit`, { version: withMedia.version }));
    const again = await json(as('owner').post(`/content/items/${item.id}/approve`, { version: sent.version }));
    await as('member').post(`/content/items/${item.id}/publish-now`, { snapshotHash: again.snapshotHash });
    await deliveriesSettled();
    expect(calls).toEqual([{ method: 'sendPhoto', body: { chat_id: String(CHAT), photo: 'file:cover.png', caption: 'Look' } }]);
    expect((await card(item.id)).status).toBe('published');
  });

  it('says before the approval what it leads to: at its time, at once, or a person\'s click', async () => {
    const waiting = async (at: Date) => {
      const item = await json(as('member').post('/content/items', { accountId: account, topic: 'x', publishAt: at.toISOString(), parts: [{ body: 'x' }] }));
      return json(as('member').post(`/content/items/${item.id}/submit`, { version: item.version }));
    };
    const [ahead, justPassed, late] = [await waiting(minutes(60)), await waiting(minutes(-30)), await waiting(minutes(-90))];
    expect(ahead.delivery).toMatchObject({ state: 'planned', reason: null });
    expect(justPassed.delivery).toMatchObject({ state: 'planned', reason: 'at_once' });
    expect(late.delivery).toMatchObject({ state: 'planned', reason: 'late' });
    // The client's page promises the same.
    const link = await json(as('member').post('/content/review-links', { itemIds: [ahead.id, justPassed.id, late.id] }));
    const page = await json(anon().get(`/r/${link.url.split('/r/')[1]}`));
    const channel = (itemId: string) => page.items.find((i: any) => i.id === itemId).channel;
    expect([channel(ahead.id)?.atOnce, channel(justPassed.id)?.atOnce, channel(late.id)]).toEqual([false, true, null]);

    // And it is so: approved, the second goes out, the third waits and its publisher hears of it.
    for (const item of [ahead, justPassed, late]) expect((await as('owner').post(`/content/items/${item.id}/approve`, { version: item.version })).status).toBe(200);
    await runDeliveries();
    expect((await card(justPassed.id)).status).toBe('published');
    expect((await card(ahead.id)).status).toBe('approved');
    expect((await card(late.id)).delivery).toMatchObject({ state: 'manual', reason: 'late', canPublishNow: true });
    expect((await runPublishReminders(minutes(11))).reminded).toBe(1);

    // Approved in the last minute of the hour, it still goes out with the next run.
    const lastMinute = await approved(['Just in time'], minutes(-59.5));
    await runDeliveries(minutes(1));
    expect((await card(lastMinute.id)).status).toBe('published');
  });

  it('does not send what was approved before the channel was connected, or is over an hour late, until a person says so', async () => {
    const { db } = getDb();
    const early = await approved(['Early'], minutes(-1));
    await db.update(schema.contentChannels).set({ connectedAt: minutes(1) });
    const late = await approved(['Late'], minutes(-61));
    await runDeliveries();
    expect(calls).toEqual([]);
    expect((await card(early.id)).delivery).toMatchObject({ state: 'manual', reason: 'before_connect', canPublishNow: true });
    await db.update(schema.contentChannels).set({ connectedAt: minutes(-60) });
    expect((await card(late.id)).delivery).toMatchObject({ state: 'manual', reason: 'late' });
    // So whoever publishes hears that it waits for them; the other one ordi sends itself.
    expect((await runPublishReminders(minutes(11))).reminded).toBe(1);

    expect((await as('member').post(`/content/items/${late.id}/publish-now`, { snapshotHash: 'f'.repeat(64) })).status).toBe(409);
    expect((await as('guest').post(`/content/items/${late.id}/publish-now`, { snapshotHash: late.snapshotHash })).status).toBe(403);
    const now = await json(as('member').post(`/content/items/${late.id}/publish-now`, { snapshotHash: late.snapshotHash }));
    expect(['sending', 'published']).toContain(now.delivery.state);
    await deliveriesSettled();
    expect(calls).toHaveLength(1);
    expect((await as('member').post(`/content/items/${late.id}/publish-now`, { snapshotHash: late.snapshotHash })).status).toBe(409);
  });

  it('tries again only what Telegram did not take, and when it says to', async () => {
    const item = await approved(['Busy']);
    answers = [
      refused(429, 'Too Many Requests: retry after 30', { retry_after: 30 }),
      () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); },
    ];
    await runDeliveries();
    expect((await card(item.id)).delivery).toMatchObject({ state: 'waiting', sent: 0, error: 'Too Many Requests: retry after 30' });
    await runDeliveries();
    expect(calls).toHaveLength(1); // not before the 30 seconds are over
    await laterRun();
    expect((await card(item.id)).delivery).toMatchObject({ state: 'waiting', error: 'Telegram could not be reached' });
    await laterRun();
    expect(calls).toHaveLength(3);
    expect((await card(item.id)).status).toBe('published');
  });

  it('never sends again what may be there: a person looks and settles it', async () => {
    const item = await approved(['Maybe', 'Rest']);
    answers = [() => { throw new TypeError('terminated'); }];
    await runDeliveries();
    await laterRun();
    expect(calls).toHaveLength(1);
    expect((await card(item.id)).delivery).toMatchObject({ state: 'unknown', sent: 0, steps: 2, canPublishNow: false });
    await drainOutbox();
    expect(await getDb().db.select({ to: schema.notifications.userId }).from(schema.notifications).where(eq(schema.notifications.type, 'content.publish_failed'))).toEqual([{ to: id('member') }]);
    // Until then it can be neither sent again nor changed.
    expect((await as('member').post(`/content/items/${item.id}/publish-now`, { snapshotHash: item.snapshotHash })).status).toBe(422);
    expect((await as('member').patch(`/content/items/${item.id}`, { version: item.version, parts: [{ body: 'Other' }] })).status).toBe(422);
    expect((await as('member').post(`/content/items/${item.id}/pause`, { version: item.version })).status).toBe(422);
    // It is there: the rest goes on after it.
    await settle(item.id, { outcome: 'posted', url: 'https://t.me/solovei_ua/9' });
    await as('member').post(`/content/items/${item.id}/publish-now`, { snapshotHash: item.snapshotHash });
    await deliveriesSettled();
    expect(calls.map((c) => c.body.text)).toEqual(['Maybe', 'Rest']);
    expect(await card(item.id)).toMatchObject({ status: 'published', publishedUrl: 'https://t.me/solovei_ua/9' });
  });

  it('counts a 5xx and an answer it cannot read as "maybe"', async () => {
    for (const answer of [refused(502, 'Bad Gateway'), () => new Response('<html>', { status: 200 })]) {
      const item = await approved(['Five hundred']);
      answers = [answer];
      await runDeliveries();
      expect((await card(item.id)).delivery.state).toBe('unknown');
      const settled = await json(settle(item.id, { outcome: 'missing' }));
      expect(settled.delivery).toMatchObject({ state: 'failed', canPublishNow: true });
    }
    expect(calls).toHaveLength(2);
  });

  it('stops at a refusal, keeps what went out, and goes on from there without repeating it', async () => {
    const item = await approved(['One', 'Two', 'Three']);
    answers = [() => tg({ ok: true, result: { message_id: 1, chat: { id: CHAT, username: 'solovei_ua' } } }), refused(403, 'Forbidden: bot is not a member')];
    await runDeliveries();
    const failed = await card(item.id);
    expect(failed.delivery).toMatchObject({ state: 'failed', sent: 1, steps: 3, links: ['https://t.me/solovei_ua/1'], canPublishNow: true });
    expect(failed.delivery.error).toMatch(/may no longer post in the channel/);
    await laterRun();
    expect(calls).toHaveLength(2);
    // Disconnected meanwhile, the card still says what is there.
    const token = (await getDb().db.select().from(schema.contentChannels))[0]!.token;
    await getDb().db.update(schema.contentChannels).set({ token: null });
    expect((await card(item.id)).delivery).toMatchObject({ state: 'failed', sent: 1, canPublishNow: false });
    await getDb().db.update(schema.contentChannels).set({ token });
    // A part of it is in the channel, so the text holds until that is settled.
    expect((await as('member').patch(`/content/items/${item.id}`, { version: item.version, parts: [{ body: 'Other' }] })).status).toBe(422);
    await as('member').post(`/content/items/${item.id}/publish-now`, { snapshotHash: item.snapshotHash });
    await deliveriesSettled();
    expect(calls.map((c) => c.body.text)).toEqual(['One', 'Two', 'Two', 'Three']);
    expect(await card(item.id)).toMatchObject({ status: 'published', publishedUrl: 'https://t.me/solovei_ua/1' });
  });

  it('frees a publication whose posts a person removed', async () => {
    const item = await approved(['One', 'Two']);
    answers = [() => tg({ ok: true, result: { message_id: 1, chat: { id: CHAT, username: 'solovei_ua' } } }), refused(400, 'Bad Request: message is too long')];
    await runDeliveries();
    await settle(item.id, { outcome: 'removed' });
    const edited = await json(as('member').patch(`/content/items/${item.id}`, { version: item.version, parts: [{ body: 'Other' }] }));
    expect(edited).toMatchObject({ status: 'draft', delivery: { state: 'planned' } });
  });

  it('takes over a run that died: goes on when nothing was on its way, asks a person when something was', async () => {
    const { db } = getDb();
    const plant = async (text: string, sendingStep: number | null) => {
      const item = await approved([text], minutes(30));
      const [approval] = await db.select().from(schema.contentItemApprovals).where(eq(schema.contentItemApprovals.itemId, item.id)).orderBy(desc(schema.contentItemApprovals.createdAt));
      await db.insert(schema.contentDeliveries).values({
        id: ulid(), approvalId: approval!.id, itemId: item.id, accountId: account, chatId: String(CHAT), lease: 'dead', leasedAt: minutes(-11), steps: 1, sendingStep,
      });
      return item.id;
    };
    const before = await plant('Before the request', null);
    const during = await plant('During the request', 0);
    // While it is held, an edit is refused; another account's publications are not touched.
    expect((await as('member').patch(`/content/items/${before}`, { version: (await card(before)).version, topic: 'x' })).status).toBe(422);
    await runDeliveries();
    expect(calls.map((c) => c.body.text)).toEqual(['Before the request']);
    expect((await card(before)).status).toBe('published');
    expect((await card(during)).delivery).toMatchObject({ state: 'unknown', error: 'ordi stopped while it was sending this' });
  });

  it('drops a waiting one that was changed: the new text goes only with its own approval', async () => {
    const item = await approved(['Old words']);
    answers = [refused(429, 'Too Many Requests', { retry_after: 5 })];
    await runDeliveries();
    const draft = await json(as('member').patch(`/content/items/${item.id}`, { version: item.version, parts: [{ body: 'New words' }] }));
    expect(draft.status).toBe('draft');
    await laterRun();
    expect(calls).toHaveLength(1);
    const sent = await json(as('member').post(`/content/items/${item.id}/submit`, { version: draft.version }));
    await as('owner').post(`/content/items/${item.id}/approve`, { version: sent.version });
    await runDeliveries();
    expect(calls.map((c) => c.body.text)).toEqual(['Old words', 'New words']);
  });

  it('is not sent when it was marked published by hand, paused, or its token is gone', async () => {
    const byHand = await approved(['By hand']);
    await as('member').post(`/content/items/${byHand.id}/published`, { url: 'https://t.me/solovei_ua/5', snapshotHash: byHand.snapshotHash });
    const paused = await approved(['Paused']);
    await as('member').post(`/content/items/${paused.id}/pause`, { version: paused.version });
    await runDeliveries();
    expect(calls).toEqual([]);
    await approved(['No channel']);
    await as('member').del(`/content/accounts/${account}/channel`);
    await runDeliveries();
    expect(calls).toEqual([]);
  });

  it('does not try again for an account put away or a brand deleted meanwhile', async () => {
    const { db } = getDb();
    for (const [away, back] of [
      [() => db.update(schema.contentAccounts).set({ archivedAt: new Date() }).where(eq(schema.contentAccounts.id, account)), () => db.update(schema.contentAccounts).set({ archivedAt: null }).where(eq(schema.contentAccounts.id, account))],
      [() => db.update(schema.contentBrands).set({ deletedAt: new Date() }), () => db.update(schema.contentBrands).set({ deletedAt: null })],
    ] as const) {
      calls = [];
      const item = await approved(['Waiting']);
      answers = [refused(429, 'Too Many Requests', { retry_after: 5 })];
      await runDeliveries();
      await away();
      await laterRun();
      await back();
      expect(calls).toHaveLength(1);
      expect((await card(item.id)).delivery).toMatchObject({ state: 'failed', error: 'Its account, brand or project is no longer in use' });
    }
  });

  it('does not send one moved to another day while the job was busy with the one before it', async () => {
    const first = await approved(['First'], minutes(-2));
    const moved = await approved(['Moved'], minutes(-1));
    answers = [async () => {
      const edited = await json(as('member').patch(`/content/items/${moved.id}`, { version: moved.version, publishAt: minutes(24 * 60).toISOString() }));
      const sent = await json(as('member').post(`/content/items/${moved.id}/submit`, { version: edited.version }));
      expect((await as('owner').post(`/content/items/${moved.id}/approve`, { version: sent.version })).status).toBe(200);
      return tg({ ok: true, result: { message_id: 5, chat: { id: CHAT, username: 'solovei_ua' } } });
    }];
    await runDeliveries();
    expect(calls.map((c) => c.body.text)).toEqual(['First']);
    expect((await card(first.id)).status).toBe('published');
    expect((await card(moved.id)).delivery).toMatchObject({ state: 'scheduled' });
  });

  it('refuses an answer about an earlier attempt', async () => {
    const item = await approved(['Twice in doubt']);
    const lost = () => { throw new TypeError('terminated'); };
    answers = [lost, lost];
    await runDeliveries();
    const seen = (await card(item.id)).delivery.attempt;
    expect((await settle(item.id, { outcome: 'missing' })).status).toBe(200);
    await publishNow(item);
    // The second person answers what they saw before the retry.
    const stale = await as('member').post(`/content/items/${item.id}/delivery/settle`, { outcome: 'missing', attempt: seen });
    expect(stale.status).toBe(409);
    expect((await card(item.id)).delivery.state).toBe('unknown');
    expect(calls).toHaveLength(2);
  });

  it('does not take a retry up again after the channel was disconnected, or after ordi was down for long', async () => {
    const item = await approved(['Waiting']);
    answers = [refused(429, 'Too Many Requests', { retry_after: 5 })];
    await runDeliveries();
    await as('member').del(`/content/accounts/${account}/channel`);
    await connect();
    await laterRun();
    expect(calls).toHaveLength(1);
    expect((await card(item.id)).delivery).toMatchObject({ state: 'failed', error: 'The channel was disconnected', canPublishNow: true });

    const other = await approved(['Down']);
    answers = [refused(429, 'Too Many Requests', { retry_after: 5 })];
    await runDeliveries();
    await runDeliveries(minutes(120));
    expect(calls).toHaveLength(2);
    expect((await card(other.id)).delivery).toMatchObject({ state: 'failed', error: 'ordi was not running when it should have tried again' });
  });

  it('stops between two messages when the account is put away, and leaves a slow run that came back alone', async () => {
    const { db } = getDb();
    const item = await approved(['One', 'Two']);
    answers = [async () => {
      expect((await as('member').patch(`/content/accounts/${account}`, { archived: true })).status).toBe(200);
      // Another worker found the run silent a moment ago; it has answered since.
      await runDeliveries();
      return tg({ ok: true, result: { message_id: 6, chat: { id: CHAT, username: 'solovei_ua' } } });
    }];
    await runDeliveries();
    expect(calls.map((c) => c.body.text)).toEqual(['One']);
    expect((await card(item.id)).delivery).toMatchObject({ state: 'failed', sent: 1, canPublishNow: false });
    await db.update(schema.contentAccounts).set({ archivedAt: null }).where(eq(schema.contentAccounts.id, account));
    expect((await card(item.id)).delivery.canPublishNow).toBe(true);
  });

  it('does not count a video Telegram still has to process as posted', async () => {
    const item = await approved(['Video', 'After it']);
    answers = [() => tg({ ok: true, result: { message_id: 0, chat: { id: CHAT, username: 'solovei_ua' } } })];
    await runDeliveries();
    expect(calls).toHaveLength(1);
    expect((await card(item.id)).delivery).toMatchObject({ state: 'unknown', sent: 0 });
  });

  it('keeps a connected network a Telegram one', async () => {
    expect((await as('owner').patch('/content/networks/cnet_telegram', { kind: 'other' })).status).toBe(422);
    expect((await as('owner').patch('/content/networks/cnet_telegram', { name: 'Telegram' })).status).toBe(200);
  });

  it('tells a person when one assigned to an agent fails', async () => {
    await addProjectMember(users, brandProject, id('agent'));
    await getDb().db.update(schema.users).set({ actorType: 'agent' }).where(eq(schema.users.id, id('agent')));
    await approved(['By an agent'], minutes(-1), { assigneeId: id('agent') });
    answers = [refused(400, 'Bad Request')];
    await runDeliveries();
    await drainOutbox();
    expect(await getDb().db.select({ to: schema.notifications.userId }).from(schema.notifications).where(eq(schema.notifications.type, 'content.publish_failed'))).toEqual([{ to: id('member') }]);
  });

  it('never puts the token into an error', async () => {
    const item = await approved(['Leaky']);
    answers = [refused(400, `Bad Request at /bot${TOKEN}/sendMessage`)];
    await runDeliveries();
    const text = JSON.stringify(await card(item.id)) + JSON.stringify(await json(as('member').get(`/content/items/${item.id}/activity`)));
    expect(text).toContain('Bad Request at /bot***');
    expect(text).not.toContain('AAAA');
  });
});
