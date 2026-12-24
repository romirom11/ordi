/**
 * ordi's suggestions in Telegram (plan 2026-12-24-006, U4, R19), against a
 * stand-in Telegram. The engine's clock stands on Thursday 24 December 2026,
 * 10:00 UTC, where the people here live. Each guard has a test that fails
 * without it: nothing late, nothing twice, nothing seen, decided or untrue,
 * no amount while they are hidden, and a button that does what it said.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getDb, schema, and, eq, sql } from '@ordi/db';
import { ulid } from 'ulid';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { app, json, setTestSmtp } from './helpers';
import { ANN, STRANGER, as, clean, connectBot, conversationsOf, idOf, link, messagesIn, outbox, playing, press, round, runTurn, say, startSuite, stopSuite, telegram, work } from './messengers-helpers';
import { refusal } from './telegram-stand-in';
import { clock } from '../domains/messengers/suggestion-message';
import { offerSuggestions } from '../domains/messengers/suggestions';
import { startMessengerWorker, takeLease, fetchOnce, workOnce } from '../domains/messengers/worker';
import { agentActor } from '../domains/agents/run-service';
import { defineCheck, type Match, type SuggestionCheck } from '../domains/suggestions/check';
import { CHECKS } from '../domains/suggestions/checks';
import { runSuggestions } from '../domains/suggestions/engine';
import { acceptSuggestion, dismissSuggestion, getSuggestion, markSeen, reopenSuggestion, snoozeSuggestion } from '../domains/suggestions/service';
import type { Permission } from '@ordi/shared';
import { env } from '../env';

const REAL = [...CHECKS];
const THU = new Date('2026-12-24T10:00:00Z');
const APP = env.appUrl.replace(/\/+$/, '');
const db = () => getDb().db;

interface Facts { name: string; key?: string; reason?: string; title?: string; since?: string }
let world: Match<Facts>[] = [];
let projectType = '';
/** Finds what `world` holds; its first action creates a project, its second needs a day chosen first. */
const thing: SuggestionCheck = defineCheck<Facts>({
  kind: 'thing', modules: [], permissions: ['projects.create'], label: { en: 'Thing', uk: 'Річ' }, hint: { en: '-', uk: '-' },
  find: async ({ subjectIds }) => world.filter((m) => !subjectIds || subjectIds.includes(m.subjectId)),
  describe: (f, ctx) => ({
    title: ctx.locale === 'uk' ? `Без проєкту: ${f.name}` : `No project yet: ${f.title ?? f.name}`, href: `/crm/deals/${f.name}`,
    reasons: [{ text: f.since ? `waiting for ${(Date.parse(ctx.today) - Date.parse(f.since)) / 86_400_000} days` : f.reason ?? `Acme · 12 000 EUR · won yesterday`, href: `/crm/deals/${f.name}` }],
    actions: [{
      id: 'make', label: ctx.locale === 'uk' ? 'Створити проєкт' : 'Create the project', tool: 'create_project',
      fields: [{ key: 'name', kind: 'text', label: 'Project name', value: f.name }], args: (v) => ({ name: v.name, key: f.key, type: projectType }),
      done: (r) => ({ text: `Project ${r.project.key} created.`, href: `/projects/${r.project.id}` }),
    }, {
      id: 'move', label: ctx.locale === 'uk' ? 'Перенести термін' : 'Move the deadline', tool: 'update_task', editFirst: true,
      fields: [{ key: 'day', kind: 'date', label: 'New deadline', value: '2026-12-30' }], args: (v) => ({ taskId: f.name, dueDate: v.day }),
    }],
  }),
});
/** The same check on a day it cannot look. */
const broken: SuggestionCheck = { ...thing, find: async () => { throw new Error('the query failed'); } };
let keys = 0;
const match = (name: string, over: Partial<Match<Facts>> & { reason?: string } = {}): Match<Facts> => {
  const { reason, ...rest } = over;
  keys += 1;
  return { subjectType: 'deal', subjectId: name, people: [idOf('owner')], facts: { name, key: `S${String.fromCharCode(65 + Math.floor(keys / 26))}${String.fromCharCode(65 + (keys % 26))}`, ...(reason ? { reason } : {}) }, fingerprint: 'v1', score: 50, ...rest };
};

const connection = async () => (await db().select().from(schema.messengerConnections))[0]!;
const owner = () => agentActor(idOf('owner'));
const rows = () => db().select().from(schema.suggestions).orderBy(schema.suggestions.createdAt, schema.suggestions.id);
const one = async () => (await rows())[0]!;
const projectsNamed = (name: string) => db().select().from(schema.projects).where(eq(schema.projects.name, name));
/** The hourly pass, then the worker's look at what it gave out, and what that sends. */
const places = async (now = THU) => { clock.now = () => now; await runSuggestions(now); };
const send = async () => { await offerSuggestions(await connection()); await work(); };
const giveAndSend = async (now = THU) => { await places(now); await send(); };
const switchOn = async (on = true) => { expect((await as('owner').patch('/messengers/telegram/link', { suggestions: on })).status).toBe(200); };
const settings = (set: Record<string, unknown>) => db().update(schema.users).set({ suggestionSettings: set }).where(eq(schema.users.id, idOf('owner')));
const workspace = async (set: Record<string, unknown> = {}) => {
  await db().execute(sql`insert into workspace_settings (id) values ('workspace') on conflict do nothing`);
  await db().update(schema.workspaceSettings).set({ suggestionSettings: {}, workingDays: [1, 2, 3, 4, 5], ...set }).where(eq(schema.workspaceSettings.id, 'workspace'));
};
const plain = (html: string) => html.replace(/<a href="([^"]*)">((?:(?!<\/a>).)*)<\/a>/g, '$2 ($1)').replace(/<[^>]+>/g, '');
const shown = () => plain([...telegram.shown.values()].at(-1)!.text);
const labels = () => telegram.asking().at(-1)?.buttons.map((b) => b.text) ?? [];
const later = async (seconds: number) => {
  await db().execute(sql`alter table messenger_messages disable trigger user`);
  await db().execute(sql`update messenger_messages set next_attempt_at = next_attempt_at - make_interval(secs => ${seconds}), updated_at = updated_at - make_interval(secs => ${seconds})`);
  await db().execute(sql`alter table messenger_messages enable trigger user`);
};

beforeAll(async () => {
  await startSuite('SGT');
  projectType = (await db().select().from(schema.projects).limit(1))[0]!.projectTypeId;
});
afterAll(async () => { clock.now = () => new Date(); CHECKS.splice(0, CHECKS.length, ...REAL); await workspace(); await stopSuite(); });
beforeEach(async () => {
  await clean();
  await db().delete(schema.suggestions);
  // The projects an earlier test made are not this one's.
  await db().update(schema.projects).set({ name: 'Earlier' }).where(sql`${schema.projects.name} like 'Alpha%'`);
  await db().update(schema.users).set({ suggestionSettings: {}, locale: 'en', timezone: 'UTC' });
  await workspace();
  CHECKS.splice(0, CHECKS.length, thing);
  world = [match('Alpha')];
  await connectBot();
  await link('owner', ANN);
  await switchOn();
});

describe('over MCP', () => {
  it('the switch is read and changed with the other suggestion settings, by a token that may write', async () => {
    const call = async (input: Record<string, unknown>, name: string, args: Record<string, unknown> = {}) => {
      const { token } = await json(as('owner').post('/auth/tokens', { name: 't', ...input }));
      const client = new Client({ name: 'test', version: '0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${env.port}/api/v1/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
      try {
        const out = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: { text: string }[] };
        return out.isError ? out.content[0]!.text : JSON.parse(out.content[0]!.text);
      } finally { await client.close(); }
    };
    const may = { scopes: ['assistant.use'] };
    expect((await call(may, 'get_suggestion_settings')).messengers).toEqual([{ messenger: 'telegram', linked: true, suggestions: true }]);
    expect(await call(may, 'update_suggestion_settings', { messengers: { telegram: false } })).toEqual({ messengers: [{ messenger: 'telegram', linked: true, suggestions: false }] });
    expect((await json(as('owner').get('/messengers/mine'))).data[0].link.suggestions).toBe(false);
    expect(await call({ scopes: ['projects.read'] }, 'update_suggestion_settings', { messengers: { telegram: true } })).toContain('assistant.use');
    const { token } = await json(as('owner').post('/auth/tokens', { name: 'r', scopes: ['assistant.use'], readOnly: true }));
    const res = await app.request('/api/v1/messengers/telegram/link', { method: 'PATCH', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ suggestions: true }) });
    expect(res.status).toBe(403);
    expect((await json(as('owner').get('/messengers/mine'))).data[0].link.suggestions).toBe(false);
  });
});

describe('switching them on', () => {
  it('is off until the person asks for it, in their profile or in the chat, and off again the same way', async () => {
    await as('owner').del('/messengers/telegram/link');
    await link('owner', ANN);
    expect((await json(as('owner').get('/messengers/mine'))).data[0]).toMatchObject({ link: { suggestions: false }, amounts: false });
    await giveAndSend();
    expect(telegram.sent()).toEqual([]);

    await say(ANN, '/help');
    expect(telegram.sent().at(-1)).toContain('/suggestions_on');
    await say(ANN, '/suggestions_on');
    expect(telegram.sent().at(-1)).toContain('at most 3 a day, on working days from 09:00 to 18:00');
    expect(telegram.sent().at(-1)).toContain('Those about invoices and money stay in ordi');
    expect((await json(as('owner').get('/messengers/mine'))).data[0].link.suggestions).toBe(true);
    // Today's place, given out before it was switched on.
    await send();
    expect(telegram.asking()).toHaveLength(1);

    await say(ANN, '/suggestions_off');
    world.push(match('Beta'));
    telegram.calls = [];
    await giveAndSend();
    expect(telegram.sent()).toEqual([]);
    // Somebody else's switch is not theirs, and nobody without an account has one.
    expect((await as('member').patch('/messengers/telegram/link', { suggestions: true })).status).toBe(404);
    await settings({ enabled: false });
    await say(ANN, '/suggestions_on');
    expect(telegram.sent().at(-1)).toContain('switched off in ordi');
  });

  it('forwarded, the command is somebody else\'s text', async () => {
    await say(ANN, { text: '/suggestions_off', forward_origin: { type: 'hidden_user', sender_user_name: 'Eve' } });
    expect((await json(as('owner').get('/messengers/mine'))).data[0].link.suggestions).toBe(true);
  });
});

describe('the message', () => {
  it('has the words of the Inbox, its first action, Later and Not needed; what needs a choice is a link', async () => {
    await giveAndSend();
    const { key } = world[0]!.facts;
    expect(key).toBeTruthy();
    expect(shown()).toBe([
      `No project yet: Alpha (${APP}/crm/deals/Alpha)`, 'Acme · won yesterday', '', 'Project name: Alpha', `Move the deadline in ordi (${APP}/inbox)`,
    ].join('\n'));
    expect(labels()).toEqual(['Create the project', 'Later', 'Not needed']);
    const [message] = telegram.calls.filter((c) => c.method === 'sendMessage');
    expect(message!.body.reply_markup.inline_keyboard.map((r: unknown[]) => r.length)).toEqual([1, 2]);

    await db().update(schema.users).set({ locale: 'uk' });
    await db().update(schema.assistantSettings).set({ messengerAmounts: true });
    world = [match('Бета')];
    await giveAndSend();
    expect(shown()).toContain('Без проєкту: Бета');
    expect(shown()).toContain('Acme · 12 000 EUR · won yesterday');
    expect(labels()).toEqual(['Створити проєкт', 'Пізніше', 'Не потрібно']);
    // Nobody asked a model for any of it.
    expect(await runTurn()).toBeNull();
  });

  it('comes for the places the day has, by weight, and never twice for one place', async () => {
    world = [match('A', { score: 10 }), match('B', { score: 90 }), match('C', { score: 50 })];
    await settings({ dailyLimit: 2 });
    await places();
    const c = await connection();
    await Promise.all([offerSuggestions(c), offerSuggestions(c), offerSuggestions(c)]);
    await Promise.all([workOnce('telegram'), workOnce('telegram')]);
    await send();
    await giveAndSend(new Date(THU.getTime() + 3_600_000));
    expect(telegram.sent().map((t) => /yet: (\w)/.exec(t)?.[1])).toEqual(['B', 'C']);
  });

  it('an unknown sending is not repeated, a refused one waits as long as Telegram asks', async () => {
    telegram.next('sendMessage', 'drop');
    await giveAndSend();
    await later(600);
    await send();
    expect(telegram.sent()).toHaveLength(1);
    world = [match('Beta')];
    telegram.next('sendMessage', refusal(429, 'Too Many Requests', { retry_after: 30 }));
    await giveAndSend();
    await later(60);
    await send();
    expect(telegram.sent()).toHaveLength(3);
    expect(telegram.asking().map((m) => m.text)).toEqual([expect.stringContaining('Beta')]);
  });

  it('the worker sends it by itself', async () => {
    await places();
    await db().update(schema.messengerConnections).set({ leaseOwner: null, leaseUntil: null });
    const stop = startMessengerWorker();
    try { for (let i = 0; !telegram.sent().length && i < 100; i += 1) await new Promise((r) => { setTimeout(r, 100); }); } finally { await stop(); }
    expect(telegram.sent()).toHaveLength(1);
  }, 20_000);
});

describe('the day\'s limit', () => {
  it('counts what was delivered, whatever became of it: closed by itself, or handed to somebody else', async () => {
    await settings({ dailyLimit: 1 });
    await giveAndSend();
    expect(telegram.sent()).toHaveLength(1);
    // Taken care of before the person looked: the day's place is used all the same.
    world = [match('Beta')];
    await giveAndSend(new Date(THU.getTime() + 3_600_000));
    expect((await rows()).map((r) => [r.status, r.shownOn])).toEqual([['resolved', '2026-12-24'], ['open', null]]);
    expect(telegram.sent()).toHaveLength(1);
    await giveAndSend(new Date('2026-12-25T10:00:00Z'));
    expect(telegram.sent()).toHaveLength(2);
    // Beta gets another owner, who has a day of their own.
    world = [{ ...world[0]!, people: [idOf('manager')] }, match('Gamma')];
    await giveAndSend(new Date('2026-12-25T11:00:00Z'));
    expect(telegram.sent()).toHaveLength(2);
  });

  it('counts toward its kind too, and leaves a place that never reached the person free', async () => {
    await settings({ dailyLimit: 5 });
    world = [match('A'), match('B')];
    await giveAndSend();
    world = [match('C'), match('D')];
    await giveAndSend(new Date(THU.getTime() + 3_600_000));
    expect(telegram.sent()).toHaveLength(2);
    // Without the messenger it is as it was: what nobody saw took nothing.
    await db().delete(schema.messengerMessages);
    await db().delete(schema.suggestionDeliveries);
    await runSuggestions(new Date(THU.getTime() + 7_200_000));
    expect((await rows()).filter((r) => r.status === 'open' && r.shownOn).length).toBe(2);
  });
});

describe('what is not sent', () => {
  const after = async (what: () => Promise<unknown>) => { await places(); await offerSuggestions(await connection()); await what(); await work(); expect(telegram.sent()).toEqual([]); };

  it.each<[string, () => Promise<unknown>]>([
    ['the person has seen it', async () => markSeen(await owner(), [(await one()).id], THU)],
    ['it is put off', async () => snoozeSuggestion(await owner(), (await one()).id, 'tomorrow', THU)],
    ['it is dismissed', async () => dismissSuggestion(await owner(), (await one()).id, THU)],
    ['it is no longer true, and the pass has not noticed yet', async () => { world = []; }],
    ['its kind is switched off', async () => settings({ off: ['thing'] })],
    ['suggestions are switched off for the workspace', async () => workspace({ suggestionSettings: { enabled: false } })],
    ['they are switched off for the messenger', async () => switchOn(false)],
    ['the hours are over', async () => { clock.now = () => new Date('2026-12-24T18:01:00Z'); }],
    ['the day is over', async () => { clock.now = () => new Date('2026-12-25T10:00:00Z'); }],
    ['its record has another owner, and the pass has not noticed yet', async () => { world[0] = { ...world[0]!, people: [idOf('manager'), idOf('owner')] }; }],
    ['its check does not work', async () => { CHECKS.splice(0, CHECKS.length, broken); }],
  ])('at the moment of sending: %s', async (_why, change) => { await after(change); });

  it('to a person whose role lost the access since', async () => {
    const [user] = await db().select({ roleId: schema.users.roleId }).from(schema.users).where(eq(schema.users.id, idOf('owner')));
    const which = and(eq(schema.rolePermissions.roleId, user!.roleId), eq(schema.rolePermissions.permission, 'projects.create'));
    try { await after(async () => { await db().delete(schema.rolePermissions).where(which); }); } finally {
      await db().insert(schema.rolePermissions).values({ roleId: user!.roleId, permission: 'projects.create' });
    }
  });

  it('late: after a night, a weekend or a stopped worker only today\'s places come', async () => {
    world = [match('A'), match('B'), match('C'), match('D'), match('E')];
    // Two working days with nobody to send them.
    await places(new Date('2026-12-22T10:00:00Z'));
    await places(new Date('2026-12-23T10:00:00Z'));
    clock.now = () => new Date('2026-12-24T07:00:00Z');
    await send();
    expect(telegram.sent()).toEqual([]);
    clock.now = () => THU;
    await send();
    expect(telegram.sent()).toEqual([]);
    // Not even kept for later.
    expect((await outbox()).filter((m) => m.kind === 'suggestion')).toEqual([]);
    await giveAndSend();
    expect(telegram.sent()).toHaveLength(2);
    clock.now = () => new Date('2026-12-26T10:00:00Z');
    await send();
    expect(telegram.sent()).toHaveLength(2);
  });
});

describe('the buttons', () => {
  it('the action runs once, as the person, and the message says what it did', async () => {
    await giveAndSend();
    const message = telegram.asking()[0]!;
    // Two presses at once, then the same button again, and from another account.
    telegram.press(ANN, 'Create the project', message);
    telegram.press(ANN, 'Create the project', message);
    telegram.press(STRANGER, 'Create the project', message);
    await round();
    await press(ANN, { data: message.buttons[0]?.callback_data ?? 'gone' }, message);
    expect(await projectsNamed('Alpha')).toHaveLength(1);
    const [project] = await projectsNamed('Alpha');
    expect(project!.createdBy).toBe(idOf('owner'));
    expect(shown()).toBe(`No project yet: Alpha (${APP}/crm/deals/Alpha)\n\nProject ${project!.key} created. (${APP}/projects/${project!.id})`);
    expect(telegram.asking()).toHaveLength(0);
    expect(await one()).toMatchObject({ status: 'accepted', outcome: 'done' });
    expect((await one()).seenAt).not.toBeNull();
  });

  it('Later asks until when, Back returns, and the choice is the Inbox\'s', async () => {
    await giveAndSend();
    await press(ANN, 'Later');
    expect(labels()).toEqual(['Tomorrow', 'In 3 days', 'Next week', 'Back']);
    await press(ANN, 'Back');
    expect(labels()).toEqual(['Create the project', 'Later', 'Not needed']);
    await press(ANN, 'Later');
    await press(ANN, 'In 3 days');
    expect(shown()).toMatch(/Put off until 27 December\.$/);
    expect(await one()).toMatchObject({ status: 'snoozed', snoozedUntil: new Date('2026-12-27T00:00:00Z') });
    expect((await one()).seenAt).not.toBeNull();
    expect(telegram.asking()).toHaveLength(0);
    // Back for a place of its own on a working day, it is a new message.
    await giveAndSend(new Date('2026-12-28T10:00:00Z'));
    expect(telegram.sent()).toHaveLength(2);
  });

  it('Not needed is the Inbox\'s dismissal', async () => {
    await giveAndSend();
    await press(ANN, 'Not needed');
    expect(shown()).toMatch(/Marked as not needed\.$/);
    expect(await one()).toMatchObject({ status: 'dismissed' });
    await giveAndSend(new Date('2026-12-25T10:00:00Z'));
    expect(telegram.sent()).toHaveLength(1);
  });

  it.each<[string, () => Promise<unknown>, RegExp]>([
    ['done', async () => { const actor = await owner(); const { id } = await one(); const v = await getSuggestion(actor, id, THU); return acceptSuggestion(actor, id, { action: 'make', rev: v.actions[0]!.rev! }, THU); }, /Project \w+ created\./],
    ['put off', async () => snoozeSuggestion(await owner(), (await one()).id, 'tomorrow', THU), /Put off until 25 December\./],
    ['dismissed', async () => dismissSuggestion(await owner(), (await one()).id, THU), /Marked as not needed\./],
    ['no longer true', async () => { world = []; return runSuggestions(THU); }, /Already taken care of\./],
  ])('in ordi %s: the message says so and loses its buttons', async (_what, decide, said) => {
    await giveAndSend();
    await decide();
    await work();
    expect(shown()).toMatch(said);
    expect(telegram.asking()).toHaveLength(0);
    expect(telegram.sent()).toHaveLength(1);
  });

  it('a suggestion that changed shows again instead of running, and so for Later and Not needed', async () => {
    await giveAndSend();
    world[0]!.facts.name = 'Alpha Two';
    await press(ANN, 'Create the project');
    expect(await projectsNamed('Alpha')).toHaveLength(0);
    expect(await projectsNamed('Alpha Two')).toHaveLength(0);
    expect(shown()).toContain('This changed after you were asked, so nothing was done.');
    expect(shown()).toContain('No project yet: Alpha Two');
    // News about the same record: dismissing it would silence what the person has not read.
    world[0]!.fingerprint = 'v2';
    await press(ANN, 'Not needed');
    expect(await one()).toMatchObject({ status: 'open' });
    expect(shown()).toContain('This changed after you were asked');
    await press(ANN, 'Create the project');
    expect(await projectsNamed('Alpha Two')).toHaveLength(1);
  });

  it.each<[string, () => void]>([
    ['its reason', () => { world[0]!.facts.reason = 'Acme · lost again yesterday'; }],
    ['the record\'s name', () => { world[0]!.facts.title = 'Alpha, renamed'; }],
  ])('what the card says is part of what the person agreed to: %s', async (_what, change) => {
    await giveAndSend();
    change();
    await press(ANN, 'Create the project');
    expect(await projectsNamed('Alpha')).toHaveLength(0);
    expect(shown()).toContain('This changed after you were asked');
    await press(ANN, 'Create the project');
    expect(await projectsNamed('Alpha')).toHaveLength(1);
  });

  it('that a day has passed is no change', async () => {
    world[0]!.facts.since = '2026-12-20';
    await giveAndSend();
    expect(shown()).toContain('waiting for 4 days');
    clock.now = () => new Date('2026-12-25T10:00:00Z');
    await press(ANN, 'Create the project');
    expect(await projectsNamed('Alpha')).toHaveLength(1);
  });

  it('put off in ordi in the moment between, it does not run', async () => {
    await giveAndSend();
    const { id } = await one();
    const actor = await owner();
    const { rev } = (await getSuggestion(actor, id, THU)).actions[0]!;
    await snoozeSuggestion(actor, id, 'tomorrow', THU);
    await expect(acceptSuggestion(actor, id, { action: 'make', rev: rev! }, THU, { strict: true })).rejects.toThrow('already decided');
    expect(await one()).toMatchObject({ status: 'snoozed' });
    // The press itself, with the snooze landing while it waits for the row.
    await reopenSuggestion(actor, id, THU);
    await work();
    let pressed!: Promise<unknown>;
    await db().transaction(async (tx) => {
      await tx.execute(sql`select 1 from suggestions where id = ${id} for update`);
      pressed = press(ANN, 'Create the project');
      const waits = async () => ((await db().execute(sql`select 1 from pg_stat_activity where wait_event_type = 'Lock' and query ilike '%suggestions%'`)) as unknown as unknown[]).length > 0;
      for (let i = 0; !(await waits()); i += 1) { if (i > 100) throw new Error('waited too long'); await new Promise((r) => { setTimeout(r, 50); }); }
      await tx.update(schema.suggestions).set({ status: 'snoozed', snoozedUntil: new Date('2026-12-25T00:00:00Z') }).where(eq(schema.suggestions.id, id));
    });
    await pressed;
    expect(await projectsNamed('Alpha')).toHaveLength(0);
    expect(shown()).toMatch(/Put off until 25 December\.$/);
  });

  it('a press counts as seen at once, also when it only looks at Later and comes back', async () => {
    await giveAndSend();
    expect((await one()).seenAt).toBeNull();
    await press(ANN, 'Later');
    expect((await one()).seenAt).not.toBeNull();
    await press(ANN, 'Back');
    expect(await one()).toMatchObject({ status: 'open' });
  });

  it('taken back in ordi, the current message has its buttons again, and an older one does not', async () => {
    await giveAndSend();
    const first = telegram.lastSentId;
    await press(ANN, 'Later');
    await press(ANN, 'Tomorrow');
    await giveAndSend(new Date('2026-12-25T10:00:00Z'));
    expect(telegram.sent()).toHaveLength(2);
    await press(ANN, 'Not needed');
    expect(telegram.asking()).toHaveLength(0);
    await reopenSuggestion(await owner(), (await one()).id, clock.now());
    await work();
    expect(telegram.asking().map((m) => m.id)).toEqual([telegram.lastSentId]);
    expect(plain(telegram.shown.get(first)!.text)).toMatch(/Put off until 25 December\.$/);
    expect(labels()).toEqual(['Create the project', 'Later', 'Not needed']);
    await press(ANN, 'Create the project');
    expect(await projectsNamed('Alpha')).toHaveLength(1);
  });

  it('put off and due again it comes as a new message, not as buttons under the old one', async () => {
    await giveAndSend();
    const first = telegram.lastSentId;
    await press(ANN, 'Later');
    await press(ANN, 'Tomorrow');
    // Woken before its hour of sending: the old message stays as it ended.
    await places(new Date('2026-12-25T10:00:00Z'));
    await work();
    expect(telegram.shown.get(first)!.buttons).toEqual([]);
    expect(plain(telegram.shown.get(first)!.text)).toMatch(/Put off until 25 December\.$/);
  });

  it('its record has another owner since: the former one can no longer run it, nor read it there', async () => {
    await giveAndSend();
    world[0] = { ...world[0]!, people: [idOf('manager'), idOf('owner')] };
    await press(ANN, 'Create the project');
    expect(await projectsNamed('Alpha')).toHaveLength(0);
    expect(shown()).toContain('can no longer be shown here');
    // Under the lock as well, whatever was read before it.
    const { id } = await one();
    const actor = await owner();
    const { rev } = (await getSuggestion(actor, id, THU)).actions[0]!;
    await expect(acceptSuggestion(actor, id, { action: 'make', rev: rev! }, THU, { strict: true })).rejects.toThrow('not found');
  });

  it('what failed in ordi is told in the message too', async () => {
    const [taken] = await db().select().from(schema.projects).limit(1);
    world[0]!.facts.key = taken!.key;
    await giveAndSend();
    const { id } = await one();
    const { rev } = (await getSuggestion(await owner(), id, THU)).actions[0]!;
    await acceptSuggestion(await owner(), id, { action: 'make', rev: rev! }, THU);
    await work();
    expect(shown()).toMatch(/It did not work: .*key/i);
    expect(labels()).toEqual(['Create the project', 'Later', 'Not needed']);
    const edits = () => telegram.calls.filter((c) => c.method === 'editMessageText').length;
    const before = edits();
    await work();
    expect(edits()).toBe(before);
  });

  it('what failed says why and stays open', async () => {
    const [taken] = await db().select().from(schema.projects).limit(1);
    world[0]!.facts.key = taken!.key;
    await giveAndSend();
    await press(ANN, 'Create the project');
    expect(shown()).toMatch(/It did not work: .*key/i);
    expect(labels()).toEqual(['Create the project', 'Later', 'Not needed']);
    expect(await one()).toMatchObject({ status: 'open' });
  });

  it('does nothing for a person who lost the access, and shows nothing of it any more', async () => {
    await giveAndSend();
    const [user] = await db().select({ roleId: schema.users.roleId }).from(schema.users).where(eq(schema.users.id, idOf('owner')));
    const which = and(eq(schema.rolePermissions.roleId, user!.roleId), eq(schema.rolePermissions.permission, 'projects.create'));
    await db().delete(schema.rolePermissions).where(which);
    try { await press(ANN, 'Create the project'); } finally { await db().insert(schema.rolePermissions).values({ roleId: user!.roleId, permission: 'projects.create' }); }
    expect(await projectsNamed('Alpha')).toHaveLength(0);
    expect(shown()).toBe(`This can no longer be shown here. Look in ordi: ${APP}/inbox`);
    expect(telegram.asking()).toHaveLength(0);
  });

  it('a press that waited while ordi was down does nothing, and one made afterwards counts', async () => {
    await giveAndSend();
    await db().update(schema.messengerConnections).set({ lastSeenAt: new Date(Date.now() - 6 * 60_000) });
    await press(ANN, 'Create the project');
    expect(await projectsNamed('Alpha')).toHaveLength(0);
    expect(shown()).toMatch(/^Your press reached ordi late, so nothing was done\./);
    expect(await one()).toMatchObject({ status: 'open' });
    await press(ANN, 'Create the project');
    expect(await projectsNamed('Alpha')).toHaveLength(1);
  });

  it.each(['message to edit not found', 'message can\'t be edited'])('"%s": the answer to a press comes as a new message, once', async (why) => {
    await giveAndSend();
    const old = telegram.asking().at(-1)!;
    const buttons = [...old.buttons];
    // The question first: the new message asks, and the old one's buttons decide nothing more.
    telegram.next('editMessageText', refusal(400, `Bad Request: ${why}`));
    telegram.next('editMessageReplyMarkup', refusal(400, `Bad Request: ${why}`));
    world[0]!.facts.name = 'Alpha Two';
    await press(ANN, 'Create the project');
    expect(telegram.sent()).toHaveLength(2);
    const fresh = telegram.asking().at(-1)!;
    expect(fresh.id).not.toBe(old.id);
    expect(plain(fresh.text)).toMatch(/^This changed after you were asked, so nothing was done\..*No project yet: Alpha Two/s);
    for (const b of buttons) await press(ANN, { data: b.callback_data }, old);
    expect(await one()).toMatchObject({ status: 'open' });
    // Seen since the press, and still this one is sent and decides.
    telegram.next('editMessageText', refusal(400, `Bad Request: ${why}`));
    await press(ANN, 'Create the project', fresh);
    expect(await projectsNamed('Alpha Two')).toHaveLength(1);
    await later(3600);
    await work();
    expect(telegram.sent()).toHaveLength(3);
    expect(plain(telegram.sent().at(-1)!)).toMatch(/^No project yet: Alpha Two.*Project \w+ created\./s);
  });

  it('deleted in the chat and decided in ordi, it is not written about again', async () => {
    await giveAndSend();
    telegram.next('editMessageText', refusal(400, 'Bad Request: message to edit not found'));
    await dismissSuggestion(await owner(), (await one()).id, THU);
    await work();
    await later(3600);
    await work();
    expect(telegram.sent()).toHaveLength(1);
    expect(telegram.calls.filter((c) => c.method === 'editMessageText')).toHaveLength(1);
  });

  it('a press whose process died is asked again, and one more day replaces the older message', async () => {
    await giveAndSend();
    const row = (await outbox()).find((m) => m.kind === 'suggestion')!;
    telegram.press(ANN, 'Create the project');
    await fetchOnce((await takeLease('telegram', 'worker-a'))!, 'worker-a', new AbortController().signal);
    // Taken, and nothing done with it.
    await db().update(schema.messengerUpdates).set({ handledAt: new Date(), body: null });
    await db().update(schema.messengerMessages).set({ view: 'deciding' }).where(eq(schema.messengerMessages.id, row.id));
    await later(120);
    await work();
    expect(shown()).toContain('interrupted before anything was done');
    expect(labels()[0]).toBe('Create the project');

    await giveAndSend(new Date('2026-12-25T10:00:00Z'));
    const both = [...telegram.shown.values()].filter((m) => m.text.includes('Alpha'));
    expect(both.map((m) => m.buttons.length)).toEqual([0, 3]);
    expect(both[0]!.text).toContain('See the newer message');
  });
});

describe('a reply to it', () => {
  const replyTo = (text: string) => ({ text, reply_to_message: { message_id: telegram.lastSentId, from: { id: 700100200, is_bot: true, first_name: 'b' }, chat: { id: ANN.id, type: 'private' }, text: 'x' } });

  it('starts a conversation about it, as Discuss does, and a second reply goes on in it', async () => {
    const seen = playing(async () => 'Because the deal was won.');
    await say(ANN, 'Something else');
    await runTurn();
    await work();
    await giveAndSend();
    const { id } = await one();
    const message = telegram.lastSentId;
    await say(ANN, replyTo('Why this?'), 'And is it urgent?');
    await runTurn();
    expect(seen[1]!.prompt).toContain('Written in: Telegram');
    // Its id only: the title was written under the settings of that moment.
    expect(seen[1]!.prompt).toContain(`Replies to: your message there about suggestion (id ${id})`);
    expect(seen[1]!.prompt).not.toContain('No project yet');
    expect(seen[1]!.prompt).toMatch(/Why this\?[\s\S]*And is it urgent\?/);
    expect((await one()).seenAt).not.toBeNull();
    const conversations = await conversationsOf('owner');
    expect(conversations).toHaveLength(2);
    expect((await messagesIn(conversations[1]!.id))[0]!.page).toEqual({ entityType: 'suggestion', entityId: id });

    await say(ANN, '/new', 'Elsewhere');
    await runTurn();
    telegram.lastSentId = message;
    await say(ANN, replyTo('One more thing about it'));
    expect((await messagesIn(conversations[1]!.id)).at(-1)!.text).toBe('One more thing about it');
    // The buttons are still there: asking decides nothing.
    expect(telegram.asking()).toHaveLength(1);
  });
});

describe('money', () => {
  const show = (showAmounts: boolean) => as('owner').patch('/messengers/settings', { showAmounts });

  it('a reminder to a client: not sent while amounts are hidden; else asked twice with the address, and sent once', async () => {
    const { invoiceOverdue } = await import('../domains/suggestions/checks/invoice-overdue');
    CHECKS.splice(0, CHECKS.length, invoiceOverdue);
    await setTestSmtp(true);
    try {
      const company = ulid();
      await db().insert(schema.companies).values({ id: company, name: 'Lumen', billingEmail: 'ap@lumen.test', ownerId: idOf('owner'), createdBy: idOf('owner') });
      const id = ulid();
      // Sending goes through the tool, which reads the real clock: this one lives today, whatever day and hour it is.
      const now = new Date();
      await workspace({ workingDays: [1, 2, 3, 4, 5, 6, 7] });
      await settings({ fromHour: 0, toHour: 24 });
      const dueDate = new Date(now.getTime() - 14 * 86_400_000).toISOString().slice(0, 10);
      await db().insert(schema.invoices).values({ id, companyId: company, number: 'INV-0042', issueDate: '2026-11-01', dueDate, status: 'sent', currency: 'EUR', publicToken: ulid(), subtotal: '600', total: '600', language: 'en', sentAt: new Date('2026-11-01T09:00:00Z'), createdBy: idOf('owner') } as never);
      await giveAndSend(now);
      expect(await one()).toMatchObject({ kind: 'invoice_overdue', status: 'open' });
      expect(telegram.sent()).toEqual([]);

      await show(true);
      await db().delete(schema.suggestions);
      await giveAndSend(now);
      expect(shown()).toContain('Invoice INV-0042 is 14 days overdue: Lumen');
      expect(shown()).toContain('600 EUR owed');
      expect(shown()).toContain('To: ap@lumen.test');
      const letters = () => db().select().from(schema.emailDeliveries);
      await press(ANN, 'Send the reminder');
      expect(await letters()).toHaveLength(0);
      expect(labels()).toEqual(['Yes: Send the reminder, ap@lumen.test', 'Back']);
      // The address changed under the question: nothing goes, and it is asked about the new one.
      await db().update(schema.companies).set({ billingEmail: 'new@lumen.test' }).where(eq(schema.companies.id, company));
      await press(ANN, 'Yes');
      expect(await letters()).toHaveLength(0);
      expect(shown()).toContain('This changed after you were asked');
      await press(ANN, 'Send the reminder');
      expect(labels()[0]).toContain('new@lumen.test');
      await press(ANN, 'Yes');
      expect(await letters()).toHaveLength(1);
      expect(shown()).toContain('Reminder is on its way to new@lumen.test.');

      // Hidden again, one that is already in the chat can no longer be used there.
      await db().delete(schema.suggestions);
      await db().delete(schema.emailDeliveries);
    } finally { await setTestSmtp(false); }
  });

  it('the second question lapses with its buttons, and a decision in ordi ends it at once', async () => {
    await giveAndSend();
    const { id } = (await outbox()).find((m) => m.kind === 'suggestion')!;
    // As it stands after the first press of something that leaves the company.
    const asking = () => db().update(schema.messengerMessages).set({ view: 'confirm' }).where(eq(schema.messengerMessages.id, id));
    await asking();
    await work();
    expect((await outbox()).find((m) => m.id === id)!.view).toBe('confirm');
    await db().update(schema.messengerButtons).set({ expiresAt: new Date(Date.now() - 1000) });
    await work();
    expect((await outbox()).find((m) => m.id === id)!.view).toBe('question');
    expect(labels()).toEqual(['Create the project', 'Later', 'Not needed']);
    await asking();
    await dismissSuggestion(await owner(), (await one()).id, THU);
    await work();
    expect(shown()).toMatch(/Marked as not needed\.$/);
  });

  it('switched off after it was sent: a press shows nothing of it and does nothing', async () => {
    CHECKS.splice(0, CHECKS.length, { ...thing, permissions: ['projects.create', 'finance.read'] });
    await show(true);
    await giveAndSend();
    expect(shown()).toContain('12 000 EUR');
    await show(false);
    await press(ANN, 'Create the project');
    expect(await projectsNamed('Alpha')).toHaveLength(0);
    expect(shown()).toContain('can no longer be shown here');
  });

  /**
   * One set of facts per check, every amount in it 73310. A new check has no
   * facts here and fails; give it some, amounts included, and this test says
   * whether they stay out of the message.
   */
  const at = '2026-12-23T09:00:00.000Z';
  const FACTS: Record<string, { facts: object; money: boolean; permissions?: Permission[] }> = {
    deal_won_no_project: { money: true, facts: { dealId: 'd1', title: 'Shop', company: 'Acme', amount: '73310', currency: 'EUR', wonAt: at, projectTypeId: 't', projectKey: 'ACM' } },
    hours_not_invoiced: { money: true, facts: {
      companyId: 'c1', company: 'Acme', from: '2026-11-01', to: '2026-11-30', projects: [{ id: 'p1', name: 'Shop' }], hours: 18, unrated: null, hiddenHours: 0, canSetRate: false,
      bill: { currency: 'EUR', total: 73310, rev: 'r', lines: [{ description: 'Work', hours: 18, rate: 73310, amount: 73310 }], moreLines: 0, apart: [], loose: null },
    } },
    invoice_overdue: { money: true, facts: {
      invoiceId: 'i1', number: 'INV-1', companyId: 'c1', company: 'Acme', currency: 'EUR', dueDate: '2026-12-10', owed: 73310, total: 73310, to: 'ap@acme.test', mailConfigured: true, remindedOn: null, failed: null,
      letter: { subject: 'Invoice', owedLine: 'You owe 73310 EUR', body: 'Please pay', button: 'Pay', note: '-' }, rev: 'r',
    } },
    accepted_not_invoiced: { money: true, facts: {
      quoteId: 'q1', kind: 'change_order', number: 'CO-2026-0001', what: 'Shop', company: 'Acme', currency: 'EUR', total: 73310, tax: 0, acceptedAt: at,
      lines: [{ description: 'Shop', amount: 73310 }], moreLines: 0, discount: 0, maybe: null,
    } },
    lead_unanswered: { money: false, facts: { kind: 'lead', id: 'l1', title: 'Shop', company: 'Acme', who: 'Anna', firstName: 'Anna', channel: 'email', contactId: null, assignTo: null, nextDay: '2026-12-25', repliedAt: at, said: 'Is it 73310 EUR?', language: 'en' } },
    sales_stalled: { money: true, facts: { kind: 'deal', id: 'd1', title: 'Shop', company: 'Acme', who: 'Anna', firstName: 'Anna', channel: 'email', contactId: null, assignTo: null, nextDay: '2026-12-25', stage: 'Talks', amount: '73310', currency: 'EUR', quietSince: '2026-12-01T09:00:00.000Z', replied: true, language: 'en' } },
    task_stuck_in_review: { money: false, facts: { way: 'close', taskId: 't1', projectId: 'p1', ref: 'WEB-1', title: 'Form', project: 'Shop', status: 'Review', since: '2026-12-15T09:00:00.000Z', dueDate: null, assignees: [], done: { id: 's1', name: 'Done' } } },
    task_due_not_started: { money: false, facts: { taskId: 't1', projectId: 'p1', ref: 'WEB-1', title: 'Form', project: 'Shop', status: 'Todo', dueDate: '2026-12-25', newDate: '2026-12-30', urgent: false, start: { id: 's1', name: 'Doing' } } },
    content_due_not_approved: { money: false, facts: { side: 'review', brandId: 'b1', brand: 'Acme', posts: [[{ id: 'x1', version: 1, topic: 'News', parts: ['Now for 73310 EUR'], account: '@acme', publishAt: '2026-12-25T09:00:00.000Z', mediaNote: null, channel: 'Acme news', problems: [] }]] } },
    // As its find() makes it: money in the card needs finance.read, a card for a lead without it is about hours alone.
    budget_running_out: { money: true, permissions: ['finance.read'], facts: {
      projectId: 'p1', name: 'Shop', state: 'forecast_over', hoursLeft: 40, openTasks: 3, hoursPerWeek: 10, targetDate: null, unratedHours: 4, rev: 'r', canRaise: true,
      parts: [{ currency: 'EUR', state: 'forecast_over', month: null, budget: 73310, used: 73310, percent: 80, forecast: 73310, basis: 'estimates', runsOut: '2027-01-14', daysEarly: 15 }],
    } },
    request_outside_scope: { money: false, facts: {
      requestId: 'r1', projectId: 'p1', project: 'Shop', verdict: 'outside', revision: null, text: 'Add a shop for 73310 EUR', requester: 'Anna', line: { kind: 'excluded', text: 'A shop, 73310 EUR' }, receivedAt: at, version: 1,
    } },
    content_empty_week: { money: false, facts: { brandId: 'b1', brand: 'Acme', week: '2026-12-28', lastPublished: '2026-12-20', undated: 0, idea: { id: 'i1', version: 1, topic: 'News', priority: 'high' }, accountId: 'a1', account: '@acme', day: '2026-12-30', time: '10:00', timezone: 'UTC' } },
  };

  it('a budget card about hours alone is sent while amounts are hidden, and raising it is a link', async () => {
    await show(false);
    const check = REAL.find((c) => c.kind === 'budget_running_out')!;
    const facts = {
      projectId: 'p1', name: 'Shop', state: 'used_up', hoursLeft: 0, openTasks: 0, hoursPerWeek: null, targetDate: null, unratedHours: 0, rev: 'r', canRaise: true,
      parts: [{ currency: null, state: 'used_up', month: null, budget: 100, used: 104, percent: 104, forecast: null, basis: null, runsOut: null, daysEarly: null }],
    };
    CHECKS.splice(0, CHECKS.length, { ...check, projectsOf: undefined, find: async () => [{ subjectType: 'project', subjectId: 'p1', people: [idOf('owner')], facts, fingerprint: 'v', score: 50 }] });
    await giveAndSend();
    expect(shown()).toContain('Budget used up: Shop');
    expect(shown()).toContain('104 of 100 h used');
    expect(shown()).toContain('Raise the budget in ordi');
    expect(labels()).toEqual(['Later', 'Not needed']);
  });

  it('no check says an amount while they are hidden, and none that needs finance is sent', async () => {
    expect(Object.keys(FACTS).sort()).toEqual(REAL.map((c) => c.kind).sort());
    for (const amounts of [false, true]) {
      await show(amounts);
      for (const check of REAL) {
        const { facts, money, permissions = [] } = FACTS[check.kind]!;
        CHECKS.splice(0, CHECKS.length, { ...check, projectsOf: undefined, find: async () => [{ subjectType: 'x', subjectId: 'x', people: [idOf('owner')], facts, permissions, fingerprint: 'v', score: 50 }] });
        await db().delete(schema.suggestions);
        telegram.calls = [];
        await giveAndSend();
        const said = telegram.sent().join('\n').replace(/[\s\u00a0\u202f,]/g, '');
        const finance = [...check.permissions, ...permissions].some((p) => p.startsWith('finance.'));
        expect(telegram.sent(), `${check.kind}, amounts ${amounts}`).toHaveLength(finance && !amounts ? 0 : 1);
        if (!amounts) expect(said, check.kind).not.toContain('73310');
        // The facts do hold one, or the line above proves nothing.
        else if (money) expect(said, check.kind).toContain('73310');
      }
    }
  });
});
