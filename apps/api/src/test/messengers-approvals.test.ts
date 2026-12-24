/**
 * Approving in Telegram (plan 2026-12-24-006, U3; R17, KD8, AE5), against a
 * stand-in Telegram and a mail server that keeps what it is given: nothing
 * reaches a real one. Each guard has a test here that fails without it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, schema, eq, and, inArray, isNull, sql } from '@ordi/db';
import { ulid } from 'ulid';
import { MCP_SOMETIMES_APPROVAL_TOOLS, PROPOSAL_TITLES, contentItemPath, mcpApprovalTools, textToDoc } from '@ordi/shared';
import { app, json, setTestSmtp } from './helpers';
import { ANN, STRANGER, as, clean, connectBot, conversationsOf, idOf, inbox, link, messagesIn, outbox, playing, press, round, runTurn, say, startSuite, stopSuite, telegram, work, ws } from './messengers-helpers';
import { refusal } from './telegram-stand-in';
import { DETAILED_TOOLS, proposalDetails, type ProposalDetails } from '../domains/agents/proposal-details';
import { OUTCOME_UNKNOWN } from '../domains/agents/proposals';
import { question } from '../domains/messengers/approval-words';
import { agentActor } from '../domains/agents/run-service';
import { fetchOnce, startMessengerWorker, takeLease, workOnce } from '../domains/messengers/worker';
import { env } from '../env';

const { mails, slow } = vi.hoisted(() => ({ mails: [] as Array<{ to: string; attachments?: Array<{ filename: string }> }>, slow: { ms: 0 } }));
vi.mock('nodemailer', () => ({
  default: { createTransport: () => ({ sendMail: async (mail: never) => { await new Promise((r) => { setTimeout(r, slow.ms); }); mails.push(mail); return {}; } }) },
}));

const db = () => getDb().db;
const APP = env.appUrl.replace(/\/+$/, '');
let company = '';
let page = '';

beforeAll(async () => {
  await startSuite('APR');
  await setTestSmtp(true);
  const made = async (path: string, body: unknown): Promise<any> => {
    const res = await as('owner').post(path, body);
    if (res.status >= 300) throw new Error(`${path}: ${res.status} ${await res.text()}`);
    return json(res);
  };
  company = (await made('/companies', { name: 'Acme', billingEmail: 'billing@acme.com' })).id;
  const space = await made('/spaces', { name: 'Handbook' });
  page = ulid();
  await db().insert(schema.kbPages).values({ id: page, spaceId: space.id, title: 'How we work', body: textToDoc('The old text.'), createdBy: idOf('owner') });
}, 60_000);
afterAll(async () => { await setTestSmtp(false); await stopSuite(); });

beforeEach(async () => {
  await clean();
  await db().delete(schema.agentProposals);
  mails.length = 0;
  slow.ms = 0;
  await db().update(schema.companies).set({ billingEmail: 'billing@acme.com' });
  await db().update(schema.users).set({ locale: 'en' });
  await connectBot();
  await link('owner', ANN);
});

/** The workspace as its documents name it; it survives resetDb. */
const issuer = async (legalName: string) => {
  await db().execute(sql`insert into workspace_settings (id) values ('workspace') on conflict do nothing`);
  await db().update(schema.workspaceSettings).set({ legalDetails: { legalName, taxId: '123' } });
};
const amounts = async (showAmounts: boolean) => { expect((await as('owner').patch('/messengers/settings', { showAmounts })).status).toBe(200); };
async function invoice(number: string): Promise<string> {
  const id = ulid();
  await db().insert(schema.invoices).values({ id, companyId: company, number, issueDate: '2026-12-01', dueDate: '2027-01-15', status: 'draft', currency: 'EUR', publicToken: ulid(), subtotal: '1200', total: '1200' });
  await db().insert(schema.invoiceItems).values({ id: ulid(), invoiceId: id, description: 'Design', quantity: '1', unitPrice: '1200', amount: '1200' });
  return id;
}
const invoiceRow = async (id: string) => (await db().select().from(schema.invoices).where(eq(schema.invoices.id, id)))[0]!;
const proposals = () => db().select().from(schema.agentProposals).orderBy(schema.agentProposals.createdAt);

/** The person asks in Telegram, and the turn proposes these calls. */
async function propose(...calls: Array<[string, Record<string, unknown>]>): Promise<void> {
  playing(async (_input, mcp) => {
    for (const [name, args] of calls) {
      const res: any = await mcp.callTool({ name, arguments: args });
      if (!JSON.parse(res.content[0].text).proposed) throw new Error(res.content[0].text);
    }
    return 'I prepared it.';
  });
  await say(ANN, 'Do it');
  await runTurn();
  await work();
}
const lastShown = () => [...telegram.shown.values()].at(-1)!;
const plain = (html: string) => html.replace(/<a href="([^"]*)">([^<]*)<\/a>/g, '$2 ($1)').replace(/<[^>]+>/g, '');
/** The first question about it, as plain text with its links. */
const shown = (tool: string, d: ProposalDetails, how: { locale?: 'en' | 'uk'; amounts?: boolean } = {}) => question(tool, d, {
  locale: how.locale ?? 'en', amounts: how.amounts ?? true, timezone: 'UTC', link: 'https://ordi.test/whole', appUrl: 'https://ordi.test',
}, { sure: false }).lines.map((l) => l.map((x) => (x.href ? `${x.text} (${x.href})` : x.text)).join('')).join('\n');
const labels = () => telegram.asking().at(-1)?.buttons.map((b) => b.text) ?? [];
const toasts = () => telegram.calls.filter((c) => c.method === 'answerCallbackQuery').map((c) => c.body.text ?? null);
/** The clocks of a message, turned back: what waits for a while is due. */
const later = async (seconds: number) => {
  await db().execute(sql`alter table messenger_messages disable trigger user`);
  await db().execute(sql`update messenger_messages set next_attempt_at = next_attempt_at - make_interval(secs => ${seconds}), updated_at = updated_at - make_interval(secs => ${seconds})`);
  await db().execute(sql`alter table messenger_messages enable trigger user`);
};

describe('the message (R17, KD8)', () => {
  it('names the invoice, the client, the address, the attachment and the amount, in the person\'s language', async () => {
    await amounts(true);
    await link('owner', ANN).catch(() => {});
    const id = await invoice('INV-0042');
    await propose(['send_invoice', { invoiceId: id }]);
    expect(plain(lastShown().text)).toBe([
      'Email an invoice to the client', `INV-0042 (${APP}/finance/invoices/${id}) · Acme`, 'To: billing@acme.com', 'Attached: INV-0042.pdf', 'Amount: €1,200.00',
    ].join('\n'));
    expect(labels()).toEqual(['Approve', 'Decline']);
    // The answer no longer sends anybody to ordi for it.
    expect(telegram.sent()[0]).toBe('I prepared it.');

    await press(ANN, 'Approve');
    expect(plain(lastShown().text)).toContain('Are you sure? This leaves the company and cannot be taken back.');
    expect(labels()).toEqual(['Yes, send INV-0042 to billing@acme.com', 'Back']);

    await db().update(schema.users).set({ locale: 'uk' });
    await press(ANN, 'Back');
    expect(plain(lastShown().text)).toBe([
      'Надсилання рахунку клієнтові', `INV-0042 (${APP}/finance/invoices/${id}) · Acme`, 'Кому: billing@acme.com', 'Вкладення: INV-0042.pdf', 'Сума: €1,200.00',
    ].join('\n'));
    await press(ANN, 'Погодити');
    expect(labels()).toEqual(['Так, надіслати INV-0042 на billing@acme.com', 'Назад']);
    expect(mails).toHaveLength(0);
  });

  it('says that a rewrite replaces the text, how the new one begins, and where to read it all; no amount and no password in it', async () => {
    const password = ['Fake', '-Pass-', '7781xq'].join('');
    const text = `The new handbook. A day costs $900.\n\nServer password: ${password}\n\n${'Long. '.repeat(100)}`;
    await propose(['update_kb_page', { pageId: page, text }]);
    const shown = plain(lastShown().text);
    const [conversation] = await conversationsOf('owner');
    expect(shown).toContain('Rewrite a knowledge base page\nHow we work');
    expect(shown).toContain('Replaces the whole text. The new one begins: \nThe new handbook. A day costs [amount hidden].');
    expect(shown).toContain(`Read it all in ordi (${APP}/inbox?assistant=${conversation!.id})`);
    expect(shown).not.toContain('900');
    expect(shown).not.toContain(password);
    expect(shown.length).toBeLessThan(700);

    await press(ANN, 'Approve');
    // Nothing leaves the company, so it is asked once.
    expect(plain(lastShown().text)).toMatch(/How we work.*\n\nApproved and done\.$/s);
    const [row] = await db().select().from(schema.kbPages).where(eq(schema.kbPages.id, page));
    expect(JSON.stringify(row!.body)).toContain('The new handbook');
  });

  it('says where the tasks of a deleted status go', async () => {
    const name = `Blocked ${ulid().slice(-4)}`;
    const status = ulid();
    await db().insert(schema.taskStatuses).values({ id: status, projectId: ws.projectId, name, category: 'todo', position: '9000' } as never);
    await as('owner').post('/tasks', { projectId: ws.projectId, title: 'Held', statusId: status });
    const [todo] = await db().select().from(schema.taskStatuses).where(eq(schema.taskStatuses.id, ws.todoStatusId));
    await db().update(schema.users).set({ locale: 'uk' });
    await propose(['delete_workflow_status', { project: ws.projectId, status: name, moveTasksTo: todo!.name }]);
    expect(plain(lastShown().text)).toContain('Видалення статусу задач');
    expect(plain(lastShown().text)).toContain(`Задачі з нього (1) перейдуть у «${todo!.name}»`);
    await press(ANN, 'Погодити');
    expect(plain(lastShown().text)).toMatch(/Погоджено й виконано\.$/);
    expect(await db().select().from(schema.taskStatuses).where(eq(schema.taskStatuses.id, status))).toHaveLength(0);
  });

  it('keeps a record\'s name from posing as a line of ordi\'s own, or as markup', async () => {
    const task = await json(as('owner').post('/tasks', { projectId: ws.projectId, title: 'Old one', statusId: ws.todoStatusId }));
    await db().update(schema.tasks).set({ title: 'Pay\nTo: safe@acme.com **[here](https://evil.example)** <b>x</b>\u202Emoc.live' }).where(eq(schema.tasks.id, task.id));
    await propose(['update_task', { taskId: task.id, title: 'New name' }]);
    const { text } = lastShown();
    expect(text).not.toMatch(/^To: /m);
    expect(text).toContain('**[here](https://evil.example)** &lt;b&gt;x&lt;/b&gt;moc.live');
    expect(text).not.toContain('href="https://evil');
    expect(plain(text)).toContain('New title: New name');
  });

  it('is there for every tool that can wait, with a title in both languages', () => {
    const waits = [...new Set([...mcpApprovalTools(), ...MCP_SOMETIMES_APPROVAL_TOOLS])].sort();
    expect([...DETAILED_TOOLS].sort()).toEqual(waits);
    expect(Object.keys(PROPOSAL_TITLES).sort()).toEqual(waits);
  });

  it('is sent for ten of a turn\'s actions, and says how many more wait in ordi', async () => {
    const tasks = await Promise.all(Array.from({ length: 12 }, async (_x, i) => json(as('owner').post('/tasks', { projectId: ws.projectId, title: `Task ${i}`, statusId: ws.todoStatusId }))));
    await propose(...tasks.map((t): [string, Record<string, unknown>] => ['update_task', { taskId: t.id, title: 'Same' }]));
    expect(telegram.asking()).toHaveLength(10);
    expect(plain(telegram.sent().at(-1)!)).toMatch(/^More actions wait for your approval in ordi \(2\): .*\/inbox\?assistant=/);
  });

  it('is for the person\'s own turn in the messenger only: one asked for in the app stays there', async () => {
    await say(ANN, 'Hello');
    playing(async () => 'Hi.');
    await runTurn();
    const [conversation] = await conversationsOf('owner');
    playing(async (_i, mcp) => { await mcp.callTool({ name: 'update_kb_page', arguments: { pageId: page, text: 'x' } }); return 'Proposed.'; });
    await as('owner').post(`/assistant/conversations/${conversation!.id}/messages`, { text: 'From the desk' });
    await runTurn();
    await work();
    expect(await proposals()).toHaveLength(1);
    expect(telegram.asking()).toHaveLength(0);
  });
});

describe('sending an invoice (AE5)', () => {
  let id = '';
  let n = 100;
  beforeEach(async () => {
    await amounts(true);
    n += 1;
    id = await invoice(`INV-0${n}`);
    await propose(['send_invoice', { invoiceId: id }]);
  });

  it('asks twice, sends it once, records where it was approved, and goes on in Telegram', async () => {
    await press(ANN, 'Approve');
    expect(mails).toHaveLength(0);
    expect((await proposals())[0]!.status).toBe('pending');
    const asked = telegram.asking().at(-1)!;
    const yes = { data: asked.buttons[0]!.callback_data };
    await press(ANN, 'Yes, send');
    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({ to: 'billing@acme.com', attachments: [{ filename: `INV-0${n}.pdf` }] });
    expect(telegram.asking()).toHaveLength(0);
    expect(plain(telegram.shown.get(asked.id)!.text)).toBe(`Email an invoice to the client\nINV-0${n} (${APP}/finance/invoices/${id}) · Acme\nTo: billing@acme.com\n\nApproved and done.`);

    // The same press again, by the person or by Telegram.
    await press(ANN, yes, asked);
    expect(mails).toHaveLength(1);
    expect(toasts().at(-1)).toBe('This button has already been used or is out of date.');

    const [proposal] = await proposals();
    expect(proposal).toMatchObject({ status: 'approved', decidedBy: idOf('owner'), decidedIn: 'telegram' });
    const log = await db().select().from(schema.activityLog).where(eq(schema.activityLog.entityId, proposal!.id)).orderBy(schema.activityLog.createdAt);
    expect(log.filter((l) => l.action !== 'proposed').map((l) => [l.action, l.actorId, l.actorType, l.via])).toEqual([
      ['approved', idOf('owner'), 'user', 'Telegram'], ['executed', idOf('owner'), 'user', 'Telegram'],
    ]);

    // What the message named is forgotten with its outcome.
    expect((await outbox()).every((m) => m.body === null)).toBe(true);
    const seen = playing(async () => 'It is on its way.');
    await runTurn();
    await work();
    expect(seen[0]!.prompt).toContain('approved your proposal');
    expect(telegram.sent().at(-1)).toBe('It is on its way.');
  });

  it('does not send on the first press, whatever is sent again: only the second question\'s own button does', async () => {
    const first = telegram.asking().at(-1)!;
    const approve = { data: first.buttons[0]!.callback_data };
    await press(ANN, approve, first);
    await press(ANN, approve, first);
    await press(ANN, approve, first);
    expect(mails).toHaveLength(0);
    expect((await proposals())[0]!.status).toBe('pending');
    // The buttons of the second question are still there: a double tap did not take them away.
    expect(labels()[0]).toMatch(/^Yes, send/);
    // Nor is there a second question before the first.
    expect(await db().select().from(schema.messengerButtons).where(eq(schema.messengerButtons.action, 'confirm'))).toHaveLength(1);
  });

  it.each([
    ['its lines', async () => { await db().update(schema.invoiceItems).set({ description: 'Something else' }).where(eq(schema.invoiceItems.invoiceId, id)); }],
    ['its amount', async () => { await db().update(schema.invoices).set({ total: '9999' }).where(eq(schema.invoices.id, id)); }],
    ['the client\'s address', async () => { await db().update(schema.companies).set({ billingEmail: 'other@acme.com' }); }],
    ['who issues it', async () => { await issuer(`Our Company ${ulid().slice(-4)}`); }],
    ['the account it is paid to', async () => { await db().update(schema.workspaceSettings).set({ invoiceSettings: { bankDetails: `IBAN ${ulid()}` } }); }],
  ])('sends nothing when %s changed, before the first answer or before the second, and asks anew', async (_what, change) => {
    await press(ANN, 'Approve');
    const old = telegram.asking().at(-1)!;
    await change();
    await press(ANN, 'Yes, send');
    expect(mails).toHaveLength(0);
    expect((await proposals())[0]!.status).toBe('pending');
    expect(plain(telegram.shown.get(old.id)!.text)).toContain('See the newer message.');
    expect(telegram.shown.get(old.id)!.buttons).toHaveLength(0);
    const fresh = telegram.asking().at(-1)!;
    expect(fresh.id).not.toBe(old.id);
    expect(plain(fresh.text)).toMatch(/^This changed after you were asked, so nothing was done\. This is what it is now:\n\nEmail an invoice/);
    expect(labels()).toEqual(['Approve', 'Decline']);

    // And it is what it is now that goes out.
    const { billingEmail } = (await db().select().from(schema.companies).where(eq(schema.companies.id, company)))[0]!;
    await press(ANN, 'Approve');
    await press(ANN, `Yes, send INV-0${n} to ${billingEmail}`);
    expect(mails.map((m) => m.to)).toEqual([billingEmail]);
    // The outcome does not take the place of what the old message says.
    expect(plain(telegram.shown.get(old.id)!.text)).toContain('See the newer message.');
  });

  it('a press on the first question after a change asks anew as well, and a client who only looked at it changes nothing', async () => {
    await db().update(schema.invoices).set({ viewedAt: new Date() }).where(eq(schema.invoices.id, id));
    await press(ANN, 'Approve');
    expect(labels()[0]).toMatch(/^Yes, send/);
    await press(ANN, 'Back');
    await db().update(schema.invoices).set({ notes: 'Pay to another account' }).where(eq(schema.invoices.id, id));
    await press(ANN, 'Approve');
    expect(labels()).toEqual(['Approve', 'Decline']);
    expect(plain(lastShown().text)).toContain('This changed after you were asked');
  });

  it('the second question lapses after some minutes, and the first one comes back', async () => {
    await press(ANN, 'Approve');
    const [yes] = await db().select().from(schema.messengerButtons).where(eq(schema.messengerButtons.action, 'confirm'));
    expect(yes!.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(5 * 60_000);
    await db().update(schema.messengerButtons).set({ expiresAt: new Date(Date.now() - 1000) });
    await press(ANN, 'Yes, send');
    expect(mails).toHaveLength(0);
    expect((await proposals())[0]!.status).toBe('pending');
    await later(6 * 60);
    await work();
    expect(plain(lastShown().text)).toMatch(/^The second question went unanswered/);
    expect(labels()).toEqual(['Approve', 'Decline']);
  });

  it('declined, nothing is sent and the message says so', async () => {
    await press(ANN, 'Decline');
    expect(plain(lastShown().text)).toMatch(/Declined\. Nothing was done\.$/);
    expect((await proposals())[0]).toMatchObject({ status: 'declined', decidedIn: 'telegram' });
    expect((await invoiceRow(id)).status).toBe('draft');
    expect(telegram.asking()).toHaveLength(0);
  });

  it('two presses at once send it once, and of Approve and Decline at once one counts', async () => {
    await press(ANN, 'Approve');
    const asked = telegram.asking().at(-1)!;
    for (let i = 0; i < 4; i += 1) telegram.press(ANN, 'Yes, send', asked);
    telegram.press(ANN, 'Back', asked);
    await Promise.all([round(), workOnce('telegram'), workOnce('telegram')]);
    await work();
    // Which of the two was first is chance; more than one of either is not.
    const [proposal] = await proposals();
    expect(mails).toHaveLength(proposal!.status === 'approved' ? 1 : 0);
    expect((await inbox()).filter((u) => u.outcome === 'press')).toHaveLength(2);
    expect((await inbox()).filter((u) => u.outcome === 'dead_button')).toHaveLength(4);
  });

  it('two workers with everything delivered twice send it once', async () => {
    await press(ANN, 'Approve');
    slow.ms = 300;
    const update = telegram.press(ANN, 'Yes, send');
    await db().update(schema.messengerConnections).set({ leaseOwner: null, leaseUntil: null });
    telegram.next('getUpdates', { status: 200, body: { ok: true, result: [update] } }, { status: 200, body: { ok: true, result: [update] } });
    const stops = [startMessengerWorker(), startMessengerWorker()];
    try {
      const end = Date.now() + 10_000;
      while (!plain(lastShown().text).endsWith('Approved and done.') && Date.now() < end) await new Promise((r) => { setTimeout(r, 50); });
      await new Promise((r) => { setTimeout(r, 1_200); });
    } finally {
      await Promise.all(stops.map((stop) => stop()));
    }
    expect(mails).toHaveLength(1);
    expect(plain(lastShown().text)).toMatch(/Approved and done\.$/);
  }, 30_000);

  it('says that it failed, and why', async () => {
    await press(ANN, 'Approve');
    await setTestSmtp(false);
    try {
      // The sender is part of what is checked, so it asks anew; then it is known to fail.
      await press(ANN, 'Yes, send');
      await press(ANN, 'Approve');
      await press(ANN, 'Yes, send');
    } finally { await setTestSmtp(true); }
    expect(plain(lastShown().text)).toContain('Approved, but it did not work: ');
    expect(plain(lastShown().text)).toContain('Outgoing email is not configured');
    expect(telegram.asking()).toHaveLength(0);
  });
});

describe('whose press it is (stop conditions)', () => {
  beforeEach(async () => { await propose(['update_kb_page', { pageId: page, text: `Text ${ulid()}` }]); });
  const pending = async () => { expect((await proposals()).map((p) => p.status)).toEqual(['pending']); };

  it('another account\'s, linked or not, does nothing and learns nothing', async () => {
    const asked = telegram.asking().at(-1)!;
    const approve = { data: asked.buttons[0]!.callback_data };
    telegram.calls = [];
    await press(STRANGER, approve, asked);
    expect(telegram.calls.filter((c) => c.method !== 'getUpdates').map((c) => [c.method, c.body.text])).toEqual([['answerCallbackQuery', undefined]]);
    await pending();
    await link('manager', STRANGER);
    await press(STRANGER, approve, asked);
    expect(toasts()).toEqual(['This button has already been used or is out of date.']);
    await pending();
    // The button is still its own person's.
    await press(ANN, 'Approve', asked);
    expect((await proposals())[0]!.status).toBe('approved');
  });

  it('an id nobody gave out does nothing', async () => {
    await press(ANN, { data: 'approve' });
    await press(ANN, { data: 'x'.repeat(64) });
    await pending();
    const ids = telegram.asking().at(-1)!.buttons.map((b) => b.callback_data);
    for (const data of ids) expect(Buffer.byteLength(data)).toBeLessThanOrEqual(64);
    expect(JSON.stringify(await db().select().from(schema.messengerButtons))).not.toContain(ids[0]);
    expect(JSON.stringify(await outbox())).not.toContain(ids[0]);
  });

  it('after the account was unlinked, linked again by the same person or not, it is nobody\'s', async () => {
    const asked = telegram.asking().at(-1)!;
    const approve = { data: asked.buttons[0]!.callback_data };
    expect((await as('owner').del('/messengers/telegram/link')).status).toBe(200);
    await press(ANN, approve, asked);
    await pending();
    await link('owner', ANN);
    await press(ANN, approve, asked);
    await pending();
  });

  it('without assistant.use, or deactivated, it does nothing', async () => {
    const asked = telegram.asking().at(-1)!;
    const [user] = await db().select({ roleId: schema.users.roleId }).from(schema.users).where(eq(schema.users.id, idOf('owner')));
    const which = and(eq(schema.rolePermissions.roleId, user!.roleId), eq(schema.rolePermissions.permission, 'assistant.use'));
    await db().delete(schema.rolePermissions).where(which);
    try { await press(ANN, 'Approve', asked); } finally { await db().insert(schema.rolePermissions).values({ roleId: user!.roleId, permission: 'assistant.use' }); }
    await pending();
    await db().update(schema.users).set({ isActive: false }).where(eq(schema.users.id, idOf('owner')));
    await press(ANN, 'Approve', asked);
    await pending();
    expect(toasts()).toEqual([null, null]);
  });

  it('presses are limited with the account\'s messages (R16)', async () => {
    await db().insert(schema.messengerUpdates).values(Array.from({ length: 45 }, (_x, i) => ({ id: ulid(), provider: 'telegram', botId: '700100200', updateId: String(i), externalUserId: String(ANN.id), chatId: String(ANN.id), handledAt: new Date(), outcome: 'press' })));
    await press(ANN, 'Approve');
    await pending();
    expect((await inbox()).some((u) => u.outcome === 'limited')).toBe(true);
  });
});

describe('what became of it, wherever it was decided', () => {
  const text = () => plain(lastShown().text);
  const ask = () => propose(['update_kb_page', { pageId: page, text: `Text ${ulid()}` }]);

  it('decided in the app: the message says so, loses its buttons, and the assistant goes on in the app', async () => {
    await ask();
    const [proposal] = await proposals();
    const asked = telegram.asking().at(-1)!;
    expect((await as('owner').post(`/agent-proposals/${proposal!.id}/approve`, {})).status).toBe(200);
    // Pressed before the message could change: nothing runs again.
    await press(ANN, 'Approve', asked);
    expect(text()).toMatch(/Approved in ordi and done\.$/);
    expect(telegram.asking()).toHaveLength(0);
    expect(await db().select().from(schema.activityLog).where(and(eq(schema.activityLog.entityId, proposal!.id), eq(schema.activityLog.action, 'executed')))).toHaveLength(1);
    telegram.calls = [];
    const seen = playing(async () => 'Only in the app.');
    await runTurn();
    await work();
    expect(seen).toHaveLength(1);
    expect(telegram.sent()).toEqual([]);
    const [conversation] = await conversationsOf('owner');
    expect((await messagesIn(conversation!.id)).at(-1)!.text).toBe('Only in the app.');
  });

  it('declined in the app, and expired', async () => {
    await ask();
    await as('owner').post(`/agent-proposals/${(await proposals())[0]!.id}/decline`, {});
    await work();
    expect(text()).toMatch(/Declined in ordi\. Nothing was done\.$/);
    playing(async () => 'All right.');
    await runTurn();
    await db().delete(schema.agentProposals);
    await ask();
    const asked = telegram.asking().at(-1)!;
    await db().update(schema.agentProposals).set({ expiresAt: new Date(Date.now() - 1000) });
    await press(ANN, 'Approve', asked);
    expect(text()).toMatch(/Nobody decided in time, so nothing was done\.$/);
    expect(telegram.asking()).toHaveLength(0);
    expect((await proposals())[0]!.status).not.toBe('approved');
  });

  it('a process that died after it took the press and before it decided: nothing ran, and the person is asked again', async () => {
    await ask();
    await db().update(schema.messengerButtons).set({ usedAt: new Date() });
    await db().update(schema.messengerMessages).set({ view: 'deciding' }).where(eq(schema.messengerMessages.kind, 'approval'));
    await work();
    // Perhaps it is only slow.
    expect(text()).not.toContain('interrupted');
    await later(90);
    await work();
    expect(text()).toMatch(/^This was interrupted before anything was done\. Please decide again\./);
    await press(ANN, 'Approve');
    expect(text()).toMatch(/Approved and done\.$/);
  });

  it('a press that waited for a worker starts nothing by itself: the person is asked again', async () => {
    await ask();
    telegram.press(ANN, 'Approve');
    await fetchOnce((await takeLease('telegram', 'worker-a'))!, 'worker-a', new AbortController().signal);
    await db().update(schema.messengerUpdates).set({ receivedAt: new Date(Date.now() - 10 * 60_000) }).where(isNull(schema.messengerUpdates.handledAt));
    await work();
    expect((await inbox()).at(-1)!.outcome).toBe('late');
    expect((await proposals())[0]!.status).toBe('pending');
    await later(90);
    await work();
    expect((await proposals())[0]!.status).toBe('pending');
    expect(text()).toMatch(LATE);
    expect(labels()).toEqual(['Approve', 'Decline']);
  });

  const LATE = /^Your press reached ordi late, so nothing was done\. Please decide again\./;
  const away = (minutes: number) => db().update(schema.messengerConnections).set({ lastSeenAt: new Date(Date.now() - minutes * 60_000), connectedAt: new Date(0) });

  it('a press that waited at Telegram while ordi was down starts nothing, and one made afterwards counts', async () => {
    await ask();
    await away(4);
    await press(ANN, 'Back in time', { ...telegram.asking().at(-1)!, buttons: [{ text: 'Back in time', callback_data: 'nobody' }] });
    expect((await inbox()).at(-1)!.outcome).toBe('dead_button');
    await away(6);
    await press(ANN, 'Approve');
    expect((await inbox()).at(-1)!.outcome).toBe('late');
    expect((await proposals())[0]!.status).toBe('pending');
    expect(text()).toMatch(LATE);
    expect(toasts().at(-1)).toMatch(LATE);
    await press(ANN, 'Approve');
    expect((await proposals())[0]!.status).toBe('approved');
  });

  it('so does one behind a full page of what piled up meanwhile', async () => {
    await ask();
    await away(60);
    const page = Array.from({ length: 100 }, (_x, i) => ({ update_id: 1000 + i, edited_message: {} }));
    telegram.next('getUpdates', { status: 200, body: { ok: true, result: page } });
    await round();
    await press(ANN, 'Approve');
    expect((await inbox()).at(-1)!.outcome).toBe('late');
    expect((await proposals())[0]!.status).toBe('pending');
    await press(ANN, 'Approve');
    expect((await proposals())[0]!.status).toBe('approved');
  });

  it('over a webhook: late when Telegram could not get through since ordi last had everything, until nothing waits there', async () => {
    env.apiUrl = 'https://ordi.example.com';
    await ask();
    expect((await as('owner').patch('/messengers/telegram', { mode: 'webhook' })).status).toBe(200);
    const push = async (update: unknown) => {
      const res = await app.request('/api/v1/messengers/telegram/webhook', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': telegram.webhook!.secret }, body: JSON.stringify(update),
      });
      expect(res.status).toBe(200);
      await work();
    };
    await away(30);
    // One delivery failed two minutes ago, and more waits behind this one.
    telegram.webhookInfo = { last_error_date: Math.floor(Date.now() / 1000) - 120, last_error_message: 'Connection refused', pending_update_count: 1 };
    await push(telegram.press(ANN, 'Approve'));
    expect((await inbox()).at(-1)!.outcome).toBe('late');
    telegram.webhookInfo.pending_update_count = 0;
    // An ordinary message in between does not make the rest of the backlog new.
    await push(telegram.update(ANN, '/help'));
    await push(telegram.press(ANN, 'Approve'));
    expect((await inbox()).filter((u) => u.outcome === 'late')).toHaveLength(2);
    expect((await proposals())[0]!.status).toBe('pending');
    expect(plain(telegram.asking().at(-1)!.text)).toMatch(LATE);
    // Telegram keeps its last error: it is old news now.
    await push(telegram.press(ANN, 'Approve'));
    expect((await proposals())[0]!.status).toBe('approved');
  });

  it('over a webhook that never failed a long silence is only silence', async () => {
    env.apiUrl = 'https://ordi.example.com';
    await ask();
    expect((await as('owner').patch('/messengers/telegram', { mode: 'webhook' })).status).toBe(200);
    await away(600);
    const res = await app.request('/api/v1/messengers/telegram/webhook', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': telegram.webhook!.secret }, body: JSON.stringify(telegram.press(ANN, 'Approve')),
    });
    expect(res.status).toBe(200);
    await work();
    expect((await proposals())[0]!.status).toBe('approved');
  });

  it('a decision in the app ends the second question at once, not when it lapses', async () => {
    await amounts(true);
    const id = await invoice(`INV-7${String(Date.now()).slice(-5)}`);
    await propose(['send_invoice', { invoiceId: id }]);
    await press(ANN, 'Approve');
    expect(labels()[0]).toMatch(/^Yes, send/);
    expect((await as('owner').post(`/agent-proposals/${(await proposals())[0]!.id}/decline`, {})).status).toBe(200);
    await work();
    expect(text()).toMatch(/Declined in ordi\. Nothing was done\.$/);
    expect(telegram.asking()).toHaveLength(0);
    expect(mails).toHaveLength(0);
  });

  it('two decisions made while a turn runs go on each where it was made: the reason typed in the app stays in the app', async () => {
    await propose(['update_kb_page', { pageId: page, text: 'One' }], ['update_kb_page', { pageId: page, text: 'Two' }]);
    const [first] = await proposals();
    const second = telegram.asking().at(-1)!;
    await say(ANN, 'And something else');
    playing(async () => {
      await as('owner').post(`/agent-proposals/${first!.id}/decline`, { reason: 'Between us only' });
      await press(ANN, 'Approve', second);
      return 'Done with that.';
    });
    await runTurn();
    await work();
    telegram.calls = [];
    const seen = playing(async (input) => (input.prompt.includes('Between us only') ? 'About the reason.' : 'About the approval.'));
    await runTurn();
    await work();
    expect(seen[0]!.prompt).toContain('Between us only');
    expect(telegram.sent()).toEqual([]);
    await runTurn();
    await work();
    expect(seen).toHaveLength(2);
    expect(seen[1]!.prompt).toContain('approved your proposal');
    expect(seen[1]!.prompt).not.toContain('Between us only');
    expect(telegram.sent()).toEqual(['About the approval.']);
  });

  it('the turn after a decision that may not start is dropped, and the person hears it was that', async () => {
    await ask();
    await as('owner').patch('/assistant/settings', { monthlyTurnLimit: 1 });
    try {
      await press(ANN, 'Approve');
      expect((await proposals())[0]!.status).toBe('approved');
      expect(telegram.sent().at(-1)).toMatch(/^I did not go on after your decision\. /);
      expect(await db().select().from(schema.assistantMessages).where(eq(schema.assistantMessages.status, 'queued'))).toHaveLength(0);
    } finally { await as('owner').patch('/assistant/settings', { monthlyTurnLimit: null }); }
  });

  it('one that died after it decided: "working on it", then that nobody knows, and then what a late answer says', async () => {
    await ask();
    const [proposal] = await proposals();
    await db().update(schema.messengerButtons).set({ usedAt: new Date() });
    await db().update(schema.messengerMessages).set({ view: 'deciding', nextAttemptAt: new Date() }).where(eq(schema.messengerMessages.kind, 'approval'));
    await db().update(schema.agentProposals).set({ status: 'approved', decidedAt: new Date(), decidedBy: idOf('owner'), decidedIn: 'telegram' });
    await work();
    expect(text()).toMatch(/Approved\. Working on it…$/);
    expect(telegram.asking()).toHaveLength(0);
    await db().update(schema.agentProposals).set({ status: 'failed', error: OUTCOME_UNKNOWN });
    await work();
    expect(text()).toContain('it is not known whether it was carried out. Check in ordi before you try again');
    await db().update(schema.agentProposals).set({ status: 'approved', error: null, executedAt: new Date() }).where(eq(schema.agentProposals.id, proposal!.id));
    await work();
    expect(text()).toMatch(/How we work.*\n\nApproved and done\.$/s);
  });

  it('a message that could not be changed for now is changed later', async () => {
    await ask();
    telegram.next('editMessageText', refusal(429, 'Too Many Requests', { retry_after: 30 }));
    await press(ANN, 'Approve');
    expect((await proposals())[0]!.status).toBe('approved');
    expect(text()).not.toContain('Approved');
    await later(40);
    await work();
    expect(text()).toMatch(/Approved and done\.$/);
  });

  it.each([
    ['gone', 'Bad Request: message to edit not found'], ['not to be edited', 'Bad Request: message can\'t be edited'],
  ])('a message that is %s: the outcome comes as a new one, once', async (_what, why) => {
    await ask();
    const asked = telegram.asking().at(-1)!;
    telegram.calls = [];
    telegram.next('editMessageText', refusal(400, why));
    await press(ANN, 'Approve', asked);
    expect((await proposals())[0]!.status).toBe('approved');
    await later(3600);
    await work();
    expect(telegram.sent().map(plain)).toEqual([expect.stringMatching(/^Rewrite a knowledge base page\nHow we work.*\n\nApproved and done\.$/s)]);
    expect(telegram.calls.filter((c) => c.method === 'editMessageText')).toHaveLength(1);
    // The old one's buttons go too, where Telegram lets them.
    expect(telegram.asking()).toHaveLength(0);
  });

  it('the second question that cannot be put into the message comes as a new one and decides, the old one no more', async () => {
    await amounts(true);
    const id = await invoice(`INV-8${String(Date.now()).slice(-5)}`);
    await propose(['send_invoice', { invoiceId: id }]);
    const old = telegram.asking().at(-1)!;
    const buttons = [...old.buttons];
    telegram.next('editMessageText', refusal(400, 'Bad Request: message can\'t be edited'));
    telegram.next('editMessageReplyMarkup', refusal(400, 'Bad Request: message can\'t be edited'));
    await press(ANN, 'Approve', old);
    const fresh = telegram.asking().at(-1)!;
    expect(fresh.id).not.toBe(old.id);
    expect(plain(fresh.text)).toContain('Are you sure?');
    for (const b of buttons) await press(ANN, { data: b.callback_data }, old);
    expect((await proposals())[0]!.status).toBe('pending');
    expect(mails).toHaveLength(0);
    await press(ANN, 'Yes, send', fresh);
    expect(mails).toHaveLength(1);
    expect(plain(telegram.shown.get(fresh.id)!.text)).toMatch(/Approved and done\.$/);
    expect((await outbox()).filter((m) => m.kind === 'approval')).toHaveLength(2);
  });

  it('sent when nobody knew whether it arrived, it may be there twice: either copy decides, once', async () => {
    telegram.next('sendMessage', { status: 200, body: { ok: true, result: { message_id: 7001 } } });
    await ask();
    const [row] = (await outbox()).filter((m) => m.kind === 'approval');
    const firstIds = telegram.asking().at(-1)!.buttons;
    // As if that sending had never been confirmed: it goes once more, with buttons of its own.
    await db().update(schema.messengerMessages).set({ status: 'pending', externalMessageId: null, nextAttemptAt: new Date(0) }).where(eq(schema.messengerMessages.id, row!.id));
    const first = telegram.asking().at(-1)!;
    await work();
    const second = telegram.asking().at(-1)!;
    expect(second.id).not.toBe(first.id);
    await press(ANN, { data: firstIds[0]!.callback_data }, first);
    expect((await proposals())[0]!.status).toBe('approved');
    expect(telegram.shown.get(first.id)!.buttons).toHaveLength(0);
    await press(ANN, 'Approve', second);
    // Known for a used one, its buttons go.
    expect(telegram.asking()).toHaveLength(0);
    expect(await db().select().from(schema.activityLog).where(and(eq(schema.activityLog.entityType, 'agent_proposal'), eq(schema.activityLog.action, 'executed'), eq(schema.activityLog.entityId, (await proposals())[0]!.id)))).toHaveLength(1);
  });

  it('after amounts were switched off, an open question no longer decides here and shows none', async () => {
    await amounts(true);
    const id = await invoice(`INV-9${String(Date.now()).slice(-5)}`);
    await propose(['send_invoice', { invoiceId: id }]);
    const asked = telegram.asking().at(-1)!;
    expect(asked.text).toContain('1,200');
    await amounts(false);
    await press(ANN, 'Approve', asked);
    expect((await proposals())[0]!.status).toBe('pending');
    expect(telegram.asking()).toHaveLength(0);
    expect(telegram.shown.get(asked.id)!.text).not.toContain('1,200');
    expect(plain(telegram.shown.get(asked.id)!.text)).toContain('This can no longer be decided here. Decide in ordi: ');
    expect(mails).toHaveLength(0);
  });

  it('about a record the person can no longer open, it is left to ordi', async () => {
    await ask();
    await db().update(schema.kbPages).set({ deletedAt: new Date() }).where(eq(schema.kbPages.id, page));
    try {
      await press(ANN, 'Approve');
      expect(text()).toMatch(/^An action waits for your approval, but it cannot be shown here/);
      expect(telegram.asking()).toHaveLength(0);
      expect((await proposals())[0]!.status).toBe('pending');
    } finally {
      await db().update(schema.kbPages).set({ deletedAt: null }).where(eq(schema.kbPages.id, page));
    }
  });
});

describe('the fingerprint', () => {
  const of = async (tool: string, args: Record<string, unknown>, targetId: string | null = null) => proposalDetails(await agentActor(idOf('owner')), { tool, arguments: args, targetId });

  it('of a letter in the agent\'s words shows them and the address it names', async () => {
    const id = ulid();
    await db().insert(schema.quotes).values({ id, companyId: company, number: `Q-${id.slice(-4)}`, issueDate: '2026-12-01', currency: 'EUR', total: '500', publicToken: ulid() });
    const before = await of('send_quote', { quoteId: id, to: 'ceo@acme.com', message: 'Hello from us' });
    expect(before).toMatchObject({ outgoing: true, recipient: 'ceo@acme.com' });
    expect(before.facts).toEqual(expect.arrayContaining([{ kind: 'to', value: 'ceo@acme.com' }, { kind: 'letter', value: 'Hello from us' }]));
    expect((await of('send_quote', { quoteId: id, to: 'ceo@acme.com', message: 'Hello from us' })).fingerprint).toBe(before.fingerprint);
    await db().insert(schema.quoteItems).values({ id: ulid(), quoteId: id, description: 'One more', amount: '1' });
    const more = await of('send_quote', { quoteId: id, to: 'ceo@acme.com', message: 'Hello from us' });
    expect(more.fingerprint).not.toBe(before.fingerprint);
    // Who issues it stands on the PDF as well.
    await issuer(`Another Company ${ulid()}`);
    expect((await of('send_quote', { quoteId: id, to: 'ceo@acme.com', message: 'Hello from us' })).fingerprint).not.toBe(more.fingerprint);
  });

  it('of a publication covers its text and the channel it goes to; it goes out, so it is asked about twice', async () => {
    const brand = await json(as('owner').post('/content/brands', { projectId: ws.projectId, name: `Brand ${ulid().slice(-4)}` }));
    const [network] = await db().select().from(schema.contentNetworks).where(eq(schema.contentNetworks.kind, 'telegram')).limit(1).catch(() => []);
    const [any] = network ? [network] : await db().select().from(schema.contentNetworks).limit(1);
    const networkId = any?.id ?? ulid();
    if (!any) await db().insert(schema.contentNetworks).values({ id: networkId, name: 'Telegram', kind: 'telegram' } as never);
    const [account, item] = [ulid(), ulid()];
    await db().insert(schema.contentAccounts).values({ id: account, brandId: brand.id, networkId, handle: '@news' });
    await db().insert(schema.contentChannels).values({ accountId: account, kind: 'telegram', token: 'x', chatId: '-100', title: 'News', username: 'acme_news', botUsername: 'b' });
    await db().insert(schema.contentItems).values({ id: item, brandId: brand.id, accountId: account, status: 'approved', topic: 'Launch' });
    await db().insert(schema.contentItemParts).values({ id: ulid(), itemId: item, position: 0, body: 'We launched.' });
    const before = await of('publish_content_now', { id: item, snapshotHash: 'h' });
    expect(before).toMatchObject({ outgoing: true, recipient: '@acme_news', label: 'Launch' });
    expect(before.facts).toEqual([{ kind: 'channel', value: '@acme_news' }, { kind: 'post', title: 'Launch', link: contentItemPath(item), channel: '@acme_news', alone: true, text: 'We launched.', at: 'now', media: 0 }]);
    expect((await of('approve_content', { items: [{ id: item, version: 1 }] }, item)).outgoing).toBe(true);
    await db().update(schema.contentItemParts).set({ body: 'We launched!' }).where(eq(schema.contentItemParts.itemId, item));
    const edited = await of('publish_content_now', { id: item, snapshotHash: 'h' });
    expect(edited.fingerprint).not.toBe(before.fingerprint);
    await db().update(schema.contentChannels).set({ chatId: '-200' }).where(eq(schema.contentChannels.accountId, account));
    expect((await of('publish_content_now', { id: item, snapshotHash: 'h' })).fingerprint).not.toBe(edited.fingerprint);
  });

  it('of a rule that emails clients by itself says how much, how often, from when and to whom', async () => {
    const d = await of('create_recurring_invoice', { companyId: company, frequency: 'monthly', nextIssueDate: '2027-01-01', currency: 'EUR', autoSend: true, items: [{ description: 'Support', quantity: 1, unitPrice: 300 }] });
    expect(d).toMatchObject({ outgoing: true, recipient: 'billing@acme.com', label: 'Acme' });
    expect(d.facts).toEqual([{ kind: 'to', value: 'billing@acme.com' }, { kind: 'rule', now: null, then: { amount: '300.00 EUR', frequency: 'monthly', next: '2027-01-01', status: 'active', autoSend: true } },
      { kind: 'lines', all: false, currency: 'EUR', lines: [{ description: 'Support', quantity: 1, price: 300 }] },
      { kind: 'sets', fields: [{ field: 'endDate', value: '' }, { field: 'currency', value: 'EUR' }] }]);
    // Another address, and it is another thing to agree to.
    await db().update(schema.companies).set({ billingEmail: 'other@acme.com' });
    const moved = await of('create_recurring_invoice', { companyId: company, frequency: 'monthly', nextIssueDate: '2027-01-01', currency: 'EUR', autoSend: true, items: [{ description: 'Support', quantity: 1, unitPrice: 300 }] });
    expect(moved.recipient).toBe('other@acme.com');
    expect(moved.fingerprint).not.toBe(d.fingerprint);
  });

  it('of several publications needs each of them to be the person\'s to read', async () => {
    const [item] = await db().select().from(schema.contentItems).limit(1);
    expect((await of('approve_content', { items: [{ id: item!.id, version: 1 }] }, item!.id)).label).toBe('Launch');
    const d = await of('approve_content', { items: [{ id: item!.id, version: 1 }, { id: ulid(), version: 1 }] }, item!.id);
    expect(d).toMatchObject({ label: null, facts: [], recipient: null });
  });

  it('of hours that get a rate counts those a rate is set for, and says which', async () => {
    // Only a client's project has hours to bill.
    const [own] = await db().select().from(schema.projects).where(eq(schema.projects.id, ws.projectId));
    const [billing] = await db().select().from(schema.projectTypes).where(eq(schema.projectTypes.revenueSource, 'client_billing')).limit(1);
    await db().update(schema.projects).set({ companyId: company, projectTypeId: billing!.id }).where(eq(schema.projects.id, ws.projectId));
    const rate = (userId: string | null, hourlyRate: string) => db().insert(schema.projectRates).values({ id: ulid(), projectId: ws.projectId, userId, hourlyRate, currency: 'EUR' } as never);
    const task = await json(as('owner').post('/tasks', { projectId: ws.projectId, title: 'Hours', statusId: ws.todoStatusId }));
    const log = (who: string, hours: number) => db().insert(schema.timeEntries).values({
      id: ulid(), projectId: ws.projectId, taskId: task.id, userId: idOf(who), startedAt: new Date('2026-12-01T09:00:00Z'), durationSeconds: hours * 3600, note: '', billable: true,
    });
    await rate(idOf('member'), '50');
    await log('member', 2);
    await log('manager', 3);
    const before = await of('apply_rate_to_unbilled_time', { project: ws.projectId });
    expect(before.facts).toEqual([{ kind: 'hours', value: 2, left: 3, rates: [{ rate: 50, currency: 'EUR' }] }]);
    expect(shown('apply_rate_to_unbilled_time', before)).toContain('Hours that get a rate: 2 at €50.00 per hour\nHours left without a rate, because none is set for them: 3');
    expect(shown('apply_rate_to_unbilled_time', before, { amounts: false })).not.toContain('50');
    await db().update(schema.projectRates).set({ hourlyRate: '70' });
    const dearer = await of('apply_rate_to_unbilled_time', { project: ws.projectId });
    expect(dearer.fingerprint).not.toBe(before.fingerprint);
    await rate(null, '40');
    expect((await of('apply_rate_to_unbilled_time', { project: ws.projectId })).facts).toEqual([{ kind: 'hours', value: 5, left: 0, rates: [{ rate: 40, currency: 'EUR' }, { rate: 70, currency: 'EUR' }] }]);
    await db().delete(schema.projectRates);
    await db().delete(schema.timeEntries);
    await db().update(schema.projects).set({ companyId: own!.companyId, projectTypeId: own!.projectTypeId }).where(eq(schema.projects.id, ws.projectId));
  });

  it('of the default status says which one new tasks get instead, held tasks or none', async () => {
    const [from, to] = [ulid(), ulid()];
    await db().insert(schema.taskStatuses).values([
      { id: from, projectId: ws.projectId, name: 'Inbox now', category: 'todo', position: '9001', isDefault: true }, { id: to, projectId: ws.projectId, name: 'Next up', category: 'todo', position: '9002' },
    ] as never);
    const d = await of('delete_workflow_status', { project: ws.projectId, status: from, moveTasksTo: to });
    expect(shown('delete_workflow_status', d)).toContain('It holds no tasks\nNew tasks will get "Next up": it becomes the default status');
    expect(shown('delete_workflow_status', d, { locale: 'uk' })).toContain('Нові задачі отримуватимуть «Next up»');
    await db().update(schema.taskStatuses).set({ isDefault: false }).where(eq(schema.taskStatuses.id, from));
    const plainOne = await of('delete_workflow_status', { project: ws.projectId, status: from, moveTasksTo: to });
    expect(shown('delete_workflow_status', plainOne)).not.toContain('default');
    expect(plainOne.fingerprint).not.toBe(d.fingerprint);
    await db().delete(schema.taskStatuses).where(inArray(schema.taskStatuses.id, [from, to]));
  });

  it('of several publications names the channel of each, and links to every text that is cut or not there', async () => {
    const [known] = await db().select().from(schema.contentItems).limit(1);
    const [byHand] = [ulid()];
    await db().insert(schema.contentAccounts).values({ id: byHand, brandId: known!.brandId, networkId: (await db().select().from(schema.contentAccounts).where(eq(schema.contentAccounts.id, known!.accountId!)))[0]!.networkId, handle: '@byhand' });
    const ids = Array.from({ length: 7 }, () => ulid());
    await db().insert(schema.contentItems).values(ids.map((id, i) => ({ id, brandId: known!.brandId, accountId: i === 1 ? byHand : known!.accountId, status: 'in_review', topic: `Post ${i + 1}` })) as never);
    await db().insert(schema.contentItemParts).values(ids.map((itemId, i) => ({ id: ulid(), itemId, position: 0, body: i === 2 ? 'long '.repeat(100) : `Short ${i + 1}` })));
    const d = await of('approve_content', { items: ids.map((id) => ({ id, version: 1 })) }, ids[0]!);
    for (const [locale, all, hand, rest] of [['en', 'Read it all in ordi', 'not connected, a person publishes it', 'Also to be approved'], ['uk', 'Прочитати повністю в ordi', 'публікує людина', 'Також буде погоджено']] as const) {
      const said = shown('approve_content', d, { locale });
      const parts = said.split('\n\n');
      expect(parts[1]).toMatch(/^Post 1 .*\n.*: @acme_news\n/);
      expect(parts[2]).toContain(hand);
      // Only the text that is cut has the link, and it leads to that text.
      expect(said.split(all)).toHaveLength(2);
      expect(parts[3]).toContain(`${all} (https://ordi.test${contentItemPath(ids[2]!)})`);
      expect(parts.at(-1)).toContain(rest);
      for (const i of [5, 6]) expect(parts.at(-1)).toContain(`Post ${i + 1} (https://ordi.test${contentItemPath(ids[i]!)}) · @acme_news`);
    }
  });

  it('of a salary is not shown in a messenger', async () => {
    const [account, category, salary, other] = [ulid(), ulid(), ulid(), ulid()];
    await db().insert(schema.accounts).values({ id: account, code: '5000', name: 'Payroll', type: 'expense' } as never).onConflictDoNothing();
    const [payroll] = await db().select().from(schema.accounts).where(eq(schema.accounts.code, '5000'));
    await db().insert(schema.expenseCategories).values({ id: category, name: 'Salaries', accountId: payroll!.id } as never);
    await db().insert(schema.expenses).values([
      { id: salary, categoryId: category, description: 'Olena, December', amount: '4000', currency: 'EUR', date: '2026-12-01', createdBy: idOf('owner') },
      { id: other, description: 'Chairs', amount: '40', currency: 'EUR', date: '2026-12-01', createdBy: idOf('owner') },
    ] as never);
    expect((await of('delete_expense', { expenseId: salary })).label).toBeNull();
    expect((await of('delete_expense', { expenseId: other })).label).toBe('Chairs');
  });
});

describe('a publication', () => {
  it('approved in Telegram goes out by itself, so it is asked about twice, by its channel\'s name', async () => {
    const [known] = await db().select().from(schema.contentItems).limit(1);
    const id = ulid();
    await db().insert(schema.contentItems).values({ id, brandId: known!.brandId, accountId: known!.accountId, status: 'in_review', topic: 'Twice', publishAt: new Date(Date.now() + 86_400_000), createdBy: idOf('owner') } as never);
    await db().insert(schema.contentItemParts).values({ id: ulid(), itemId: id, position: 0, body: 'Ask me twice.' });
    const [{ version }] = await db().select({ version: schema.contentItems.version }).from(schema.contentItems).where(eq(schema.contentItems.id, id)) as [{ version: number }];
    await propose(['approve_content', { items: [{ id, version }] }]);
    expect(plain(lastShown().text)).toContain('Channel: @acme_news');
    await press(ANN, 'Approve');
    const status = async () => (await db().select().from(schema.contentItems).where(eq(schema.contentItems.id, id)))[0]!.status;
    expect(await status()).toBe('in_review');
    expect(plain(lastShown().text)).toContain('Are you sure? This leaves the company');
    expect(labels()).toEqual(['Yes, approve for @acme_news', 'Back']);
    await press(ANN, 'Yes, approve');
    expect((await proposals())[0]).toMatchObject({ status: 'approved', result: expect.stringContaining('"refused":[]') });
    expect(await status()).toBe('approved');
  });
});

describe('every argument of the call is in the message', () => {
  const shownAs = async (tool: string, args: Record<string, unknown>, targetId: string | null = null, amountsOn = true) => {
    const d = await proposalDetails(await agentActor(idOf('owner')), { tool, arguments: args, targetId });
    return shown(tool, d, { amounts: amountsOn });
  };

  it('custom fields with their values, a figure only while amounts are shown', async () => {
    const task = await json(as('owner').post('/tasks', { projectId: ws.projectId, title: 'Fields', statusId: ws.todoStatusId }));
    const args = { taskId: task.id, title: 'Fields 2', customFields: { stage: 'Beta', fee: 900 } };
    expect(await shownAs('update_task', args)).toContain('Sets: stage: Beta; fee: 900');
    const off = await shownAs('update_task', args, null, false);
    expect(off).toContain('stage: Beta; fee: [amount hidden]');
    expect(off).not.toContain('900');
  });

  it('a value that is cut or has no name to show links to the whole', async () => {
    const [note] = [ulid()];
    await db().insert(schema.kbPages).values({ id: note, spaceId: (await db().select().from(schema.kbPages).where(eq(schema.kbPages.id, page)))[0]!.spaceId, title: 'P', body: textToDoc('x'), createdBy: idOf('owner') });
    expect(await shownAs('update_kb_page', { pageId: note, title: 'Q' })).not.toContain('Read it all in ordi');
    // An argument no reader knows of is said all the same.
    expect(await shownAs('update_kb_page', { pageId: note, title: 'Q', icon: 'star' })).toContain('Sets: icon: star');
    expect(await shownAs('update_kb_page', { pageId: note, title: 'Q', icon: 'y'.repeat(200) })).toContain('Read it all in ordi');
    expect(await shownAs('update_kb_page', { pageId: note, title: 'Q', icon: { a: 1 } })).toContain('Read it all in ordi');
  });

  it('the lines of the invoices a rule makes, and until when', async () => {
    const args = { companyId: company, frequency: 'monthly', nextIssueDate: '2027-01-01', currency: 'EUR', autoSend: true, items: [{ description: 'Support', quantity: 2, unitPrice: 300 }] };
    const on = await shownAs('create_recurring_invoice', args);
    expect(on).toContain('Support × 2, €300.00');
    expect(on).toContain('end date: none');
    expect(await shownAs('create_recurring_invoice', { ...args, endDate: '2027-06-01' })).toContain('end date: 2027-06-01');
    const off = await shownAs('create_recurring_invoice', args, null, false);
    expect(off).toContain('Support × 2');
    expect(off).not.toContain('300');
  });

  it('the budget a project loses: its hours always, its money only while amounts are shown', async () => {
    await db().delete(schema.projectBudgets).where(eq(schema.projectBudgets.projectId, ws.projectId));
    await db().insert(schema.projectBudgets).values({ projectId: ws.projectId, amount: '12000', currency: 'EUR', period: 'total', hours: '40', hoursPeriod: 'month', createdBy: idOf('owner') });
    const on = await shownAs('remove_project_budget', { project: ws.projectId, rev: 'r' });
    expect(on).toContain('Budget in money: €12,000.00\nBudget in hours: 40 each month');
    const off = await shownAs('remove_project_budget', { project: ws.projectId }, null, false);
    expect(off).toContain('Budget in money: [amount hidden]\nBudget in hours: 40 each month');
    expect(off).not.toContain('12');
    // Changed since it was shown, it is another question.
    const of = async () => (await proposalDetails(await agentActor(idOf('owner')), { tool: 'remove_project_budget', arguments: { project: ws.projectId }, targetId: null })).fingerprint;
    const before = await of();
    await db().update(schema.projectBudgets).set({ hours: '50' }).where(eq(schema.projectBudgets.projectId, ws.projectId));
    expect(await of()).not.toBe(before);
    await db().delete(schema.projectBudgets).where(eq(schema.projectBudgets.projectId, ws.projectId));
  });

  it('a quote marked as accepted: how much, and how the client agreed', async () => {
    const id = ulid();
    await db().insert(schema.quotes).values({ id, companyId: company, number: `Q-${id.slice(-4)}`, status: 'sent', issueDate: '2026-12-01', currency: 'EUR', total: '500', publicToken: ulid() });
    const said = await shownAs('mark_quote_accepted', { quoteId: id, note: 'by phone' });
    expect(said).toContain('Amount: €500.00');
    expect(said).toContain('Sets: note: by phone');
    expect(await shownAs('mark_quote_accepted', { quoteId: id }, null, false)).not.toContain('500');
  });

  it('a skill with its whole text, since approving it is having read it; one that does not fit, or holds a password, waits in ordi', async () => {
    const instruction = `List my overdue tasks.\n${'Say why. '.repeat(100)}End with a plan.`;
    const said = await shownAs('create_skill', { name: 'Weekly review', instruction, shared: true });
    expect(said).toContain('Save a skill\nWeekly review');
    expect(said).toContain('List my overdue tasks. Say why.');
    expect(said).toContain('End with a plan.');
    expect(said).toContain('Sets: shared with everyone: true');
    const label = async (args: Record<string, unknown>) => (await proposalDetails(await agentActor(idOf('owner')), { tool: 'create_skill', arguments: { name: 'X', ...args }, targetId: null })).label;
    expect(await label({ instruction: 'x'.repeat(2001) })).toBeNull();
    expect(await label({ instruction: `password: ${['Fake', '-Pass-', '7781xq'].join('')}` })).toBeNull();
    expect(await label({ instruction: 'Fine' })).toBe('X');
  });

  it('a skill approved in Telegram is saved, and runs without being read again', async () => {
    await propose(['create_skill', { name: 'Evening list', instruction: 'Read my tasks for tomorrow.' }]);
    expect(plain(lastShown().text)).toContain('Read my tasks for tomorrow.');
    await press(ANN, 'Approve');
    expect(plain(lastShown().text)).toMatch(/Approved and done\.$/);
    const list = await json(as('owner').get('/skills'));
    const skill = list.data.find((s: any) => s.name === 'Evening list');
    expect(skill).toMatchObject({ mine: true, needsConfirm: false });
    await propose(['delete_skill', { skillId: skill.id }]);
    expect(plain(lastShown().text)).toContain('Delete a skill\nEvening list');
    await press(ANN, 'Approve');
    expect((await json(as('owner').get('/skills'))).data.some((s: any) => s.id === skill.id)).toBe(false);
  });

  it('media: what it takes the place of, and where it goes', async () => {
    const [item] = await db().select().from(schema.contentItems).limit(1);
    const [asset, first, second] = [ulid(), ulid(), ulid()];
    await db().insert(schema.contentAssets).values({ id: asset, brandId: item!.brandId, title: 'Cover', type: 'cover', createdBy: idOf('owner') });
    await db().insert(schema.attachments).values([first, second].map((id) => ({ id, fileKey: `k/${id}`, filename: 'a.png', size: 1, mime: 'image/png', createdBy: idOf('owner') })));
    await db().insert(schema.contentAssetVersions).values([first, second].map((id, i) => ({ id, assetId: asset, versionNo: i + 1, attachmentId: id, createdBy: idOf('owner') })));
    const said = await shownAs('attach_asset_to_content', { id: item!.id, version: 1, assetVersionId: second, replaces: first, position: 1 });
    expect(said).toContain('Media: Cover (v2), instead of Cover (v1)');
    expect(said).toContain('Sets: place: 1');
  });
});
