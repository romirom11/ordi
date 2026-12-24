/**
 * Approvals, suggestions and voice clips in Slack (plan 2026-12-24-006, U5;
 * R17-R20), against a stand-in Slack. The rules are the layer's, tested with
 * Telegram; here is that Slack's buttons, messages and files go through them.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, schema, eq, sql } from '@ordi/db';
import { ulid } from 'ulid';
import { textToDoc } from '@ordi/shared';
import { json, setTestSmtp } from './helpers';
import { ANN as TELEGRAM_ANN, as, connectBot, conversationsOf, idOf, inbox, link as linkTelegram, messagesIn, playing, runTurn, telegram, work } from './messengers-helpers';
import { ANN, EVE, INTERACTIVITY, cleanSlack, connectSlack, deliver, link, press, say, slack, startSlackSuite, stopSlackSuite } from './slack-helpers';
import { BOT_TOKEN, refused, type SlackAccount } from './slack-stand-in';
import { VoiceStandIn } from './voice-stand-in';
import { slackFile } from '../lib/slack-api';
import { clearRate } from '../lib/rate-limit';
import { clock } from '../domains/messengers/suggestion-message';
import { offerSuggestions } from '../domains/messengers/suggestions';
import { liveConnection } from '../domains/messengers/store';
import { defineCheck, type SuggestionCheck } from '../domains/suggestions/check';
import { CHECKS } from '../domains/suggestions/checks';
import { runSuggestions } from '../domains/suggestions/engine';

const { mails } = vi.hoisted(() => ({ mails: [] as Array<{ to: string }> }));
vi.mock('nodemailer', () => ({ default: { createTransport: () => ({ sendMail: async (mail: never) => { mails.push(mail); return {}; } }) } }));

const db = () => getDb().db;
const voices = new VoiceStandIn();
let page = '';
let company = '';
const labels = () => slack.asking().at(-1)?.buttons.map((b) => b.text) ?? [];
const toasts = () => slack.of('chat.postEphemeral').map((b) => [b.channel, b.user, b.text]);
const statuses = async () => (await db().select().from(schema.agentProposals).orderBy(schema.agentProposals.createdAt)).map((p) => p.status);

async function propose(call: [string, Record<string, unknown>], at: Record<string, unknown> = {}): Promise<void> {
  playing(async (_input, mcp) => {
    const res: any = await mcp.callTool({ name: call[0], arguments: call[1] });
    if (!JSON.parse(res.content[0].text).proposed) throw new Error(res.content[0].text);
    return 'I prepared it.';
  });
  await say(ANN, slack.message(ANN, 'Do it', at));
  await runTurn();
  await work('slack');
}
const edit = (text = `Text ${ulid()}`): [string, Record<string, unknown>] => ['update_kb_page', { pageId: page, text }];

beforeAll(async () => {
  await startSlackSuite('SLB');
  await voices.start();
  await setTestSmtp(true);
  company = (await json(as('owner').post('/companies', { name: 'Acme <&> Co', billingEmail: 'billing@acme.com' }))).id;
  const space = await json(as('owner').post('/spaces', { name: 'Handbook' }));
  page = ulid();
  await db().insert(schema.kbPages).values({ id: page, spaceId: space.id, title: 'How we work', body: textToDoc('The old text.'), createdBy: idOf('owner') });
}, 60_000);
afterAll(async () => { await setTestSmtp(false); await voices.stop(); await stopSlackSuite(); });
beforeEach(async () => {
  await cleanSlack();
  await db().delete(schema.agentProposals);
  mails.length = 0;
  await db().update(schema.users).set({ locale: 'en' });
  await connectSlack();
  await link('owner', ANN);
});

describe('an approval', () => {
  it('has the same words and buttons, is answered in the message, and counts once whatever is sent again', async () => {
    await propose(edit());
    expect(labels()).toEqual(['Approve', 'Decline']);
    const asked = slack.asking()[0]!;
    expect(asked.blocks.map((b) => b.type)).toEqual(['section', 'actions']);
    expect(asked.text).toContain('How we work');
    const pressed = slack.press(ANN, 'Approve');
    const [one, two] = await Promise.all([deliver(INTERACTIVITY, pressed), deliver(INTERACTIVITY, pressed)]);
    expect([one!.status, two!.status]).toEqual([200, 200]);
    await work('slack');
    expect(await statuses()).toEqual(['approved']);
    expect(asked.text).toContain('Approved and done');
    expect(asked.buttons).toEqual([]);
    // The same message, changed in its place, with no second line about it.
    expect(slack.of('chat.update').every((b) => b.ts === asked.ts)).toBe(true);
    expect(toasts()).toEqual([]);
    expect((await db().select().from(schema.agentProposals))[0]!.decidedIn).toBe('slack');
  });

  it('is asked, decided and gone on with in the thread it came up in', async () => {
    const root = slack.message(ANN, 'Root');
    await say(ANN, root);
    playing(async () => 'Yes');
    await runTurn();
    await propose(edit(), { thread_ts: root.event.ts });
    expect(slack.asking()[0]!.thread).toBe(root.event.ts);
    await press(ANN, 'Decline');
    playing(async () => 'All right, left as it is.');
    await runTurn();
    await work('slack');
    expect(slack.last()).toMatchObject({ text: 'All right, left as it is.', thread: root.event.ts });
  });

  it('what leaves the company asks twice, and the words are Slack\'s to show and nobody\'s to forge', async () => {
    await db().update(schema.assistantSettings).set({ messengerAmounts: true });
    const id = ulid();
    await db().insert(schema.invoices).values({ id, companyId: company, number: 'INV-7', issueDate: '2026-12-01', dueDate: '2027-01-15', status: 'draft', currency: 'EUR', publicToken: ulid(), subtotal: '1200', total: '1200' });
    await db().insert(schema.invoiceItems).values({ id: ulid(), invoiceId: id, description: 'Design', quantity: '1', unitPrice: '1200', amount: '1200' });
    await propose(['send_invoice', { invoiceId: id }]);
    expect(slack.last().text).toContain('Acme &lt;&amp;&gt; Co');
    const first = slack.press(ANN, 'Approve');
    await deliver(INTERACTIVITY, first);
    await work('slack');
    expect(mails).toHaveLength(0);
    expect(labels()).toEqual(['Yes, send INV-7 to billing@acme.com', 'Back']);
    // The first press again is no answer to the second question.
    await deliver(INTERACTIVITY, { ...first, trigger_id: 'again' });
    await work('slack');
    expect(mails).toHaveLength(0);
    // Changed between the two: asked anew, nothing sent.
    await db().update(schema.companies).set({ billingEmail: 'other@acme.com' }).where(eq(schema.companies.id, company));
    await press(ANN, 'Yes, send');
    expect(mails).toHaveLength(0);
    await press(ANN, 'Approve');
    await press(ANN, 'Yes, send');
    expect(mails.map((m) => m.to)).toEqual(['other@acme.com']);
    await db().update(schema.companies).set({ billingEmail: 'billing@acme.com' }).where(eq(schema.companies.id, company));
  });

  it('is nobody else\'s to press: a stranger, another linked person, another workspace or app', async () => {
    await propose(edit());
    const asked = slack.asking()[0]!;
    const { value } = asked.buttons[0]!;
    await press(EVE, { value }, asked);
    expect(toasts()).toEqual([]);
    await link('manager', EVE);
    await press(EVE, { value }, asked);
    // Even from a chat of their own.
    await press(EVE, { value }, { ...asked, channel: EVE.im });
    for (const outer of [{ team: { id: 'T0OTHER' } }, { api_app_id: 'A0OTHER' }, { user: { id: ANN.id, team_id: 'T0OTHER' } }]) await deliver(INTERACTIVITY, slack.press(ANN, { value }, asked, outer));
    await work('slack');
    await press(ANN, { value: 'guessed' }, asked);
    expect(await statuses()).toEqual(['pending']);
    for (const [, user, text] of toasts()) expect([user === EVE.id || user === ANN.id, text]).toEqual([true, 'This button has already been used or is out of date.']);
    await db().update(schema.users).set({ isActive: false }).where(eq(schema.users.id, idOf('owner')));
    await press(ANN, { value }, asked);
    expect(await statuses()).toEqual(['pending']);
    await db().update(schema.users).set({ isActive: true });
    await press(ANN, { value }, asked);
    expect(await statuses()).toEqual(['approved']);
    // Used, and pressed once more.
    slack.calls = [];
    await press(ANN, { value }, asked);
    expect(toasts()).toEqual([[ANN.im, ANN.id, 'This button has already been used or is out of date.']]);
  });

  it('a skill is shown whole, however long, with nothing in it read as Slack\'s markup, and runs once approved', async () => {
    const instruction = `List <@U0EVE> & my *open* tasks.\n${'Say which of them are late. '.repeat(65)}\nEnd with the last line.`;
    expect(instruction.length).toBeGreaterThan(1800);
    let rules = '';
    playing(async (input, mcp) => {
      rules = input.systemAppend;
      const res: any = await mcp.callTool({ name: 'create_skill', arguments: { name: 'Evening list', instruction } });
      return res.content[0].text;
    });
    await say(ANN, 'Save it as a skill');
    await runTurn();
    await work('slack');
    // One not read yet is read in ordi, not under an answer in Slack.
    expect(rules).toContain('press Run in ordi');
    const shown = slack.asking()[0]!.blocks.filter((b) => b.type === 'section').map((b) => b.text.text as string);
    expect(shown.every((t) => t.length <= 3000)).toBe(true);
    const text = shown.join('\n').replace(/\u200B/g, '');
    expect(text).toContain('this is what the assistant will do each time it runs');
    expect(text).toContain('List &lt;@U0EVE&gt; &amp; my *open* tasks.');
    expect(text.split('Say which of them are late.')).toHaveLength(66);
    expect(text).toContain('End with the last line.');
    await press(ANN, 'Approve');
    const skills = (await json(as('owner').get('/skills'))).data;
    expect(skills.find((s: any) => s.name === 'Evening list')).toMatchObject({ mine: true, needsConfirm: false });
  });

  it('the budget a project loses says its hours, and its amount only where amounts are shown', async () => {
    const [project] = await db().select().from(schema.projects).limit(1);
    await db().insert(schema.projectBudgets).values({ projectId: project!.id, amount: '12000', currency: 'EUR', period: 'total', hours: '40', hoursPeriod: 'month', createdBy: idOf('owner') });
    await propose(['remove_project_budget', { project: project!.id }]);
    expect(slack.last().text).toContain('[amount hidden]');
    expect(slack.last().text).toContain('40 each month');
    expect(slack.last().text).not.toMatch(/12.?000/);
    await db().update(schema.assistantSettings).set({ messengerAmounts: true });
    await propose(['remove_project_budget', { project: project!.id }]);
    expect(slack.last().text).toContain('€12,000.00');
    await press(ANN, 'Approve');
    expect(await db().select().from(schema.projectBudgets).where(eq(schema.projectBudgets.projectId, project!.id))).toEqual([]);
  });

  it('says the outcome in a new message when the old one is gone', async () => {
    await propose(edit());
    const { ts } = slack.asking()[0]!;
    const pressed = slack.press(ANN, 'Approve');
    slack.shown.delete(ts);
    await deliver(INTERACTIVITY, pressed);
    await work('slack');
    expect(await statuses()).toEqual(['approved']);
    expect(slack.last().text).toContain('Approved and done');
  });

  it('refused as blocks, is asked in plain words and still has its buttons', async () => {
    slack.next('chat.postMessage', { body: { ok: true, ts: '1.1' } }, refused('invalid_blocks'));
    await propose(edit());
    expect(slack.asking()[0]!.blocks[0].text.type).toBe('plain_text');
    await press(ANN, 'Approve');
    expect(await statuses()).toEqual(['approved']);
  });
});

describe('suggestions', () => {
  const REAL = [...CHECKS];
  const THU = new Date('2026-12-24T10:00:00Z');
  const thing: SuggestionCheck = defineCheck<{ name: string; type: string }>({
    kind: 'thing', modules: [], permissions: ['projects.create'], label: { en: 'Thing', uk: 'Річ' }, hint: { en: '-', uk: '-' },
    find: async () => [{ subjectType: 'deal', subjectId: subject, people: [idOf(holder)], facts: { name: subject, type: '' }, fingerprint: 'v1', score: 50 }],
    describe: (f) => ({
      title: `No project yet: ${f.name}`, href: '/crm/deals/Alpha', reasons: [{ text: 'Acme · 12 000 EUR · won yesterday', href: '/crm/deals/Alpha' }],
      actions: [{ id: 'make', label: 'Create the project', tool: 'create_project', fields: [{ key: 'name', kind: 'text', label: 'Project name', value: f.name }], args: (v) => ({ name: v.name, key: 'SLX', type: projectType }), done: (r) => ({ text: `Project ${r.project.key} created.`, href: `/projects/${r.project.id}` }) }],
    }),
  });
  let projectType = '';
  let subject = 'Alpha';
  let holder = 'owner';
  const give = async () => { clock.now = () => THU; await runSuggestions(THU); await offerSuggestions((await liveConnection('slack'))!); await work('slack'); };
  beforeEach(async () => {
    [subject, holder] = ['Alpha', 'owner'];
    projectType = (await db().select().from(schema.projects).limit(1))[0]!.projectTypeId;
    await db().delete(schema.suggestions);
    await db().update(schema.users).set({ suggestionSettings: {}, timezone: 'UTC' });
    await db().update(schema.workspaceSettings).set({ suggestionSettings: {}, workingDays: [1, 2, 3, 4, 5] });
    CHECKS.splice(0, CHECKS.length, thing);
  });
  afterEach(async () => { clock.now = () => new Date(); CHECKS.splice(0, CHECKS.length, ...REAL); await db().execute(sql`delete from suggestions`); });

  it('are switched on in words, come with buttons and no amount, and one press does it', async () => {
    await give();
    expect(slack.sent()).toEqual([]);
    await say(ANN, 'suggestions on');
    expect(slack.sent().at(-1)).toContain('Write in the thread of one to ask about it. “suggestions off” turns this off.');
    await give();
    expect(labels()).toEqual(['Create the project', 'Later', 'Not needed']);
    expect(slack.last().text).toContain('Acme · won yesterday');
    expect(slack.last().text).not.toContain('12 000');
    await press(EVE, { value: slack.asking()[0]!.buttons[0]!.value });
    expect(await db().select().from(schema.projects).where(eq(schema.projects.key, 'SLX'))).toHaveLength(0);
    await press(ANN, 'Create the project');
    expect(await db().select().from(schema.projects).where(eq(schema.projects.key, 'SLX'))).toHaveLength(1);
    expect(slack.last().text).toContain('Project SLX created.');
    await say(ANN, 'вимкни підказки');
    expect((await json(as('owner').get('/messengers/mine'))).data[0].link.suggestions).toBe(false);
  });

  it('go to one messenger at a time: switched on in the second they move, and what the first brought does not come twice', async () => {
    await connectBot();
    await linkTelegram('owner', TELEGRAM_ANN);
    const inTelegram = async () => { await offerSuggestions((await liveConnection('telegram'))!); await work('telegram'); };
    const where = async () => (await json(as('owner').get('/messengers/mine'))).data.map((m: any) => [m.provider, m.link.suggestions]);
    await as('owner').patch('/messengers/telegram/link', { suggestions: true });
    await give();
    await inTelegram();
    expect([telegram.asking().length, slack.asking().length]).toEqual([1, 0]);

    await say(ANN, 'suggestions on');
    expect(await where()).toEqual([['telegram', false], ['slack', true]]);
    expect(slack.sent().at(-1)).toContain('no longer to Telegram');
    await give();
    await inTelegram();
    expect([telegram.asking().length, slack.asking().length]).toEqual([1, 0]);
    // Decided here or there, the message that is there says so.
    await as('owner').patch('/messengers/telegram/link', { suggestions: true });
    expect(await where()).toEqual([['telegram', true], ['slack', false]]);
  });

  it('what the first messenger had not brought yet comes in the second, once', async () => {
    await connectBot();
    await linkTelegram('owner', TELEGRAM_ANN);
    await as('owner').patch('/messengers/telegram/link', { suggestions: true });
    clock.now = () => THU;
    await runSuggestions(THU);
    await offerSuggestions((await liveConnection('telegram'))!);
    await as('owner').patch('/messengers/slack/link', { suggestions: true });
    await give();
    expect(slack.asking()).toHaveLength(0);
    await work('telegram');
    await give();
    await give();
    expect([telegram.asking().length, slack.asking().length]).toEqual([0, 1]);
  });

  it('brought by one messenger are not brought by the other after the first is unlinked, and count toward the day', async () => {
    await db().update(schema.users).set({ suggestionSettings: { dailyLimit: 1 } });
    await connectBot();
    await linkTelegram('owner', TELEGRAM_ANN);
    await as('owner').patch('/messengers/telegram/link', { suggestions: true });
    await give();
    await offerSuggestions((await liveConnection('telegram'))!);
    await work('telegram');
    expect(telegram.asking()).toHaveLength(1);
    await as('owner').patch('/messengers/slack/link', { suggestions: true });
    expect((await as('owner').del('/messengers/telegram/link')).status).toBe(200);
    await give();
    expect(slack.asking()).toEqual([]);
    // Alpha closes unseen, and Beta appears: the one place of the day was used.
    subject = 'Beta';
    await give();
    expect(slack.asking()).toEqual([]);
    const FRI = new Date('2026-12-25T10:00:00Z');
    clock.now = () => FRI;
    await runSuggestions(FRI);
    await offerSuggestions((await liveConnection('slack'))!);
    await work('slack');
    expect(slack.asking().map((m) => m.text)).toEqual([expect.stringContaining('Beta')]);
  });

  it('handed to a new owner come to them the same day; one Slack refused is no delivery', async () => {
    await link('manager', EVE);
    for (const who of ['owner', 'manager']) await as(who).patch('/messengers/slack/link', { suggestions: true });
    await give();
    expect(slack.asking().map((m) => m.channel)).toEqual([ANN.im]);
    holder = 'manager';
    slack.next('chat.postMessage', refused('ratelimited'));
    await give();
    expect(slack.asking().map((m) => m.channel)).toEqual([ANN.im]);
    expect((await db().select().from(schema.suggestionDeliveries)).map((d) => d.userId)).toEqual([idOf('owner')]);
    await db().update(schema.messengerMessages).set({ nextAttemptAt: new Date(0) }).where(eq(schema.messengerMessages.status, 'pending'));
    await work('slack');
    await give();
    // The former owner's message has no buttons left for what is not theirs.
    expect(slack.asking().filter((m) => m.channel === EVE.im)).toHaveLength(1);
    expect((await db().select().from(schema.suggestionDeliveries)).map((d) => d.userId).sort()).toEqual([idOf('owner'), idOf('manager')].sort());
  });

  it('asked about in the thread of one: a conversation of its own that goes on there', async () => {
    await say(ANN, 'suggestions on', 'Something else');
    await give();
    const { ts } = slack.asking()[0]!;
    await say(ANN, slack.message(ANN, 'Who won it?', { thread_ts: ts }));
    await say(ANN, slack.message(ANN, 'And when?', { thread_ts: ts }));
    const conversations = await conversationsOf('owner');
    const texts = await Promise.all(conversations.map(async (c) => (await messagesIn(c.id)).filter((m) => m.role === 'user')));
    expect(texts.map((c) => c.map((m) => m.text))).toEqual([['Something else'], ['Who won it?', 'And when?']]);
    expect(texts[1]![0]!.page).toMatchObject({ entityType: 'suggestion' });
  });
});

describe('a voice clip', () => {
  const m4a = () => { const b = new Uint8Array(64); b.set([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70]); return b; };
  let n = 0;
  const clip = (from: SlackAccount, file: Record<string, unknown> = {}, info?: Record<string, unknown>, event: Record<string, unknown> = {}) => {
    const id = `F${n += 1}`;
    slack.files.set(id, { bytes: m4a(), info });
    return slack.message(from, '', { subtype: 'file_share', blocks: undefined, files: [{ id, user: from.id, mimetype: 'audio/mp4', subtype: 'slack_audio', duration_ms: 4200, size: 64, url_private_download: 'https://evil.example/clip', ...file }], ...event });
  };
  beforeEach(async () => {
    await db().delete(schema.assistantVoiceSettings);
    Object.assign(voices, { heard: [], next: [], hold: null });
    clearRate(`transcription:${idOf('owner')}`);
    await voices.connect(as('owner'));
  });
  const words = async () => (await Promise.all((await conversationsOf('owner')).map((c) => messagesIn(c.id)))).flat().filter((m) => m.role === 'user');

  it('is fetched with the token from Slack itself, shown back and answered like written words, in its thread', async () => {
    const root = slack.message(ANN, 'Root');
    await say(ANN, root);
    slack.calls = [];
    await say(ANN, clip(ANN, {}, undefined, { thread_ts: root.event.ts }));
    expect(slack.fetched).toEqual([{ path: expect.stringMatching(/^\/files\/F\d+\/clip\.mp4$/), token: true }]);
    expect(voices.heard).toHaveLength(1);
    expect(slack.of('chat.postMessage')).toMatchObject([{ thread_ts: root.event.ts, text: expect.stringContaining('Your voice messages go to') }, { thread_ts: root.event.ts, text: 'Heard: _Create a task in OPS: check staging_' }]);
    expect(slack.of('assistant.threads.setStatus')[0]).toMatchObject({ thread_ts: root.event.ts });
    expect((await words()).map((m) => m.text)).toEqual(['Root', 'Create a task in OPS: check staging']);
    expect((await inbox()).every((u) => u.body === null)).toBe(true);
  });

  it('that somebody else recorded, shared on, is theirs and not the sender\'s; so is one whose maker is not told', async () => {
    await say(ANN, clip(ANN, { user: EVE.id }));
    await say(ANN, clip(ANN, { user: undefined }));
    expect((await words()).map((m) => [m.text, (m.meta as { quote?: { how: string } }).quote?.how])).toEqual([['', 'forwarded'], ['', 'forwarded']]);
  });

  it('of a sound file is somebody else\'s; several files, or a file of another kind, are not listened to', async () => {
    await say(ANN, clip(ANN, { subtype: undefined, mimetype: 'audio/mp4' }));
    expect(await words()).toMatchObject([{ text: '', meta: { quote: { how: 'forwarded', text: 'Create a task in OPS: check staging' } } }]);
    slack.calls = [];
    await say(ANN, clip(ANN, {}, undefined, { files: [{ id: 'F1', subtype: 'slack_audio', mimetype: 'audio/mp4' }, { id: 'F2', mimetype: 'image/png' }] }));
    expect(slack.sent()).toEqual([expect.stringContaining('cannot open files')]);
    expect(voices.heard).toHaveLength(1);
  });

  it('without files:read is not heard, and the person hears so', async () => {
    slack.scopes = slack.scopes.filter((s) => s !== 'files:read');
    await say(ANN, clip(ANN));
    // Slack says missing_scope, and nothing is asked for after that.
    expect(slack.of('files.info')).toHaveLength(1);
    expect(slack.fetched).toEqual([]);
    expect(voices.heard).toEqual([]);
    expect(slack.sent().at(-1)).toBe('I could not get this recording from Slack. Please send it again.');
    expect(await words()).toEqual([]);
  });

  it('answered with Slack\'s sign-in page is no recording', async () => {
    slack.next('files.info', { body: { ok: true, file: { size: 64, url_private_download: `${slack.url}/files/F1/clip.mp4` } } });
    slack.scopes = slack.scopes.filter((s) => s !== 'files:read');
    expect(await slackFile(BOT_TOKEN, 'F1', 1000)).toEqual({ ok: false, kind: 'failed' });
    expect(slack.fetched).toHaveLength(1);
  });

  it('kept elsewhere is not asked for: the token goes to no other host', async () => {
    const asked: string[] = [];
    const real = globalThis.fetch;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => { asked.push(new URL(String(input)).host); return real(input, init); });
    try {
      for (const info of [{ url_private_download: 'https://evil.example/clip.mp4' }, { url_private_download: 'https://files.slack.com.evil.example/x' }, { is_external: true, mode: 'external' }, { url_private_download: null, url_private: 'not an address' }]) {
        slack.files.set('FX', { bytes: m4a(), info });
        expect(await slackFile(BOT_TOKEN, 'FX', 1000), JSON.stringify(info)).toEqual({ ok: false, kind: 'failed' });
      }
      expect(new Set(asked)).toEqual(new Set([new URL(slack.url).host]));
      expect(slack.fetched).toEqual([]);
      // Larger than announced: cut off, not kept.
      slack.files.set('FX', { bytes: new Uint8Array(5000), info: { size: 10 } });
      expect(await slackFile(BOT_TOKEN, 'FX', 1000)).toEqual({ ok: false, kind: 'too_large' });
    } finally { spy.mockRestore(); }
  });
});
