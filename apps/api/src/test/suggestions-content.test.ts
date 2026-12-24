/** The content checks (plan 2026-12-24-003, U2): a publication about to go out unapproved, and a week with nothing in it. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { schema, eq, sql } from '@ordi/db';
import { ulid } from 'ulid';
import { contentDueNotApproved } from '../domains/suggestions/checks/content-due-not-approved';
import { contentEmptyWeek } from '../domains/suggestions/checks/content-empty-week';
import { THU, accept, asWritten, cardOf, daysAgo, db, dismiss, found, idOf, inDays, listOf, listening, pass, project, speak, start, users } from './suggestions-helpers';
import type { SuggestionCheck } from '../domains/suggestions/check';
import { leadUnanswered } from '../domains/suggestions/checks/lead-unanswered';
import { salesStalled } from '../domains/suggestions/checks/sales-stalled';
import { taskDueNotStarted } from '../domains/suggestions/checks/task-due-not-started';
import { taskStuckInReview } from '../domains/suggestions/checks/task-stuck-in-review';
import { json, reqAs } from './helpers';

const server = listening();
beforeAll(() => server.start());
afterAll(() => server.stop());

const FRI = new Date('2026-12-25T10:00:00Z');
/** Friday, 10:00 in Kyiv. */
const TOMORROW = new Date('2026-12-25T08:00:00Z');
let brand: string;
let telegram: string;
let x: string;

/** The brand's project: the manager leads it, the owner made it, the member writes. */
async function world(over: Parameters<typeof project>[0] = {}, members: Parameters<typeof project>[1] = { owner: 'admin', member: 'member' }, brandOver: Partial<typeof schema.contentBrands.$inferInsert> = {}) {
  for (const t of ['suggestions', 'content_ideas', 'content_items', 'content_accounts', 'content_brands', 'projects', 'activity_log', 'events']) await db().execute(sql.raw(`delete from ${t}`));
  const p = await project({ key: 'SMM', name: 'Solovei content', leadId: idOf('manager'), ...over }, members);
  brand = ulid(); telegram = ulid(); x = ulid();
  await db().insert(schema.contentBrands).values({ id: brand, projectId: p, name: 'Solovei', createdBy: idOf('owner'), bannedSymbols: ['—'], ...brandOver });
  await db().insert(schema.contentAccounts).values([
    { id: telegram, brandId: brand, networkId: 'cnet_telegram', handle: '@solovei', position: 1 }, { id: x, brandId: brand, networkId: 'cnet_x', handle: '@solovei', position: 2 },
  ]);
}

type ItemRow = Partial<typeof schema.contentItems.$inferInsert>;
async function item(over: ItemRow = {}, parts: string[] = ['Calls, analysed.']): Promise<string> {
  const id = ulid();
  await db().insert(schema.contentItems).values({
    id, brandId: brand, accountId: telegram, status: 'in_review', publishAt: TOMORROW, topic: 'What a good call sounds like',
    createdBy: idOf('member'), createdAt: daysAgo(4), updatedAt: daysAgo(2), ...over,
  });
  for (const [i, body] of parts.entries()) await db().insert(schema.contentItemParts).values({ id: ulid(), itemId: id, position: i, body });
  return id;
}
const statusOf = async (id: string) => (await db().select().from(schema.contentItems).where(eq(schema.contentItems.id, id)))[0]!.status;
const idea = async (topic: string, priority: string, over: Partial<typeof schema.contentIdeas.$inferInsert> = {}): Promise<string> => {
  const id = ulid();
  await db().insert(schema.contentIdeas).values({ id, brandId: brand, topic, priority, ...over });
  return id;
};

describe('a publication about to go out unapproved', () => {
  beforeEach(async () => { await start(contentDueNotApproved); await world(); });

  it('goes to the approver with its exact text, and approving freezes that text', async () => {
    const id = await item({}, ['First.\n\nLine two.', 'Second part.']);
    const card = await cardOf('manager');
    expect(card).toMatchObject({ kind: 'content_due_not_approved', title: 'Goes out tomorrow, waits for your approval: What a good call sounds like', href: `/content?item=${id}` });
    expect(card.reasons[0]!.text).toBe('Solovei · tomorrow, 08:00 · Telegram @solovei');
    expect(card.actions).toMatchObject([{ id: 'approve', label: 'Approve', preview: { kind: 'text', text: 'First.\n\nLine two.\n\n· · ·\n\nSecond part.' } }]);
    const after = await accept('manager', card);
    expect(after.outcome).toMatchObject({ state: 'done', text: 'Approved.', href: `/content?item=${id}` });
    expect(await statusOf(id)).toBe('approved');
    const [approval] = await db().select().from(schema.contentItemApprovals);
    expect(approval).toMatchObject({ itemId: id, approverId: idOf('manager'), snapshot: { parts: [{ body: 'First.\n\nLine two.' }, { body: 'Second part.' }] } });
    await pass();
    expect(await listOf('manager')).toEqual([]);
  });

  it('says before the click that ordi publishes it by itself, only where it does', async () => {
    const card = async () => (await cardOf('manager')).reasons.map((r) => r.text);
    const said = 'Once approved, ordi publishes to “Solovei news” by itself';
    const id = await item();
    expect(await card()).not.toContain(said);
    await db().insert(schema.contentChannels).values({ accountId: telegram, kind: 'telegram', token: 'sealed', chatId: '-1001', title: 'Solovei news', botUsername: 'solovei_bot' });
    await db().update(schema.contentItems).set({ topic: 'Now connected' }).where(eq(schema.contentItems.id, id));
    expect(await card()).toContain(said);
    // A comment under somebody's post is never sent by a bot.
    await db().update(schema.contentItems).set({ type: 'comment', targetUrl: 'https://t.me/other/1' }).where(eq(schema.contentItems.id, id));
    expect(await card()).not.toContain(said);
  });

  it('refuses the click when the text has changed since the card was read', async () => {
    const id = await item();
    const card = await cardOf('manager');
    const as = reqAs(users.member!.cookie);
    const { version } = await json(as.get(`/content/items/${id}`));
    expect((await as.patch(`/content/items/${id}`, { version, parts: [{ body: 'Something else entirely.' }] })).status).toBe(200);
    await expect(accept('manager', card)).rejects.toMatchObject({ code: 'version_conflict' });
    expect(await statusOf(id)).toBe('in_review');
    expect((await listOf('manager'))[0]!.actions[0]!.preview).toMatchObject({ text: 'Something else entirely.' });
  });

  it('is found until the end of the next working day, in the publication\'s own time zone', async () => {
    const kinds = async (publishAt: string, now = THU, timezone = 'Europe/Kyiv') => {
      await db().delete(schema.contentItems);
      await item({ publishAt: new Date(publishAt), timezone });
      return (await found(contentDueNotApproved, now)).length;
    };
    expect(await kinds('2026-12-24T16:00:00Z')).toBe(1);
    expect(await kinds('2026-12-24T09:00:00Z')).toBe(0);
    expect(await kinds('2026-12-25T21:59:00Z')).toBe(1);
    expect(await kinds('2026-12-25T22:00:00Z')).toBe(0);
    expect(await kinds('2026-12-25T22:00:00Z', THU, 'America/New_York')).toBe(1);
    // Friday also sees the weekend and Monday.
    expect(await kinds('2026-12-28T08:00:00Z', FRI)).toBe(1);
    expect(await kinds('2026-12-29T08:00:00Z', FRI)).toBe(0);
  });

  it('one card for a brand\'s posts: the same text for two networks once, all approved together', async () => {
    const first = await item();
    const ids = [first, await item({ accountId: x, siblingOf: first }), await item({ topic: 'Prices', publishAt: new Date('2026-12-25T12:00:00Z') }, ['Our prices.'])];
    const card = await cardOf('manager');
    expect(card.title).toBe('Solovei: 2 posts go out tomorrow, waiting for your approval');
    expect(card.reasons[0]!.text).toBe('“What a good call sounds like”, “Prices”');
    expect(card.actions[0]!.label).toBe('Approve both');
    expect((card.actions[0]!.preview as any).text).toBe(
      'Telegram @solovei, X @solovei · tomorrow, 08:00\n\nCalls, analysed.\n\n────────\n\nTelegram @solovei · tomorrow, 12:00\n\nOur prices.');
    expect((await accept('manager', card)).outcome!.text).toBe('Approved.');
    for (const id of ids) expect(await statusOf(id)).toBe('approved');
  });

  it('a post ready for one account and not for another is decided in the plan', async () => {
    const first = await item({}, ['a'.repeat(300)]);
    await item({ accountId: x, siblingOf: first }, ['a'.repeat(300)]);
    const card = await cardOf('manager');
    expect(card.reasons[1]!.text).toContain('too long for X');
    expect(card.actions).toMatchObject([{ id: 'open', label: 'Open the content plan', href: `/content?brand=${brand}&mode=week&date=2026-12-25` }]);
  });

  it('names every account it approves, and shows both texts where they differ', async () => {
    const first = await item({}, ['The long one.']);
    await item({ accountId: x, siblingOf: first }, ['The short one.']);
    const card = await cardOf('manager');
    expect(card.reasons[0]!.text).toContain('Telegram @solovei, X @solovei');
    expect(card.actions[0]!.label).toBe('Approve');
    expect((card.actions[0]!.preview as any).text).toBe(
      'Telegram @solovei · tomorrow, 08:00\n\nThe long one.\n\n────────\n\nX @solovei · tomorrow, 08:00\n\nThe short one.');
    // Beside a post that is to be fixed, the one approved still says where it goes.
    await item({ topic: 'Empty' }, ['']);
    expect(((await cardOf('manager')).actions[0]!.preview as any).text).toContain('X @solovei · tomorrow');
  });

  it('more than three texts are read in the plan, not on a card', async () => {
    for (let i = 0; i < 4; i++) await item({ topic: `Post ${i}` });
    const card = await cardOf('manager');
    expect(card.title).toBe('Solovei: 4 posts go out tomorrow, waiting for your approval');
    expect(card.reasons[0]!.text).toBe('“Post 0”, “Post 1”, “Post 2” and 1 more');
    expect(card.actions).toMatchObject([{ id: 'open', href: `/content?brand=${brand}&mode=week&date=2026-12-25` }]);
  });

  it('what cannot go out as it is is opened, and the card says why', async () => {
    const id = await item({ accountId: x }, [`${'a'.repeat(281)}`, 'Fast — and good']);
    const card = await cardOf('manager');
    expect(card.reasons[1]!.text).toBe('To fix: 1 character too long for X, the brand does not use “—”');
    expect(card.actions).toMatchObject([{ id: 'open', href: `/content?item=${id}` }]);
  });

  it('says when the note asks for media and none is attached', async () => {
    await item({ mediaNote: 'Screenshot of the report' });
    expect((await cardOf('manager')).reasons[1]!.text).toBe('No media attached, the note says: Screenshot of the report');
  });

  it('another pair of eyes first: the author approves only when there is nobody else; a guest is never sent to work', async () => {
    await item({ createdBy: idOf('manager') });
    expect(await cardOf('owner')).toBeTruthy();
    await world({ visibility: 'private' }, { manager: 'admin', guest: 'admin' });
    await item({ createdBy: idOf('manager') });
    expect(await cardOf('manager')).toBeTruthy();
    expect([...await listOf('owner'), ...await listOf('guest')]).toEqual([]);
    await world({ visibility: 'private', leadId: null }, { guest: 'admin' }, { createdBy: null });
    await item();
    await pass();
    expect([...await listOf('owner'), ...await listOf('manager'), ...await listOf('guest')]).toEqual([]);
  });

  it('a ready draft goes to review from its author\'s card', async () => {
    const id = await item({ status: 'draft' });
    const card = await cardOf('member');
    expect(card).toMatchObject({ title: 'Goes out tomorrow, still a draft: What a good call sounds like', actions: [{ id: 'submit', preview: { text: 'Calls, analysed.' } }] });
    expect((await accept('member', card)).outcome!.text).toBe('Sent to review.');
    expect(await statusOf(id)).toBe('in_review');
    await pass();
    expect(await listOf('member')).toEqual([]);
    expect(await listOf('manager')).toHaveLength(1);
  });

  it('a draft that is not ready is opened, with what is missing', async () => {
    await db().insert(schema.contentRubrics).values({ id: ulid(), brandId: brand, name: 'Cases' });
    const id = await item({ status: 'draft', blocker: 'waiting for the logo', assigneeId: idOf('member'), createdBy: idOf('agent') }, ['  ']);
    const card = await cardOf('member');
    expect(card.reasons[1]!.text).toBe('To fix: there is no text, blocked: waiting for the logo, it has no rubric');
    expect(card.actions).toMatchObject([{ id: 'open', href: `/content?item=${id}` }]);
    await db().delete(schema.contentItems);
    await item({ status: 'draft', returned: true });
    expect((await found(contentDueNotApproved))[0]!.facts.posts[0][0].problems[0]).toEqual({ kind: 'returned' });
  });

  it('is silent for a draft being written today, and for what waits for nobody', async () => {
    await item({ status: 'draft', updatedAt: daysAgo(0.1) });
    for (const status of ['idea', 'approved', 'published', 'paused']) await item({ status });
    await item({ deletedAt: daysAgo(1) });
    await item({ publishAt: null });
    expect(await found(contentDueNotApproved)).toEqual([]);
    await world({ status: 'archived' });
    await item();
    expect(await found(contentDueNotApproved)).toEqual([]);
  });

  it('dismissed, it does not return because one of its posts was approved or another came, only for another day', async () => {
    const afternoon = { publishAt: new Date('2026-12-25T14:00:00Z') };
    const one = await item(afternoon);
    await item({ ...afternoon, topic: 'Second' });
    await dismiss('manager', (await cardOf('manager')).id);
    await asWritten(sql`update content_items set status = 'approved' where id = ${one}`);
    await pass();
    expect(await listOf('manager')).toEqual([]);
    await item({ ...afternoon, topic: 'Third' });
    await pass();
    // Later on that day too: nothing further is dated, so there is nothing new to say.
    await pass(FRI);
    expect(await listOf('manager', FRI)).toEqual([]);
    await item({ topic: 'Monday', publishAt: new Date('2026-12-28T08:00:00Z') });
    expect((await cardOf('manager', FRI)).title).toContain('3 posts go out by 28 December');
  });

  it('closes when it is approved in the plan', async () => {
    await item();
    const card = await cardOf('manager');
    await asWritten(sql`update content_items set status = 'approved'`);
    expect(await listOf('manager')).toEqual([]);
    expect((await accept('manager', card)).status).toBe('resolved');
  });

  it('looks again when a publication is approved or returned, a task moves, a comment is written, a deal moves', () => {
    const ids = (check: SuggestionCheck, type: string) => check.events?.[type as 'task.updated']?.({ aggregateId: 'record', payload: { brandId: 'brand', taskId: 'task' } } as any);
    for (const check of [contentDueNotApproved, contentEmptyWeek]) for (const e of ['submitted', 'approved', 'returned']) expect(ids(check, `content.${e}`)).toEqual(['brand']);
    for (const check of [taskStuckInReview, taskDueNotStarted]) {
      for (const e of ['status_changed', 'assigned', 'updated']) expect(ids(check, `task.${e}`)).toEqual(['record']);
      expect(ids(check, 'comment.created')).toEqual(['task']);
    }
    for (const check of [leadUnanswered, salesStalled]) expect(ids(check, 'deal.stage_changed')).toEqual(['record']);
  });

  it('speaks Ukrainian with the right plurals', async () => {
    await speak('manager', 'uk');
    await item();
    expect((await cardOf('manager')).title).toBe('Виходить завтра, чекає на ваше погодження: What a good call sounds like');
    // The whole clause bends with the number.
    const [match] = await found(contentDueNotApproved);
    const title = (n: number, side: string) => contentDueNotApproved.describe(
      { ...match!.facts, side, posts: Array.from({ length: n }, () => match!.facts.posts[0]) }, { locale: 'uk', timezone: 'Europe/Kyiv', today: '2026-12-24' }).title.replace('Solovei: ', '');
    expect([2, 5, 11, 21, 22].map((n) => title(n, 'review'))).toEqual([
      '2 публікації виходять завтра, чекають на ваше погодження',
      '5 публікацій виходять завтра, чекають на ваше погодження',
      '11 публікацій виходять завтра, чекають на ваше погодження',
      '21 публікація виходить завтра, чекає на ваше погодження',
      '22 публікації виходять завтра, чекають на ваше погодження',
    ]);
    expect([1, 5, 21].map((n) => title(n, 'draft'))).toEqual([
      'Виходить завтра, а ще чернетка: What a good call sounds like',
      '5 публікацій виходять завтра, а ще чернетки',
      '21 публікація виходить завтра, а ще чернетка',
    ]);
  });
});

describe('a week with nothing in it', () => {
  beforeEach(async () => { await start(contentEmptyWeek); await world(); });

  /** Out at 13:00 in Kyiv, by default on Tuesday this week and last. */
  const published = async (...on: Date[]) => {
    for (const at of on.length ? on : [daysAgo(2, FRI), daysAgo(9)]) await item({ status: 'published', publishAt: at, publishedAt: new Date(at.getTime() + 3_600_000) });
  };

  it('from Thursday on, makes a draft of the best idea on the brand\'s usual day', async () => {
    await published(daysAgo(2), daysAgo(9));
    await idea('Small one', 'medium');
    const best = await idea('How we listen to 1000 calls', 'high', { description: 'Start with the numbers.' });
    await idea('Taken already', 'high', { status: 'taken' });
    const old = ulid();
    await db().insert(schema.contentRubrics).values({ id: old, brandId: brand, name: 'Retired', archivedAt: daysAgo(3) });
    await idea('Of a rubric in the archive', 'high', { rubricId: old });
    expect(await found(contentEmptyWeek, daysAgo(1))).toEqual([]);
    const card = await cardOf('manager');
    expect(card).toMatchObject({ kind: 'content_empty_week', title: 'Solovei has nothing to publish next week' });
    expect(card.reasons.map((r) => r.text)).toEqual(['The last post went out on 22 December', 'The best free idea: “How we listen to 1000 calls”']);
    expect(card.actions).toMatchObject([{ id: 'make', preview: { lines: [{ label: 'How we listen to 1000 calls', detail: 'Telegram @solovei', value: '29 December, 13:00' }] } }]);
    const after = await accept('manager', card, { edits: { day: '2026-12-30' } });
    expect(after.outcome).toMatchObject({ state: 'done', text: 'The draft is in the plan for 30 December. Its text is yours to write.' });
    const [made] = await db().select().from(schema.contentItems).where(eq(schema.contentItems.ideaId, best));
    expect(made).toMatchObject({ status: 'draft', accountId: telegram, publishAt: new Date('2026-12-30T11:00:00Z') });
    expect(after.outcome!.href).toBe(`/content?item=${made!.id}`);
    await pass();
    expect(await listOf('manager')).toEqual([]);
  });

  it('needs two of the last four weeks, and one of the last two', async () => {
    const ok = async (...ago: number[]) => {
      await db().delete(schema.contentItems);
      await published(...ago.map((n) => daysAgo(n)));
      return (await found(contentEmptyWeek)).length === 1;
    };
    expect(await ok(1, 2)).toBe(false);
    expect(await ok(1, 8)).toBe(true);
    expect(await ok(8, 23)).toBe(true);
    expect(await ok(8, 25)).toBe(false);
    // Two weeks of silence: the brand has stopped.
    expect(await ok(15, 22)).toBe(false);
  });

  it('is silent when anything at all is dated next week, and a comment does not make a brand publish', async () => {
    await published();
    expect(await found(contentEmptyWeek)).toHaveLength(1);
    await item({ status: 'idea', publishAt: inDays(8) });
    expect(await found(contentEmptyWeek)).toEqual([]);
    await world();
    for (const n of [1, 8]) await item({ status: 'published', type: 'comment', publishAt: daysAgo(n), publishedAt: daysAgo(n) });
    expect(await found(contentEmptyWeek)).toEqual([]);
  });

  it('drafts without a date come before an idea; with neither, the plan opens', async () => {
    await published();
    expect((await cardOf('manager')).actions).toMatchObject([{ id: 'open', href: `/content?brand=${brand}&mode=week&date=2026-12-28` }]);
    await idea('An idea', 'high');
    const first = await item({ status: 'draft', publishAt: null });
    await item({ status: 'draft', publishAt: null, siblingOf: first, accountId: x });
    const card = await cardOf('manager');
    expect(card.reasons.map((r) => r.text)).toEqual([expect.stringMatching(/ · 1 draft has no date yet$/)]);
    expect(card.actions).toMatchObject([{ id: 'open', label: 'Give them a date' }]);
  });

  it('closes when the week gets its first publication, comes back only for another week, and stays inside a private project', async () => {
    await published();
    await dismiss('manager', (await cardOf('manager')).id);
    await pass(FRI);
    expect(await listOf('manager', FRI)).toEqual([]);
    await item({ status: 'published', publishAt: inDays(5), publishedAt: inDays(5) });
    const NEXT = new Date('2026-12-31T10:00:00Z');
    await idea('An idea', 'high');
    const card = await cardOf('manager', NEXT);
    await item({ status: 'draft', publishAt: inDays(12) });
    expect(await listOf('manager', NEXT)).toEqual([]);
    expect((await accept('manager', card, {}, NEXT).catch((e) => e)).status).toBe('resolved');

    await world({ visibility: 'private' }, { member: 'member' });
    await published();
    await pass();
    expect([...await listOf('manager'), ...await listOf('owner')]).toEqual([]);
    expect(await listOf('member')).toHaveLength(1);
  });

  it('speaks Ukrainian with the right plurals', async () => {
    await speak('manager', 'uk');
    await published();
    for (let i = 0; i < 3; i++) await item({ status: 'draft', publishAt: null });
    const card = await cardOf('manager');
    expect(card.title).toBe('Solovei: на наступний тиждень немає публікацій');
    expect(card.reasons[0]!.text).toMatch(/без дати чекають 3 чернетки$/);
  });
});
