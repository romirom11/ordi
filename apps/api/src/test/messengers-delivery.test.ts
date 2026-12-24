/**
 * Nothing twice and nothing lost between Telegram and the assistant, and
 * access asked at every step (plan 2026-12-24-006, KTD5-KTD7, R13, R14, AE6-AE8).
 * Each test here names the guard it fails without.
 */
import { inspect } from 'node:util';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, schema, eq, and, sql } from '@ordi/db';
import { json } from './helpers';
import { ANN, as, clean, connectBot, conversationsOf, idOf, inbox, link, messagesIn, outbox, playing, round, runTurn, say, startSuite, stopSuite, telegram, users } from './messengers-helpers';
import { BOT_TOKEN, refusal } from './telegram-stand-in';
import { fetchOnce, startMessengerWorker, sweepStranded, takeLease, workOnce } from '../domains/messengers/worker';
import { deliverMessages } from '../domains/messengers/outbox';
import { timing } from '../domains/messengers/inbox';
import { logger } from '../lib/logger';

const db = () => getDb().db;
const open = () => new AbortController().signal;
const connection = async () => (await db().select().from(schema.messengerConnections))[0]!;
const until = async (what: () => Promise<boolean> | boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!(await what())) {
    if (Date.now() > end) throw new Error('waited too long');
    await new Promise((r) => { setTimeout(r, 50); });
  }
};

beforeAll(() => startSuite('MSD'));
afterAll(stopSuite);
beforeEach(async () => {
  await clean();
  await connectBot();
  await link('member', ANN);
  // The helpers fetched as a worker of their own; the worker under test comes to a free lease.
  await db().update(schema.messengerConnections).set({ leaseOwner: null, leaseUntil: null });
});

describe('coming in', () => {
  it('stores the messages with the offset, or neither, when the lease was lost (KTD6)', async () => {
    const a = await takeLease('telegram', 'worker-a');
    expect(await takeLease('telegram', 'worker-b')).toBeNull();
    telegram.write(ANN, 'Hello');
    // While a asked, its lease ran out and b took over.
    await db().update(schema.messengerConnections).set({ leaseUntil: new Date(Date.now() - 1000) });
    const b = await takeLease('telegram', 'worker-b');
    expect(b).not.toBeNull();
    const before = (await connection()).updateOffset;
    expect(await fetchOnce(a!, 'worker-a', open())).toBe('lost');
    expect((await inbox()).filter((u) => u.outcome !== 'linked')).toHaveLength(0);
    expect((await connection()).updateOffset).toBe(before);
    expect(await fetchOnce(b!, 'worker-b', open())).toEqual({ stored: 1 });
    expect((await connection()).updateOffset).toBeGreaterThan(before);
  });

  it('handles an update once, however often it is delivered (AE6)', async () => {
    telegram.write(ANN, 'Log two hours');
    await round();
    // The offset was not kept: Telegram gives the same ones again.
    await db().update(schema.messengerConnections).set({ updateOffset: 0 });
    telegram.next('getUpdates', { status: 200, body: { ok: true, result: [{ ...telegram.update(ANN, 'Log two hours'), update_id: Number((await inbox()).at(-1)!.updateId) }] } });
    await round();
    const [conversation] = await conversationsOf('member');
    expect(await messagesIn(conversation!.id)).toHaveLength(1);
    expect(await db().select().from(schema.agentRuns).where(eq(schema.agentRuns.conversationId, conversation!.id))).toHaveLength(1);
  });

  it('goes on after a crash between storing and handling, and after one before the turn was queued', async () => {
    telegram.write(ANN, 'Hello');
    await fetchOnce((await takeLease('telegram', 'worker-a'))!, 'worker-a', open());
    // worker-a is gone. Telegram no longer has the message, only we do.
    await workOnce('telegram');
    const [conversation] = await conversationsOf('member');
    expect((await messagesIn(conversation!.id)).map((m) => m.text)).toEqual(['Hello']);

    // Committed, and the process died before it queued the turn.
    await db().update(schema.assistantMessages).set({ status: 'queued', runId: null }).where(eq(schema.assistantMessages.conversationId, conversation!.id));
    await db().delete(schema.agentRuns).where(eq(schema.agentRuns.conversationId, conversation!.id));
    await sweepStranded('telegram', new Date(Date.now() + 1000));
    await sweepStranded('telegram', new Date(Date.now() + 1000));
    const seen = playing(async () => 'Here.');
    await runTurn();
    expect(await runTurn()).toBeNull();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.prompt).toContain('Hello');
  });

  it('joins messages sent within a moment into one turn, in their order (R13)', async () => {
    timing.joinMs = 400;
    try {
      const seen = playing(async () => 'All three.');
      telegram.write(ANN, 'one');
      await round();
      expect(await conversationsOf('member')).toHaveLength(0);
      telegram.write(ANN, 'two');
      telegram.write(ANN, 'three');
      await round();
      await new Promise((r) => { setTimeout(r, 450); });
      await workOnce('telegram');
      await runTurn();
      expect(seen).toHaveLength(1);
      expect(seen[0]!.prompt).toMatch(/one[\s\S]*two[\s\S]*three/);
      const [conversation] = await conversationsOf('member');
      expect((await messagesIn(conversation!.id)).filter((m) => m.role === 'user').map((m) => m.text)).toEqual(['one', 'two', 'three']);
    } finally {
      timing.joinMs = 0;
    }
  });

  it('two workers at once make one turn and one answer (AE6)', async () => {
    const seen = playing(async () => 'Once.');
    const stopA = startMessengerWorker();
    const stopB = startMessengerWorker();
    try {
      telegram.write(ANN, 'Do it once');
      await until(async () => (await conversationsOf('member')).length > 0);
      await until(async () => !!(await runTurn()));
      await until(() => telegram.sent().length > 0);
      await new Promise((r) => { setTimeout(r, 1200); });
    } finally {
      await Promise.all([stopA(), stopB()]);
    }
    expect(await runTurn()).toBeNull();
    expect(seen).toHaveLength(1);
    expect(telegram.sent()).toEqual(['Once.']);
    // Both gone, the lease is free at once.
    expect((await connection()).leaseOwner).toBeNull();
  }, 30_000);

  it('shows "typing" while the turn runs, and says once when Claude\'s limit holds it', async () => {
    const stop = startMessengerWorker();
    try {
      telegram.write(ANN, 'Something long');
      await until(async () => (await db().select().from(schema.agentRuns).where(eq(schema.agentRuns.status, 'queued'))).length > 0);
      await until(() => telegram.calls.some((c) => c.method === 'sendChatAction' && c.body.action === 'typing' && String(c.body.chat_id) === String(ANN.id)), 12_000);
      await db().update(schema.agentRuns).set({ status: 'waiting_quota', nextAttemptAt: new Date(Date.now() + 3_600_000) }).where(eq(schema.agentRuns.status, 'queued'));
      await until(() => telegram.sent().length > 0, 12_000);
    } finally {
      await stop();
    }
    expect(telegram.sent()).toEqual([expect.stringContaining('Claude\'s limit is used up')]);
  }, 30_000);
});

describe('another reader of the same bot (KTD6)', () => {
  it('is shown in Settings after the second 409, and the token is in nothing that is kept', async () => {
    const conflict = refusal(409, `Conflict: terminated by other getUpdates request (${BOT_TOKEN})`);
    telegram.next('getUpdates', conflict, conflict);
    const stop = startMessengerWorker();
    try {
      await until(async () => !!(await connection()).lastError);
      // One can be our own last request: nobody is told yet.
      expect((await json(as('owner').get('/messengers'))).telegram).toMatchObject({ health: 'ok', lastError: null });
      await until(async () => (await connection()).health === 'conflict');
    } finally {
      await stop();
    }
    const view = await (await as('owner').get('/messengers')).text();
    expect(JSON.parse(view).telegram).toMatchObject({ health: 'conflict' });
    expect(view).not.toContain(BOT_TOKEN);
    expect((await connection()).lastError).not.toContain(BOT_TOKEN);
    // One answer that gets through does not end it: two readers take turns.
    await round('worker-c');
    expect((await connection()).health).toBe('conflict');
    await db().update(schema.messengerConnections).set({ lastErrorAt: new Date(Date.now() - 4 * 60_000) });
    await round('worker-c');
    expect((await connection()).health).toBe('ok');
  }, 20_000);

  it('a token Telegram no longer takes is shown at once', async () => {
    telegram.next('getUpdates', refusal(401, 'Unauthorized'));
    const stop = startMessengerWorker();
    try { await until(async () => (await connection()).health === 'refused'); } finally { await stop(); }
    expect((await json(as('owner').get('/messengers'))).telegram.lastError).toContain('no longer accepts');
  });
});

describe('what waited and may not start', () => {
  const now = () => new Date(Date.now() + 1000);
  const runs = () => db().select().from(schema.agentRuns).where(eq(schema.agentRuns.agentUserId, idOf('member')));
  const member = () => eq(schema.users.id, idOf('member'));
  const setRole = async (key: string) => db().update(schema.users).set({ roleId: (await db().select().from(schema.roles).where(eq(schema.roles.key, key)))[0]!.id }).where(member());
  const settings = (set: Partial<typeof schema.assistantSettings.$inferInsert>) => db().update(schema.assistantSettings).set(set);
  const usedUp = async () => settings({ monthlyTurnLimit: (await runs()).filter((r) => r.status !== 'cancelled' || r.startedAt).length });

  /** Says one thing, and while its turn runs a second, after which `refuse` takes the next turn away. */
  const waitingWhile = async (refuse: () => Promise<unknown>) => {
    playing(async () => {
      await say(ANN, 'The second thing');
      await refuse();
      return 'The first answer.';
    });
    await say(ANN, 'The first thing');
    await runTurn();
    telegram.calls = [];
  };

  it.each([
    ['the monthly limit', usedUp, () => settings({ monthlyTurnLimit: null }), 'assistant turns for this month'],
    ['the assistant switched off', () => settings({ enabled: false }), () => settings({ enabled: true }), 'The assistant is off'],
    ['the role without assistant.use', () => setRole('guest'), () => setRole('member'), null],
    ['the person deactivated', () => db().update(schema.users).set({ isActive: false }).where(member()), () => db().update(schema.users).set({ isActive: true }).where(member()), null],
  ])('is dropped: %s', async (_why, refuse, allowAgain, told) => {
    try {
      await waitingWhile(refuse);
      const [conversation] = await conversationsOf('member');
      const waiting = async () => (await messagesIn(conversation!.id)).find((m) => m.text === 'The second thing')!;
      const notices = async () => (await messagesIn(conversation!.id)).filter((m) => m.role === 'notice');
      expect((await waiting()).status).toBe('cancelled');
      const said = await notices();
      expect(said.length).toBeLessThanOrEqual(1);
      // The sweep has nothing to try again, and says nothing again.
      for (let i = 0; i < 3; i += 1) await sweepStranded('telegram', now());
      await workOnce('telegram');
      await workOnce('telegram');
      expect(await notices()).toHaveLength(said.length);
      const about = telegram.sent().filter((t) => t.includes('I did not start'));
      expect(about).toEqual(told ? [expect.stringContaining(told)] : []);
      // Weeks later the reason is gone: it does not run by itself.
      await allowAgain();
      await sweepStranded('telegram', now());
      const seen = playing(async () => 'Never');
      expect(await runTurn()).toBeNull();
      expect(seen).toHaveLength(0);
      expect((await waiting()).status).toBe('cancelled');
    } finally { await allowAgain(); }
  });

  it('what was written in the app waits on, and is not tried again and again', async () => {
    try {
      playing(async () => {
        const [conversation] = await conversationsOf('member');
        await as('member').post(`/assistant/conversations/${conversation!.id}/messages`, { text: 'From the app' });
        await say(ANN, 'From Telegram');
        await usedUp();
        return 'The first answer.';
      });
      await say(ANN, 'The first thing');
      await runTurn();
      const [conversation] = await conversationsOf('member');
      const all = () => messagesIn(conversation!.id);
      for (let i = 0; i < 3; i += 1) await sweepStranded('telegram', now());
      const status = Object.fromEntries((await all()).filter((m) => m.role === 'user').map((m) => [m.text, m.status]));
      expect(status).toEqual({ 'The first thing': 'sent', 'From the app': 'queued', 'From Telegram': 'cancelled' });
      expect((await all()).filter((m) => m.role === 'notice')).toHaveLength(1);
    } finally { await settings({ monthlyTurnLimit: null }); }
  });

  it('one conversation that cannot be started does not keep the others waiting', async () => {
    for (const text of ['One', '/new Two']) await say(ANN, text);
    const ids = (await conversationsOf('member')).map((c) => c.id).sort();
    expect(ids).toHaveLength(2);
    // As a process leaves them that died before it queued their turns.
    await db().update(schema.agentRuns).set({ status: 'cancelled' }).where(eq(schema.agentRuns.status, 'queued'));
    await db().update(schema.assistantMessages).set({ status: 'queued', runId: null });
    await db().execute(sql.raw(`create or replace function test_refuse_run() returns trigger language plpgsql as $$ begin
      if new.conversation_id = '${ids[0]}' then raise exception 'stuck'; end if; return new; end $$`));
    await db().execute(sql`create trigger test_refuse_run before insert on agent_runs for each row execute function test_refuse_run()`);
    try { await sweepStranded('telegram', now()); } finally {
      await db().execute(sql`drop trigger test_refuse_run on agent_runs`);
      await db().execute(sql`drop function test_refuse_run()`);
    }
    expect((await runs()).filter((r) => r.status === 'queued').map((r) => r.conversationId)).toEqual([ids[1]]);
  });

  it('a turn queued for a person who is deactivated is cancelled for good; one asked for in the app stays as it was', async () => {
    const queued = async () => (await runs()).filter((r) => ['queued', 'waiting_quota'].includes(r.status)).map((r) => r.status);
    await say(ANN, 'Do it');
    expect(await queued()).toEqual(['queued']);
    // Deactivating signs them out; the suite goes on with the same session once they are back.
    const sessions = await db().select().from(schema.sessions).where(eq(schema.sessions.userId, idOf('member')));
    expect((await as('owner').post(`/users/${idOf('member')}/deactivate`, {})).status).toBe(200);
    expect(await queued()).toEqual([]);
    expect((await as('owner').post(`/users/${idOf('member')}/reactivate`, {})).status).toBe(200);
    await db().insert(schema.sessions).values(sessions);
    const seen = playing(async () => 'Never');
    expect(await runTurn()).toBeNull();

    // Queued at the very moment, or waiting for Claude's limit: the sweep finds it. The app's is not the messenger's to end.
    await say(ANN, 'Do that');
    await db().update(schema.agentRuns).set({ status: 'waiting_quota', nextAttemptAt: new Date(Date.now() + 3_600_000) }).where(eq(schema.agentRuns.status, 'queued'));
    const { conversation } = await json(as('member').post('/assistant/conversations', { text: 'In the app' }));
    await db().update(schema.users).set({ isActive: false }).where(member());
    await sweepStranded('telegram');
    expect((await runs()).filter((r) => ['queued', 'waiting_quota'].includes(r.status)).map((r) => r.conversationId)).toEqual([conversation.id]);
    expect(seen).toHaveLength(0);
  });

  it('an error in the worker is logged by its kind: the database quotes what people wrote', async () => {
    const logged: string[] = [];
    const spy = vi.spyOn(logger, 'error').mockImplementation(((...args: unknown[]) => { logged.push(inspect(args, { depth: 8 })); }) as never);
    const quoting = (table: string) => sql.raw(`create trigger test_quote before insert or update on ${table} for each row execute function test_quote()`);
    await db().execute(sql.raw(`create or replace function test_quote() returns trigger language plpgsql as $$ begin raise exception 'no' using detail = 'Failing row contains ' || new.body::text; end $$`));
    try {
      playing(async () => 'Salary is 9000');
      await say(ANN, 'Tell me');
      await runTurn();
      for (const [table, message] of [['messenger_messages', 'messenger work failed'], ['messenger_updates', 'messenger fetch failed']] as const) {
        await db().execute(quoting(table));
        await db().update(schema.messengerConnections).set({ leaseOwner: null, leaseUntil: null });
        if (table === 'messenger_updates') telegram.write(ANN, 'Salary is 9000');
        const stop = startMessengerWorker();
        try { await until(() => logged.some((l) => l.includes(message))); } finally { await stop(); await db().execute(sql.raw(`drop trigger test_quote on ${table}`)); }
      }
    } finally { spy.mockRestore(); await db().execute(sql`drop function test_quote()`); }
    expect(logged.join('\n')).toContain('P0001');
    expect(logged.join('\n')).not.toContain('Salary');
  }, 30_000);
});

describe('going out', () => {
  const answer = async (text = 'The answer.') => {
    playing(async () => text);
    await say(ANN, 'Ask');
    await runTurn();
  };
  const due = () => db().update(schema.messengerMessages).set({ nextAttemptAt: new Date(Date.now() - 1000) }).where(eq(schema.messengerMessages.status, 'pending'));

  it('sends one message once, with many workers sending', async () => {
    await answer();
    await Promise.all(Array.from({ length: 6 }, () => deliverMessages('telegram')));
    expect(telegram.sent()).toEqual(['The answer.']);
  });

  it('waits as long as Telegram asks, then sends it', async () => {
    telegram.next('sendMessage', refusal(429, 'Too Many Requests', { retry_after: 30 }));
    await answer();
    await workOnce('telegram');
    await workOnce('telegram');
    expect(telegram.sent()).toHaveLength(1);
    const [row] = await outbox().then((all) => all.filter((m) => m.kind === 'answer'));
    expect(row!.status).toBe('pending');
    expect(row!.nextAttemptAt.getTime() - Date.now()).toBeGreaterThan(20_000);
    await due();
    await workOnce('telegram');
    expect(telegram.sent()).toHaveLength(2);
    expect((await outbox()).filter((m) => m.kind === 'answer').map((m) => m.status)).toEqual(['sent']);
  });

  it('sends an answer once more when nobody knows whether it arrived, and never a third time; a note not again', async () => {
    telegram.next('sendMessage', 'drop', 'drop', 'drop');
    await answer();
    for (let i = 0; i < 4; i += 1) { await workOnce('telegram'); await due(); }
    expect(telegram.sent()).toHaveLength(2);
    expect((await outbox()).filter((m) => m.kind === 'answer').map((m) => [m.status, m.body])).toEqual([['unknown', null]]);
    telegram.calls = [];
    telegram.answers.clear();
    telegram.next('sendMessage', 'drop');
    await say(ANN, '/help');
    for (let i = 0; i < 3; i += 1) { await due(); await workOnce('telegram'); }
    expect(telegram.sent()).toHaveLength(1);
  });

  it('a claim whose process died is taken over', async () => {
    await answer();
    await db().execute(sql`alter table messenger_messages disable trigger user`);
    await db().update(schema.messengerMessages).set({ status: 'sending', attempts: 1, updatedAt: new Date(Date.now() - 10 * 60_000) }).where(eq(schema.messengerMessages.kind, 'answer'));
    await db().execute(sql`alter table messenger_messages enable trigger user`);
    await workOnce('telegram');
    expect(telegram.sent()).toEqual(['The answer.']);
  });

  it('sends a long answer in parts and in order, and in plain text when its markup is refused', async () => {
    const paragraph = (n: number) => `Part ${n} ${'word '.repeat(300)}`.trim();
    await answer([1, 2, 3, 4, 5].map(paragraph).join('\n\n'));
    telegram.next('sendMessage', refusal(400, 'Bad Request: can\'t parse entities: Unsupported start tag'));
    await workOnce('telegram');
    const sent = telegram.calls.filter((c) => c.method === 'sendMessage');
    expect(sent.length).toBeGreaterThan(2);
    for (const c of sent) expect((c.body.text as string).length).toBeLessThanOrEqual(4096);
    expect(sent[0]!.body.parse_mode).toBe('HTML');
    expect(sent[1]!.body.parse_mode).toBeUndefined();
    expect(sent[1]!.body.text).toContain('Part 1');
    expect(sent.slice(1).map((c) => c.body.text).join('\n').match(/Part \d/g)).toEqual(['Part 1', 'Part 2', 'Part 3', 'Part 4', 'Part 5']);
  });

  it('gives up at once on a chat that blocked the bot', async () => {
    await answer();
    telegram.next('sendMessage', refusal(403, 'Forbidden: bot was blocked by the user'));
    await workOnce('telegram');
    await due();
    await workOnce('telegram');
    expect(telegram.sent()).toHaveLength(1);
    expect((await outbox()).filter((m) => m.kind === 'answer').map((m) => m.status)).toEqual(['failed']);
  });
});

describe('access at every step (R14, AE7)', () => {
  const runs = () => db().select().from(schema.agentRuns).where(eq(schema.agentRuns.agentUserId, idOf('member'))).orderBy(schema.agentRuns.createdAt);
  const deactivate = () => db().update(schema.users).set({ isActive: false }).where(eq(schema.users.id, idOf('member')));
  /** Runs `without` while the person's role has no assistant.use. */
  const withoutPermission = async (without: () => Promise<void>) => {
    const [user] = await db().select({ roleId: schema.users.roleId }).from(schema.users).where(eq(schema.users.id, idOf('member')));
    const which = and(eq(schema.rolePermissions.roleId, user!.roleId), eq(schema.rolePermissions.permission, 'assistant.use'));
    await db().delete(schema.rolePermissions).where(which);
    try { await without(); } finally { await db().insert(schema.rolePermissions).values({ roleId: user!.roleId, permission: 'assistant.use' }); }
  };

  it('a person who may no longer use the assistant is answered as a stranger', async () => {
    await withoutPermission(async () => { await say(ANN, 'Hello', '/help'); });
    await deactivate();
    await say(ANN, 'Hello again');
    expect(telegram.sent()).toEqual([expect.stringContaining('talks only with people who have connected it')]);
    expect(await conversationsOf('member')).toHaveLength(0);
  });

  it('a turn queued before that does not start', async () => {
    const seen = playing(async () => 'Never');
    await say(ANN, 'Do it');
    await withoutPermission(async () => { await runTurn(); });
    expect((await runs()).at(-1)).toMatchObject({ status: 'cancelled', startedAt: null });
    await say(ANN, 'Do that');
    await deactivate();
    expect(await runTurn()).toBeNull();
    await workOnce('telegram');
    expect(seen).toHaveLength(0);
    expect(telegram.sent()).toEqual([]);
  });

  it('an answer written before that is not sent', async () => {
    playing(async () => 'Private figures');
    await say(ANN, 'One');
    await runTurn();
    await withoutPermission(async () => { await workOnce('telegram'); });
    await say(ANN, 'Two');
    await runTurn();
    await deactivate();
    await workOnce('telegram');
    expect(telegram.sent()).toEqual([]);
    expect((await outbox()).filter((m) => m.kind === 'answer').map((m) => [m.status, m.body])).toEqual([['dropped', null], ['dropped', null]]);
  });

  it('unlinking stops the turn that waits, the one that runs and the answer not sent yet', async () => {
    playing(async () => 'Late answer');
    await say(ANN, 'One');
    await runTurn();
    // Mid-turn: the person unlinks while the model works.
    expect((await as('member').del('/messengers/telegram/link')).status).toBe(200);
    await workOnce('telegram');
    expect(telegram.sent()).toEqual([expect.stringContaining('disconnected from ordi')]);

    await link('member', ANN);
    const seen = playing(async (input) => {
      expect((await as('member').del('/messengers/telegram/link')).status).toBe(200);
      // The run itself is stopped, not only its answer kept back.
      await until(() => input.signal.aborted);
      return 'Written after it was unlinked';
    });
    await say(ANN, 'Two');
    const stopped = await runTurn();
    expect((await runs()).find((r) => r.id === stopped)!.status).toBe('cancelled');
    await workOnce('telegram');
    expect(seen).toHaveLength(1);
    expect(telegram.sent()).toEqual([expect.stringContaining('disconnected from ordi')]);

    await link('member', ANN);
    await say(ANN, 'Three');
    await as('member').del('/messengers/telegram/link');
    const none = playing(async () => 'Never');
    await runTurn();
    expect(none).toHaveLength(0);
    await workOnce('telegram');
    telegram.calls = [];
    await say(ANN, 'Still there?');
    expect(telegram.sent()).toEqual([expect.stringContaining('talks only with people')]);
    // The conversations stay the person's in the app.
    const list = await json(as('member').get('/assistant/conversations'));
    expect(list.data.length).toBeGreaterThan(0);
    expect(users.member).toBeTruthy();
  });

  it('switching amounts off leaves the open conversations behind, answers on their way included', async () => {
    expect((await as('owner').patch('/messengers/settings', { showAmounts: true })).status).toBe(200);
    playing(async () => 'The deal is worth 5 000 EUR');
    await say(ANN, 'How much is it?');
    await runTurn();
    expect((await as('owner').patch('/messengers/settings', { showAmounts: false })).status).toBe(200);
    await workOnce('telegram');
    await workOnce('telegram');
    expect(telegram.sent().join('\n')).not.toContain('5 000');
    expect(telegram.sent()).toEqual([expect.stringContaining('only in ordi')]);
    const [old] = await conversationsOf('member');
    expect(old!.channelDetachedAt).not.toBeNull();
    // A reply to an older answer does not lead back into it.
    await say(ANN, 'And now?');
    const all = await conversationsOf('member');
    expect(all).toHaveLength(2);
    expect((await messagesIn(old!.id)).map((m) => m.text)).not.toContain('And now?');
  });
});
