/** The sales checks (plan 2026-12-24-003, U2): a client nobody answered, and a lead or a deal gone quiet. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { schema, and, eq, sql } from '@ordi/db';
import { ulid } from 'ulid';
import { leadUnanswered } from '../domains/suggestions/checks/lead-unanswered';
import { salesStalled } from '../domains/suggestions/checks/sales-stalled';
import { greeting, languageOf, needsNoAnswer } from '../domains/suggestions/sales';
import { json, reqAs } from './helpers';
import { THU, accept, asWritten, cardOf, daysAgo, db, dismiss, found, foundIds, idOf, inDays, listOf, listening, pass, speak, start, trail, users, workspace, written, type Role } from './suggestions-helpers';

const server = listening();
beforeAll(() => server.start());
afterAll(() => server.stop());

let company: string;
let anna: string;
const stage = { talks: '', proposal: '', won: '', lost: '' };

async function world() {
  // The people stay; only what a case made goes.
  await db().execute(sql`delete from suggestions`);
  await db().execute(sql`delete from quotes`);
  await db().execute(sql`delete from companies`);
  await db().execute(sql`delete from deal_stages`);
  await db().execute(sql`delete from activity_log`);
  company = ulid(); anna = ulid();
  await db().insert(schema.companies).values({ id: company, name: 'Acme', ownerId: idOf('manager'), createdBy: idOf('owner'), createdAt: daysAgo(90) });
  await db().insert(schema.contacts).values({ id: anna, companyId: company, firstName: 'Anna', lastName: 'Koval', isPrimary: true });
  for (const k of ['talks', 'proposal', 'won', 'lost'] as const) stage[k] = ulid();
  await db().insert(schema.dealStages).values([
    { id: stage.talks, name: 'Talks', position: 1, probability: 20 }, { id: stage.proposal, name: 'Proposal', position: 2, probability: 70 },
    { id: stage.won, name: 'Won', position: 3, isWon: true }, { id: stage.lost, name: 'Lost', position: 4, isLost: true },
  ]);
}

type LeadRow = Partial<typeof schema.leads.$inferInsert>;
async function lead(over: LeadRow = {}): Promise<string> {
  const id = ulid();
  await db().insert(schema.leads).values({
    id, companyId: company, contactId: anna, title: 'Website redesign', status: 'waiting_reply', ownerId: idOf('sales'), createdBy: idOf('owner'),
    createdAt: daysAgo(30), updatedAt: daysAgo(30), ...over,
  });
  return id;
}
async function deal(over: Partial<typeof schema.deals.$inferInsert> = {}): Promise<string> {
  const id = ulid();
  await db().insert(schema.deals).values({
    id, companyId: company, title: 'Shop for Acme', stageId: stage.proposal, amount: '12000', currency: 'EUR', ownerId: idOf('sales'), createdBy: idOf('owner'),
    createdAt: daysAgo(30), updatedAt: daysAgo(30), ...over,
  });
  return id;
}
type ActivityRow = Partial<typeof schema.salesActivities.$inferInsert>;
async function activity(on: { leadId?: string; dealId?: string }, over: ActivityRow = {}): Promise<string> {
  const id = ulid();
  const at = over.completedAt ?? daysAgo(10);
  await db().insert(schema.salesActivities).values({
    id, ...on, companyId: company, type: 'outreach', status: 'completed', channel: 'linkedin', dueAt: at, completedAt: at, createdAt: at, ...over,
  });
  return id;
}
const reply = (on: { leadId?: string; dealId?: string }, at: Date, text = 'Hi, yes, we are interested. Can you send a price?', over: ActivityRow = {}) =>
  activity(on, { type: 'reply', completedAt: at, context: text, contactId: anna, ...over });
const sent = () => db().select().from(schema.salesActivities).where(and(eq(schema.salesActivities.status, 'completed'), eq(schema.salesActivities.type, 'follow_up')));
const planned = (on: { leadId?: string; dealId?: string }, dueAt: Date) => activity(on, { status: 'planned', dueAt, completedAt: null, createdAt: daysAgo(12) });
const as = (role: Role) => reqAs(users[role]!.cookie);

describe('a reply nobody answered', () => {
  beforeEach(async () => { await start(leadUnanswered); await world(); });

  it('is found after 2 working days, not a moment sooner, and a weekend is not a wait', async () => {
    const id = await lead();
    await reply({ leadId: id }, daysAgo(2));
    expect(await foundIds(leadUnanswered)).toEqual([id]);
    expect(await foundIds(leadUnanswered, new Date(THU.getTime() - 60_000))).toEqual([]);
    // Friday afternoon: on Monday morning nobody has been slow yet.
    await asWritten(sql`update sales_activities set completed_at = '2026-12-25T15:00:00Z', created_at = '2026-12-25T15:00:00Z'`);
    expect(await foundIds(leadUnanswered, new Date('2026-12-28T16:00:00Z'))).toEqual([]);
    // On Tuesday it is there when the day starts.
    expect(await foundIds(leadUnanswered, new Date('2026-12-29T07:00:00Z'))).toEqual([id]);
    // Where the weekend is worked, it counts.
    await workspace({ workingDays: [1, 2, 3, 4, 5, 6, 7] });
    expect(await foundIds(leadUnanswered, new Date('2026-12-28T16:00:00Z'))).toEqual([id]);
  });

  it('says who, where and what they wrote; answering records the finished text as sent', async () => {
    const id = await lead();
    await activity({ leadId: id }, { completedAt: daysAgo(9) });
    await reply({ leadId: id }, daysAgo(3), 'Hi, yes, we are interested.\nCan you send a price?', { channel: 'telegram' });
    const card = await cardOf('sales');
    expect(card).toMatchObject({ kind: 'lead_unanswered', title: 'Anna Koval is waiting for your answer', href: `/leads/${id}` });
    expect(card.reasons.map((r) => r.text)).toEqual(['Acme · Website redesign · Telegram · wrote 3 days ago', '“Hi, yes, we are interested. Can you send a price?”']);
    const action = card.actions[0]!;
    // The draft is in the form, not on the card, and the form says what it does.
    expect(action).toMatchObject({ id: 'answer', label: 'Answer', editFirst: true, submitLabel: 'Copy and record as sent', copyField: 'text', preview: null });
    expect(action.fields[0]).toMatchObject({ value: expect.stringMatching(/^Hi Anna,\n\nThank you for getting back to me/), fillIn: 'Your answer in a line or two' });
    // As it is, with the line in brackets, it is no answer: nothing is recorded.
    await expect(accept('sales', card)).rejects.toMatchObject({ code: 'validation_error' });
    await expect(accept('sales', card, { edits: { text: 'Hi, Your answer in a line or two' } })).rejects.toMatchObject({ code: 'validation_error' });
    expect(await sent()).toEqual([]);

    const { text } = written(card);
    const after = await accept('sales', card, { edits: { text: text! } });
    expect(after.outcome).toMatchObject({ state: 'done', text: 'Recorded as sent.', href: `/leads/${id}`, copy: text });
    expect(await sent()).toMatchObject([{
      leadId: id, contactId: anna, type: 'follow_up', channel: 'telegram', subject: 'Answer to Anna Koval', context: text, ownerId: idOf('sales'), createdBy: idOf('sales'),
    }]);
    expect((await sent())[0]!.completedAt).toBeTruthy();
    expect((await db().select().from(schema.leads))[0]!.status).toBe('waiting_reply');
    await pass();
    expect(await listOf('sales')).toEqual([]);
  });

  it('for who cannot answer now, plans it for the next working day or the one they pick', async () => {
    const id = await lead({ status: 'engaged' });
    await reply({ leadId: id }, daysAgo(3), 'Can you send a price?');
    const card = await cardOf('sales');
    expect(card.actions[1]).toMatchObject({ id: 'plan', label: 'Plan it', editFirst: true, fields: [{ key: 'day', value: '2026-12-25' }] });
    const after = await accept('sales', card, { action: 'plan', edits: { day: '2026-12-28' } });
    expect(after.outcome).toMatchObject({ state: 'done', text: 'Planned for 28 December.', copy: null });
    const [step] = await db().select().from(schema.salesActivities).where(eq(schema.salesActivities.status, 'planned'));
    expect(step).toMatchObject({ leadId: id, contactId: anna, subject: 'Answer Anna Koval', context: '“Can you send a price?”', dueAt: expect.any(Date) });
    expect(step!.dueAt.toISOString().slice(0, 10)).toBe('2026-12-28');
    // Nothing was sent, so the lead stands where it stood.
    expect((await db().select().from(schema.leads))[0]!.status).toBe('engaged');
    await pass();
    expect(await listOf('sales')).toEqual([]);
  });

  it('goes to the contact who replied, not to the lead\'s own, for a lead and for a deal', async () => {
    const petro = ulid();
    await db().insert(schema.contacts).values({ id: petro, companyId: company, firstName: 'Petro', lastName: 'Tkach' });
    await reply({ leadId: await lead() }, daysAgo(3), 'Can you send a price?', { contactId: petro });
    let card = await cardOf('sales');
    expect(card.title).toBe('Petro Tkach is waiting for your answer');
    await accept('sales', card, { edits: written(card) });
    expect((await sent())[0]!.contactId).toBe(petro);
    await world();
    await db().insert(schema.contacts).values({ id: petro, companyId: company, firstName: 'Petro', lastName: 'Tkach' });
    await reply({ dealId: await deal() }, daysAgo(3), 'Can you send a price?', { contactId: petro });
    card = await cardOf('sales');
    await accept('sales', card, { action: 'plan' });
    const [step] = await db().select().from(schema.salesActivities).where(eq(schema.salesActivities.status, 'planned'));
    expect(step).toMatchObject({ contactId: petro, leadId: null });
  });

  it('a client who still waits never falls behind what is only slow', async () => {
    await start(leadUnanswered, salesStalled); await world();
    await db().update(schema.users).set({ suggestionSettings: { dailyLimit: 3 } });
    const waits = await lead();
    await reply({ leadId: waits }, daysAgo(2));
    for (const n of [1, 2, 3]) {
      const other = ulid();
      await db().insert(schema.companies).values({ id: other, name: `Quiet ${n}`, ownerId: idOf('sales'), createdAt: daysAgo(90) });
      await deal({ companyId: other, title: `Quiet ${n}`, stageId: stage.proposal, createdAt: daysAgo(12), updatedAt: daysAgo(12) });
    }
    // Three weeks of mornings, nobody decides anything.
    for (let d = 0; d < 21; d++) {
      const morning = inDays(d);
      if ([0, 6].includes(morning.getUTCDay())) continue;
      await pass(morning);
      const [top] = await listOf('sales', morning);
      expect(top, `day ${d}`).toMatchObject({ kind: 'lead_unanswered', today: true });
    }
  });

  it('closes at the next look when somebody answers by hand', async () => {
    const id = await lead();
    await reply({ leadId: id }, daysAgo(3));
    const card = await cardOf('sales');
    expect((await as('sales').post('/sales-activities', { leadId: id, type: 'call', dueAt: THU.toISOString() })).status).toBe(201);
    expect(await listOf('sales')).toEqual([]);
    expect((await accept('sales', card)).status).toBe('resolved');
  });

  it('stays quiet when anything was done, planned or noted for the client since', async () => {
    const since: [string, (id: string) => Promise<unknown>][] = [
      ['an answer sent', (id) => activity({ leadId: id }, { completedAt: daysAgo(4) })],
      ['a step planned, overdue too: the work queue has it', (id) => planned({ leadId: id }, daysAgo(1))],
      ['a note about the call', (id) => db().insert(schema.notes).values({ id: ulid(), leadId: id, body: {}, createdAt: daysAgo(3), updatedAt: daysAgo(3) })],
      ['a note on the client', () => db().insert(schema.notes).values({ id: ulid(), companyId: company, body: {}, createdAt: daysAgo(3), updatedAt: daysAgo(3) })],
      ['the talk went on in a deal of the same client', async () => activity({ dealId: await deal() }, { completedAt: daysAgo(3) })],
      ['a quote', () => db().insert(schema.quotes).values({ id: ulid(), companyId: company, number: 'Q-1', issueDate: '2026-12-21', publicToken: ulid(), createdAt: daysAgo(3), updatedAt: daysAgo(3) })],
    ];
    for (const [what, happens] of since) {
      await world();
      const id = await lead();
      await reply({ leadId: id }, daysAgo(5));
      expect(await foundIds(leadUnanswered), 'before').toEqual([id]);
      await happens(id);
      expect(await foundIds(leadUnanswered), what).toEqual([]);
    }
  });

  it('leaves alone a lead that is closed or put off, one that did not reply, an old story and a client on hold', async () => {
    for (const status of ['nurture', 'disqualified', 'no_response', 'converted']) await reply({ leadId: await lead({ status }) }, daysAgo(5));
    await activity({ leadId: await lead() }, { completedAt: daysAgo(5) });
    expect(await found(leadUnanswered)).toEqual([]);
    await world();
    const id = await lead();
    await reply({ leadId: id }, daysAgo(61));
    expect(await foundIds(leadUnanswered)).toEqual([]);
    expect(await foundIds(leadUnanswered, daysAgo(2))).toEqual([id]);
    await db().update(schema.companies).set({ status: 'archived' });
    expect(await foundIds(leadUnanswered, daysAgo(2))).toEqual([]);
  });

  it('a reply logged late waits from when it was logged', async () => {
    await reply({ leadId: await lead() }, daysAgo(6), undefined, { createdAt: daysAgo(1) });
    expect(await found(leadUnanswered)).toEqual([]);
  });

  it('knows a thank-you, an absence and a refusal from a reply that waits', () => {
    for (const t of ['Thanks!', 'Ok, thank you very much', '👍', 'Дякую!', 'Добре, дякую', 'I am out of the office until 7 January. For urgent matters write to kate@acme.test, ok?', 'Дякую, але нам це не цікаво.', 'Please unsubscribe me']) {
      expect(needsNoAnswer(t), t).toBe(true);
    }
    for (const t of ['Ok', 'Sounds good', 'Thanks, send me the price', 'Yes', 'Дякую, надішліть, будь ласка, ціну', 'Not interested in a redesign, but do you do SEO?', 'Добре']) {
      expect(needsNoAnswer(t), t).toBe(false);
    }
  });

  it('a deal made of the lead is answered on the deal, by whoever may work deals', async () => {
    const source = await lead({ status: 'converted' });
    const id = await deal({ sourceLeadId: source });
    await reply({ dealId: id }, daysAgo(6));
    await trail('deal', id, 'created_from_lead', daysAgo(1));
    expect(await foundIds(leadUnanswered)).toEqual([]);
    await asWritten(sql`update activity_log set created_at = ${daysAgo(4).toISOString()}::timestamptz`);
    const card = await cardOf('sales');
    expect(card.href).toBe(`/deals/${id}`);
    await accept('sales', card, { edits: written(card) });
    expect(await sent()).toMatchObject([{ dealId: id, leadId: null, contactId: anna }]);

    await world();
    await reply({ dealId: await deal() }, daysAgo(6));
    await db().execute(sql`delete from role_permissions where permission = 'deals.read' and role_id = (select role_id from users where id = ${idOf('sales')})`);
    await pass();
    expect(await listOf('sales')).toEqual([]);
    expect(await listOf('manager')).toHaveLength(1);
  });

  it('goes to whoever answers for the client when the owner has left, and the step is theirs', async () => {
    await reply({ leadId: await lead() }, daysAgo(3));
    await db().update(schema.users).set({ isActive: false }).where(eq(schema.users.id, idOf('sales')));
    const card = await cardOf('manager');
    await accept('manager', card, { edits: written(card) });
    expect((await sent())[0]!.ownerId).toBe(idOf('manager'));
  });

  it('AE4: dismissed, it does not return until they write again', async () => {
    const id = await lead();
    await reply({ leadId: id }, daysAgo(8));
    await dismiss('sales', (await cardOf('sales')).id);
    await pass();
    expect(await listOf('sales')).toEqual([]);
    await reply({ leadId: id }, daysAgo(3), 'Any news?');
    expect((await cardOf('sales')).reasons[1]!.text).toBe('“Any news?”');
  });

  it('speaks the reader\'s language, and drafts in the client\'s', async () => {
    await speak('sales', 'uk');
    const id = await lead();
    await reply({ leadId: id }, daysAgo(3), 'Hi, can you send the price to our office?');
    let card = await cardOf('sales');
    expect(card.title).toBe('Anna Koval чекає на вашу відповідь');
    expect(card.reasons[0]!.text).toContain('написали 3 дні тому');
    expect(card.actions[0]).toMatchObject({ label: 'Відповісти', submitLabel: 'Скопіювати й записати як надіслане', fields: [{ value: expect.stringMatching(/^Hi Anna,/) }] });
    await speak('sales', 'en');
    await reply({ leadId: id }, daysAgo(2.5), 'Доброго дня, надішліть, будь ласка, ціну');
    card = await cardOf('sales');
    expect(card.actions[0]!.fields[0]).toMatchObject({ value: expect.stringMatching(/^Добрий день\.\n\nДякую за відповідь/) });
    expect([languageOf('Danke, das passt'), languageOf(null, 'Привіт')]).toEqual([null, 'uk']);
    expect([greeting('en', 'Олена'), greeting('en', null), greeting('uk', 'Anna')]).toEqual(['Hello,', 'Hello,', 'Добрий день.']);
  });
});

describe('a lead or a deal gone quiet', () => {
  beforeEach(async () => { await start(salesStalled); await world(); });

  it('a lead: 5 days without a reply and nothing planned', async () => {
    const id = await lead();
    await activity({ leadId: id }, { completedAt: daysAgo(5) });
    expect(await foundIds(salesStalled)).toEqual([id]);
    expect(await foundIds(salesStalled, new Date(THU.getTime() - 60_000))).toEqual([]);
    const card = await cardOf('sales');
    expect(card).toMatchObject({ kind: 'sales_stalled', title: 'Time to follow up: Website redesign' });
    expect(card.reasons[0]!.text).toBe('Acme · Anna Koval · LinkedIn · no reply for 5 days');
    expect(card.actions.map((a) => [a.id, a.label, a.preview])).toEqual([['write', 'Write', null], ['plan', 'Plan the next step', null]]);
    const after = await accept('sales', card, { edits: written(card, 'We made a page like yours.') });
    expect(after.outcome).toMatchObject({ state: 'done', text: 'Recorded as sent.', copy: expect.stringContaining('We made a page like yours.') });
    expect(await sent()).toEqual(expect.arrayContaining([expect.objectContaining({ leadId: id, contactId: anna, channel: 'linkedin', subject: 'Follow up with Anna Koval' })]));
  });

  it('a deal: 10 days without an activity, a note, a move or a next step', async () => {
    const id = await deal();
    await trail('deal', id, 'stage_changed', daysAgo(10));
    expect(await foundIds(salesStalled)).toEqual([id]);
    expect(await foundIds(salesStalled, new Date(THU.getTime() - 60_000))).toEqual([]);
    const card = await cardOf('sales');
    expect(card.title).toBe('The deal has gone quiet: Shop for Acme');
    expect(card.reasons[0]!.text).toBe('Acme · 12,000 EUR · Proposal · nothing for 10 days, no next step');
    await accept('sales', card, { action: 'plan' });
    await pass();
    expect(await listOf('sales')).toEqual([]);
  });

  it('is silent for what is planned, busy, closed, nurtured, just handed over, far off or long dropped', async () => {
    const quiet: [string, () => Promise<unknown>][] = [
      ['a planned step, overdue: the work queue shows it', async () => planned({ leadId: await lead() }, daysAgo(3))],
      ['a planned step ahead', async () => planned({ dealId: await deal() }, daysAgo(-9))],
      ['a note 9 days ago', async () => db().insert(schema.notes).values({ id: ulid(), dealId: await deal(), body: {}, createdAt: daysAgo(9), updatedAt: daysAgo(9) })],
      ['the client was called about another deal', async () => { await deal(); await activity({ dealId: await deal({ stageId: stage.won }) }, { completedAt: daysAgo(2) }); }],
      ['a quote went out', async () => { await deal(); await db().insert(schema.quotes).values({ id: ulid(), companyId: company, number: 'Q-1', issueDate: '2026-12-21', publicToken: ulid(), createdAt: daysAgo(3), updatedAt: daysAgo(3) }); }],
      ['won and lost', async () => { await deal({ stageId: stage.won }); await deal({ stageId: stage.lost }); }],
      ['statuses that wait for nobody', async () => { for (const status of ['nurture', 'new', 'ready', 'engaged', 'no_response', 'disqualified']) await lead({ status }); }],
      ['a new owner has it since yesterday', async () => trail('lead', await lead(), 'updated', daysAgo(1), { ownerId: { from: 'a', to: 'b' } })],
      ['a deal for the spring', async () => deal({ expectedCloseDate: '2027-03-01' })],
      ['nothing for two months', async () => lead({ createdAt: daysAgo(61) })],
    ];
    for (const [what, happens] of quiet) {
      await world();
      await happens();
      expect(await found(salesStalled), what).toEqual([]);
    }
  });

  it('leaves a client who waits for an answer to that card, and a record whose owner has left to nobody', async () => {
    const waits = await lead();
    await reply({ leadId: waits }, daysAgo(12));
    expect(await found(salesStalled)).toEqual([]);
    expect(await foundIds(leadUnanswered)).toEqual([waits]);
    // "Thanks" asks for nothing, so the silence after it is a silence.
    await asWritten(sql`update sales_activities set context = 'Thanks, noted'`);
    expect(await foundIds(salesStalled)).toEqual([waits]);
    expect((await cardOf('sales')).reasons[0]!.text).toMatch(/ · nothing for 12 days, no next step$/);
    // Who said no is not reminded.
    await asWritten(sql`update sales_activities set context = 'Дякую, нам це не цікаво'`);
    expect(await found(salesStalled)).toEqual([]);
    await db().update(schema.users).set({ isActive: false }).where(eq(schema.users.id, idOf('sales')));
    expect(await found(salesStalled)).toEqual([]);
  });

  it('is not shown to somebody without the deals or the CRM', async () => {
    const id = await deal({ ownerId: idOf('hr') });
    await pass();
    expect(await listOf('hr')).toEqual([]);
    expect((await listOf('manager')).map((c) => c.href)).toEqual([`/deals/${id}`]);
  });

  it('dismissed, it comes back only after something was done and went quiet again', async () => {
    const id = await deal();
    await dismiss('sales', (await cardOf('sales')).id);
    await trail('deal', id, 'updated', daysAgo(11), { title: { from: 'a', to: 'b' } });
    await pass();
    expect(await listOf('sales')).toEqual([]);
    await activity({ dealId: id }, { completedAt: daysAgo(10.5) });
    await pass();
    expect(await listOf('sales')).toHaveLength(1);
  });

  it('the later the stage, the higher it stands; and it speaks Ukrainian with the right plurals', async () => {
    const [early, late] = [await deal({ stageId: stage.talks }), await deal()];
    const scores = new Map((await found(salesStalled)).map((m) => [m.subjectId, m.score]));
    expect(scores.get(late)!).toBeGreaterThan(scores.get(early)!);
    await db().delete(schema.deals).where(eq(schema.deals.id, early));
    await speak('sales', 'uk');
    const card = await cardOf('sales', daysAgo(8));
    expect(card).toMatchObject({ title: 'Угода затихла: Shop for Acme' });
    expect(card.reasons[0]!.text).toContain('22 дні без руху, наступного кроку немає');
  });
});
