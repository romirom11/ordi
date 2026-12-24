/**
 * Approving in a messenger (plan 2026-12-24-006, KD8, R17, AE5).
 *
 * A press is stored like any update and taken once: in one transaction its
 * button is marked used, with the others under the same message, and the
 * update handled. Taken means only that nobody else acts on it. Then the
 * action is worked out again; if it is not what the button stood for, nothing
 * runs and a new message asks. What leaves the company asks a second time.
 * The rest is the app's own path: approveProposal or declineProposal, as the
 * person, where of two decisions one wins.
 *
 * What a message shows follows the proposal (`followProposals`), whoever
 * decided it and wherever, so a process that dies half way leaves nothing to
 * remember: before the decision the person is asked again, after it they read
 * how it ended, or that nobody knows.
 */
import { getDb, schema, eq, and, asc, gt, isNull, sql } from '@ordi/db';
import { ulid } from 'ulid';
import { MESSENGER_NAMES, type MessengerProvider } from '@ordi/shared';
import { logger } from '../../lib/logger';
import { ApiException } from '../../lib/errors';
import { sha256 } from '../../lib/crypto';
import { runInRequest } from '../../core/request-client';
import { agentActor } from '../agents/run-service';
import { approveProposal, declineProposal, OUTCOME_UNKNOWN } from '../agents/proposals';
import type { InboundPress } from './adapter';
import {
  approvalKey, detailsFor, drawEnding, drawQuestion, dropUnused, loadApproval, outcomeOf, type Approval, type ApprovalView, type Drawn, type MessageRow,
} from './approval-message';
import { headOf, word } from './approval-words';
import { webhookUrl } from './connections';
import { caughtUpAt, countUpdates, IS_PRESS, LATE_MS, RATE, webhookCaughtUp } from './inbox';
import { DETACHED, enqueue, heldBack } from './outbox';
import { adapterOf, errorKind, liveConnection, personWithAccess, tokenOf, wakeMessengers, type ConnectionRow } from './store';
import { botLocale } from './words';

const { messengerUpdates, messengerButtons, messengerMessages, messengerLinks, agentProposals } = schema;
type ButtonRow = typeof messengerButtons.$inferSelect;

/** A press taken this long ago and still without a decision lost its process. */
const LOST_SECONDS = 60;
/** The message says "working on it" once the approved action takes longer than this. */
const SLOW_SECONDS = 2;
/** How long one worker has to change a message before another may. */
const EDIT_SECONDS = 60;
/** Waits after a change nobody knows went through. */
const AGAIN_SECONDS = [2, 5, 15, 60, 300, 900];
/** A press that keeps failing is given up. */
const MAX_ATTEMPTS = 5;

const inSeconds = (n: number) => sql`now() + make_interval(secs => ${n})`;
const setMessage = (id: string, set: { [K in keyof typeof messengerMessages.$inferInsert]?: unknown }) =>
  getDb().db.update(messengerMessages).set(set as Partial<typeof messengerMessages.$inferInsert>).where(eq(messengerMessages.id, id));

/* ── What the message shows ── */

/** Puts it into the message. What cannot be known to have arrived is put there again (followProposals). */
async function show(connection: ConnectionRow, message: MessageRow, drawn: Drawn): Promise<void> {
  if (!drawn.buttons.length) await dropUnused(getDb().db, message.id);
  const result = await adapterOf(connection.provider).edit(tokenOf(connection), message.chatId, message.externalMessageId!, drawn.text, drawn.buttons);
  if (result.ok) {
    await setMessage(message.id, { view: drawn.view, body: drawn.head, attempts: 0, lastError: null, nextAttemptAt: sql`now()` });
    return;
  }
  if (result.kind === 'gone') return showInstead(connection, message, drawn, result.error);
  const wait = result.afterSeconds ?? AGAIN_SECONDS[Math.min(message.attempts, AGAIN_SECONDS.length - 1)]!;
  // A question is asked again with new buttons; an ending is tried for as long as the message shows something else.
  await setMessage(message.id, {
    ...(drawn.view === 'question' || drawn.view === 'confirm' ? { view: 'redo' } : {}), attempts: message.attempts + 1, lastError: result.error, nextAttemptAt: inSeconds(wait),
  });
}

/**
 * The message is gone or cannot be changed any more: what it was to say goes
 * out as a new one, once for each thing it says, and its buttons decide
 * nothing from now on.
 */
async function showInstead(connection: ConnectionRow, message: MessageRow, drawn: Drawn, error: string): Promise<void> {
  const asks = drawn.buttons.length > 0;
  await getDb().db.transaction(async (tx) => {
    await dropUnused(tx, message.id);
    if (asks) {
      await tx.insert(messengerMessages).values({
        id: ulid(), provider: message.provider, botId: message.botId, chatId: message.chatId, linkId: message.linkId, key: `${approvalKey(message.proposalId!)}:${message.id}`, kind: 'approval',
        proposalId: message.proposalId, view: drawn.note ?? drawn.view, body: drawn.head, conversationId: message.conversationId, runId: message.runId,
      }).onConflictDoNothing({ target: [messengerMessages.provider, messengerMessages.chatId, messengerMessages.key] });
    } else if (drawn.view !== 'running' && drawn.view !== 'replaced') {
      // "Working on it" is not worth a message of its own, and instead of a replaced one there is the newer.
      await enqueue(tx, {
        connection, chatId: message.chatId, linkId: message.linkId, key: `instead:${message.id}:${drawn.view}`, kind: 'note', texts: [drawn.text],
        // That a conversation is no longer held there is no reason to keep back the line that says so.
        conversationId: drawn.view === 'elsewhere' ? null : message.conversationId, runId: message.runId,
      });
    }
    await tx.update(messengerMessages).set({ view: asks ? 'replaced' : drawn.view, body: asks ? null : drawn.head, attempts: 0, lastError: error, nextAttemptAt: sql`now()` }).where(eq(messengerMessages.id, message.id));
  });
  // Its text cannot be changed; perhaps its buttons can still be taken away.
  await adapterOf(connection.provider).dropButtons(tokenOf(connection), message.chatId, message.externalMessageId!);
}

/** How the proposal stands, as `outcomeOf` says it. */
const OUTCOME = sql`case
  when p.status = 'pending' then case when p.expires_at <= now() then 'expired' else 'pending' end
  when p.status = 'approved' and p.executed_at is null then 'running'
  when p.status = 'failed' and p.error = ${OUTCOME_UNKNOWN} then 'unknown'
  else p.status end`;

/** Brings the messages up to what became of their proposals. */
export async function followProposals(connection: ConnectionRow): Promise<void> {
  const { db } = getDb();
  for (;;) {
    const due = await db.execute(sql`
      update messenger_messages set next_attempt_at = ${inSeconds(EDIT_SECONDS)} where id in (
        select m.id from messenger_messages m
        join agent_proposals p on p.id = m.proposal_id
        left join assistant_conversations c on c.id = m.conversation_id
        where m.kind = 'approval' and m.status = 'sent' and m.provider = ${connection.provider} and m.bot_id = ${connection.botId}
          and m.external_message_id is not null and m.next_attempt_at <= now()
          and case when m.view in ('replace', 'redo', 'late') then true
            when m.view = 'replaced' then false
            when ${OUTCOME} <> 'pending' then m.view <> ${OUTCOME}
            when c.channel_detached_at is not null then m.view <> 'elsewhere'
            when m.view = 'deciding' then m.updated_at < now() - make_interval(secs => ${LOST_SECONDS})
            -- The second question lapses with its buttons; what became of the proposal is looked at before that, all the time.
            else m.view = 'confirm' and not exists (select 1 from messenger_buttons b where b.message_id = m.id and b.used_at is null and b.expires_at > now()) end
        order by m.next_attempt_at limit 10 for update of m skip locked)
      returning id`) as unknown as { id: string }[];
    if (!due.length) return;
    await Promise.all(due.map(({ id }) => follow(connection, id).catch((e: unknown) => {
      logger.error({ ...errorKind(e), messageId: id }, 'messenger approval not updated');
    })));
  }
}

async function follow(connection: ConnectionRow, messageId: string): Promise<void> {
  const [message] = await getDb().db.select().from(messengerMessages).where(eq(messengerMessages.id, messageId));
  if (!message) return;
  const why = await heldBack(connection, message);
  const a = why && why !== DETACHED ? null : await loadApproval(message);
  // Its person may read nothing there now. Asked again later: access may come back.
  if (!a) { await setMessage(messageId, { nextAttemptAt: inSeconds(600) }); return; }
  const outcome = outcomeOf(a.proposal);
  if (message.view === 'replace') return show(connection, message, drawEnding(a, 'replaced'));
  if (outcome !== 'pending') return show(connection, message, drawEnding(a, outcome));
  if (why) return show(connection, message, drawEnding(a, 'elsewhere'));
  const note = message.view === 'deciding' ? 'interrupted' : message.view === 'confirm' ? 'lapsed' : message.view === 'late' ? 'late' : null;
  return show(connection, message, await drawQuestion(a, await detailsFor(a), { note }));
}

/* ── A press ── */

interface Taken { press: InboundPress; reply: string | null; button: ButtonRow | null; unknownMessage: boolean }

/** Takes the press, or says why not; null when another worker has it. Only the database, all of it or nothing. */
async function take(connection: ConnectionRow, updateId: string, late: boolean): Promise<Taken | null> {
  return getDb().db.transaction(async (tx) => {
    const [update] = await tx.select().from(messengerUpdates).where(and(eq(messengerUpdates.id, updateId), isNull(messengerUpdates.handledAt))).for('update', { skipLocked: true });
    if (!update) return null;
    const press = update.body as InboundPress;
    const done = async (outcome: string, more: Partial<Taken> = {}): Promise<Taken> => {
      await tx.update(messengerUpdates).set({ handledAt: sql`now()`, outcome, body: null }).where(eq(messengerUpdates.id, updateId));
      return { press, reply: null, button: null, unknownMessage: false, ...more };
    };
    const [link] = await tx.select().from(messengerLinks)
      .where(and(eq(messengerLinks.provider, connection.provider), eq(messengerLinks.botId, connection.botId), eq(messengerLinks.externalUserId, press.user.id), eq(messengerLinks.chatId, press.chatId)));
    const who = link ? await personWithAccess(link.userId, tx) : null;
    // Not a word to them: why, and that there was something to press, is nobody's business.
    if (!link || !who) return done('stranger');
    if (await countUpdates(tx, update, RATE.minutes) > RATE.messages) return done('limited');

    const own = and(eq(messengerButtons.idHash, sha256(press.button)), eq(messengerButtons.linkId, link.id));
    const [known] = await tx.select({ messageId: messengerButtons.messageId }).from(messengerButtons).where(own);
    // Its message first, so of two buttons of one message pressed at once the second finds itself used.
    if (known) await tx.select({ id: messengerMessages.id }).from(messengerMessages).where(eq(messengerMessages.id, known.messageId)).for('update');
    const [button] = await tx.update(messengerButtons).set({ usedAt: sql`now()` }).where(and(own, isNull(messengerButtons.usedAt), gt(messengerButtons.expiresAt, sql`now()`))).returning();
    if (!button) {
      const [shown] = await tx.select({ id: messengerMessages.id }).from(messengerMessages).where(and(eq(messengerMessages.linkId, link.id), eq(messengerMessages.externalMessageId, press.messageId)));
      return done('dead_button', { reply: word(botLocale(who.locale), 'deadButton'), unknownMessage: !shown });
    }
    await tx.update(messengerButtons).set({ usedAt: sql`now()` }).where(and(eq(messengerButtons.messageId, button.messageId), isNull(messengerButtons.usedAt)));
    // What waited for long, here or at the messenger, does not run by itself: the question is asked again (followProposals).
    const waited = late || press.late === true || Date.now() - update.receivedAt.getTime() > LATE_MS;
    // A copy nobody knew had arrived is known by its press.
    await tx.update(messengerMessages).set({ status: 'sent', externalMessageId: press.messageId, view: waited ? 'late' : 'deciding', nextAttemptAt: waited ? sql`now()` : inSeconds(SLOW_SECONDS) })
      .where(eq(messengerMessages.id, button.messageId));
    if (waited) return done('late', { reply: word(botLocale(who.locale), 'late') });
    return done('press', { button, reply: button.action === 'confirm' ? word(botLocale(who.locale), 'onIt') : null });
  });
}

/** What is being carried out now. An approved action may take minutes, and nobody else waits for it. */
const underWay = new Set<Promise<void>>();

/** Resolves once nothing is being carried out. */
export async function approvalsSettled(): Promise<void> {
  while (underWay.size) await Promise.allSettled([...underWay]);
}

/**
 * Which of these presses may have waited at a messenger that sends them to
 * us, while it could not get through. It says when a delivery last failed and
 * how much still waits; a press is late when one failed since we last had
 * everything, longer ago than LATE_MS. Asked only when that is so long ago.
 */
async function lateByWebhook(connection: ConnectionRow, waiting: { id: string; receivedAt: Date }[]): Promise<{ late: Set<string>; caughtUp: Date | null }> {
  const had = caughtUpAt(connection).getTime();
  const old = waiting.filter((u) => u.receivedAt.getTime() - had > LATE_MS);
  if (connection.mode !== 'webhook' || !old.length) return { late: new Set(), caughtUp: null };
  const asked = new Date();
  const { backlog } = await adapterOf(connection.provider).checkWebhook(tokenOf(connection), webhookUrl(connection.provider as MessengerProvider) ?? '');
  const late = !backlog || (backlog.failedAt !== null && backlog.failedAt.getTime() > had);
  return { late: new Set(late ? old.map((u) => u.id) : []), caughtUp: backlog?.waiting === 0 ? asked : null };
}

/** Takes the presses that wait, and starts what they ask for. */
export async function handlePresses(connection: ConnectionRow): Promise<void> {
  const { db } = getDb();
  const waiting = await db.select({ id: messengerUpdates.id, receivedAt: messengerUpdates.receivedAt }).from(messengerUpdates)
    .where(and(eq(messengerUpdates.provider, connection.provider), eq(messengerUpdates.botId, connection.botId), isNull(messengerUpdates.handledAt), IS_PRESS))
    .orderBy(asc(messengerUpdates.receivedAt)).limit(20);
  if (!waiting.length) return;
  const { late, caughtUp } = await lateByWebhook(connection, waiting);
  await Promise.all(waiting.map(async ({ id }) => {
    try {
      const taken = await take(connection, id, late.has(id));
      if (!taken) return;
      const work = finish(connection, taken).catch((e: unknown) => {
        // The press is taken and nothing is known to be decided: the message asks again, or shows what became of it.
        logger.error(errorKind(e), 'messenger press not carried out');
      });
      underWay.add(work);
      void work.finally(() => { underWay.delete(work); wakeMessengers(); });
    } catch (e) {
      logger.error(errorKind(e), 'messenger press not handled');
      await db.update(messengerUpdates).set({
        attempts: sql`${messengerUpdates.attempts} + 1`,
        handledAt: sql`case when ${messengerUpdates.attempts} + 1 >= ${MAX_ATTEMPTS} then now() end`, outcome: 'failed',
        body: sql`case when ${messengerUpdates.attempts} + 1 < ${MAX_ATTEMPTS} then ${messengerUpdates.body} end`,
      }).where(and(eq(messengerUpdates.id, id), isNull(messengerUpdates.handledAt)));
    }
  }));
  if (caughtUp) await webhookCaughtUp(connection, caughtUp);
}

async function finish(connection: ConnectionRow, { press, reply, button, unknownMessage }: Taken): Promise<void> {
  const adapter = adapterOf(connection.provider);
  const token = tokenOf(connection);
  // At once, before anything is worked out: the button shows a wait until then.
  const answered = adapter.answerPress(token, press.pressId, reply ?? undefined);
  if (button) await carryOut(connection, button);
  else if (unknownMessage && reply) await adapter.dropButtons(token, press.chatId, press.messageId);
  await answered;
}

async function carryOut(connection: ConnectionRow, button: ButtonRow): Promise<void> {
  const [message] = await getDb().db.select().from(messengerMessages).where(eq(messengerMessages.id, button.messageId));
  if (!message) return;
  /** Leaves the message to followProposals, now. */
  const leave = async (view?: ApprovalView) => {
    await setMessage(message.id, { ...(view ? { view } : {}), nextAttemptAt: sql`now()` });
    await followProposals(connection);
  };
  // Asked again here: the press may have waited, and what it starts cannot be taken back.
  const held = await heldBack(connection, message);
  const a = held ? null : await loadApproval(message);
  if (!a || outcomeOf(a.proposal) !== 'pending') return leave(a ? undefined : 'redo');

  const details = await detailsFor(a);
  // Of a copy nobody knew had arrived, what it named was not kept either.
  if (!message.body && details.label !== null) await setMessage(message.id, { body: headOf(a.proposal.tool, details) });
  if (button.action === 'decline') return decide(connection, a, leave);
  if (button.action === 'back') return show(connection, message, await drawQuestion(a, details));
  if (details.label === null) return show(connection, message, await drawQuestion(a, details));
  if (details.fingerprint !== button.fingerprint) return askAnew(connection, a, leave);
  if (details.outgoing && button.action !== 'confirm') return show(connection, message, await drawQuestion(a, details, { sure: true }));
  return decide(connection, a, leave, true);
}

/** What the person agreed to is no longer what would happen: a new message asks about what it is now. */
async function askAnew(connection: ConnectionRow, a: Approval, leave: () => Promise<void>): Promise<void> {
  const { message } = a;
  await getDb().db.transaction(async (tx) => {
    await tx.insert(messengerMessages).values({
      id: ulid(), provider: message.provider, botId: message.botId, chatId: message.chatId, linkId: message.linkId, key: `${approvalKey(a.proposal.id)}:${ulid()}`, kind: 'approval',
      proposalId: a.proposal.id, view: 'changed', body: message.body, conversationId: message.conversationId, runId: message.runId,
    });
    await tx.update(messengerMessages).set({ view: 'replace' }).where(eq(messengerMessages.id, message.id));
  });
  await leave();
}

/**
 * The decision, by the app's own path. The person is the one the account was
 * linked to from their signed-in session, with their whole role, as their
 * session has it; the activity log names the messenger beside them.
 */
async function decide(connection: ConnectionRow, a: Approval, leave: () => Promise<void>, approve = false): Promise<void> {
  const actor = await agentActor(a.who.userId);
  const place = { decidedIn: connection.provider };
  try {
    await runInRequest({ client: { actorId: actor.userId, label: MESSENGER_NAMES[connection.provider as MessengerProvider] ?? connection.provider }, originRunId: null },
      () => (approve ? approveProposal(actor, a.proposal.id, place) : declineProposal(actor, a.proposal.id, undefined, place)));
  } catch (e) {
    // Decided elsewhere in the meantime, or expired: the message says which.
    if (!(e instanceof ApiException && e.code === 'version_conflict')) throw e;
  } finally {
    await leave();
  }
}
