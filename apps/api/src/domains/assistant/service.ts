/**
 * The ordi assistant (plan 2026-11-28-001, U5, R17-R28, KD1, KD3).
 *
 * A person writes in the panel; the message becomes a turn: an agent run of
 * the conversation (agent_runs.subject = 'conversation') that belongs to the
 * person themselves. Its token is theirs, "as you", named "ordi assistant"
 * (runs.startRun), so the assistant reaches exactly what they reach at that
 * moment, everything it changes reads "<person> via ordi assistant", and a
 * destructive tool call waits for their approval as a proposal.
 *
 * One turn at a time per conversation (R11): a message sent while a turn runs
 * waits as `queued` and goes into the next one, which the end of the running
 * turn queues. A decided proposal is posted back as a `notice` the same way
 * (R5). Messages are rows written as a turn is queued and as it ends; the
 * live answer streams from the run's own events, to the owner only (KTD8).
 *
 * A conversation is its owner's alone: every read and write here answers
 * "not found" to anyone else, whatever their role.
 */
import { getDb, schema, eq, and, desc, asc, gt, lt, inArray, or, sql, isNull, isNotNull } from '@ordi/db';
import { randomBytes } from 'node:crypto';
import { ulid } from 'ulid';
import {
  AGENT_RUN_ACTIVE_STATUSES, MESSENGER_NAMES, buildAssistantRules, buildAssistantTurn, buildAssistantTurnAfterLostSession, dayIn, proposalOutcomeNotice,
  type AssistantHistoryEntry, type AssistantMessageInput, type AssistantPage, type MessengerProvider,
} from '@ordi/shared';
import type { Actor } from '../../context';
import { err } from '../../lib/errors';
import { env } from '../../env';
import { broadcaster } from '../../core/events';
import { announceQueuedRun, finishRun, insertSubjectRun, loadRun, revokeRunToken, type RunRow } from '../agents/runs';
import { listRunEvents, recordRunEvent } from '../agents/run-events';
import { getProposal, listConversationProposals, type ProposalView } from '../agents/proposals';
import { agentActor } from '../agents/run-service';
import type { AssistantHooks, AssistantRunProfile } from '../agents/assistant-hooks';
import { loadRolePermissions } from '../../core/rbac';
import { loadSettings, turnRefusal, type TurnRefusal } from './settings';
import { saidIn, skillOf, type MessageSkill } from './message-skill';
import { skillToRun } from './skills';
import { askedAt, dropChannelMessages, fromChannel, messageChannel, messageQuote, messageThread, outcomeWithoutAmounts, outcomeWithoutSecrets, sameOrigin, turnChannel, turnParts, turnPlace, type ChannelPlace } from './channel';
import { channelHooks } from './channel-hooks';
import { matchSnippet } from './snippet';

const { assistantConversations: conversations, assistantMessages: messages, assistantSkills, assistantSkillConsents, agentRuns, agentRunEvents, agentProposals, users } = schema;

type ConversationRow = typeof conversations.$inferSelect;
type MessageRow = typeof messages.$inferSelect;

/** What a conversation is about, by its first message: the person's own words or the skill they ran (saidIn), else what they forwarded. */
const OPENING_TEXT = sql<string>`coalesce(nullif(btrim(${messages.text}), ''), ${messages.meta} -> 'quote' ->> 'text', '')`;
const OPENING_ORDER = sql`(btrim(${messages.text}) = '' and ${messages.meta} -> 'skill' is null)`;

/**
 * What one turn may do: few steps and minutes, since a person waits on it.
 * The model is the runtime's default for the workspace credential.
 */
export const ASSISTANT_RUN_PROFILE: AssistantRunProfile = { model: null, maxTurns: 40, maxRunMinutes: 10 };

const ACTIVE = AGENT_RUN_ACTIVE_STATUSES as readonly string[];

export interface ConversationView {
  id: string;
  title: string;
  /** The first message, for a conversation the cheap model has not named yet. */
  preview: string;
  archived: boolean;
  lastMessageAt: string;
  createdAt: string;
  /** The turn running now, or queued. */
  activeRun: { id: string; status: string } | null;
  /** An answer written since the owner last had the conversation open. */
  unread: boolean;
  /** Its last answer failed and nothing has run since. */
  failed: boolean;
  /** Actions it proposed that wait for the owner's approval. */
  pendingApprovals: number;
  /**
   * The messenger it is held in, or null. It is continued here under the
   * messenger's restrictions (plan 2026-12-24-006, KD6): `amounts` says
   * whether they let it read amounts of money.
   */
  channel: { provider: string; amounts: boolean } | null;
  version: number;
}

/** A conversation the search found, and where: a passage of its latest matching message, or only its title. */
export interface ConversationMatch extends ConversationView {
  match: { messageId: string; snippet: string } | null;
}

export interface MessageView {
  id: string;
  role: 'user' | 'assistant' | 'notice';
  text: string;
  status: string;
  runId: string | null;
  page: AssistantPage | null;
  meta: Record<string, unknown>;
  error: string | null;
  createdAt: string;
}

/** The chat names a skill; what it says is read where skills are. */
function metaView(m: MessageRow): Record<string, unknown> {
  const meta = (m.meta as Record<string, unknown>) ?? {};
  const skill = skillOf(m);
  return skill ? { ...meta, skill: { id: skill.id, name: skill.name, by: skill.writtenBy ?? null } } : meta;
}

function messageView(m: MessageRow): MessageView {
  return {
    id: m.id, role: m.role as MessageView['role'], text: m.text, status: m.status, runId: m.runId,
    page: (m.page as AssistantPage | null) ?? null, meta: metaView(m), error: m.error,
    createdAt: m.createdAt.toISOString(),
  };
}

/** Only a person talks to the assistant: an agent's token never drives one. */
function assertPerson(actor: Actor): void {
  if (actor.actorType !== 'user') throw err.forbidden('Only a person can use the assistant', 'assistant.use');
}

/** The caller's own conversation, or "not found": nobody else's exists for them. */
async function loadOwn(actor: Actor, id: string): Promise<ConversationRow> {
  assertPerson(actor);
  const [row] = await getDb().db.select().from(conversations).where(eq(conversations.id, id));
  if (!row || row.ownerId !== actor.userId || row.kind !== 'chat') throw err.notFound('Conversation not found');
  return row;
}

async function activeRunOf(conversationId: string): Promise<RunRow | null> {
  const [run] = await getDb().db.select().from(agentRuns)
    .where(and(eq(agentRuns.conversationId, conversationId), inArray(agentRuns.status, [...ACTIVE])));
  return run ?? null;
}

async function views(rows: ConversationRow[]): Promise<ConversationView[]> {
  if (!rows.length) return [];
  const { db } = getDb();
  const ids = rows.map((r) => r.id);
  const [active, firsts, answers, lasts, pending, settings] = await Promise.all([
    db.select({ id: agentRuns.id, status: agentRuns.status, conversationId: agentRuns.conversationId }).from(agentRuns)
      .where(and(inArray(agentRuns.conversationId, ids), inArray(agentRuns.status, [...ACTIVE]))),
    db.selectDistinctOn([messages.conversationId], { conversationId: messages.conversationId, text: OPENING_TEXT, meta: messages.meta }).from(messages)
      .where(and(inArray(messages.conversationId, ids), eq(messages.role, 'user')))
      .orderBy(messages.conversationId, OPENING_ORDER, asc(messages.createdAt)),
    // Stopped by the person: their own doing, so no news.
    db.selectDistinct({ conversationId: messages.conversationId }).from(messages)
      .innerJoin(conversations, eq(conversations.id, messages.conversationId))
      .where(and(inArray(messages.conversationId, ids), eq(messages.role, 'assistant'), inArray(messages.status, ['sent', 'failed']), gt(messages.createdAt, conversations.readAt))),
    db.selectDistinctOn([messages.conversationId], { conversationId: messages.conversationId, status: messages.status }).from(messages)
      .where(and(inArray(messages.conversationId, ids), eq(messages.role, 'assistant')))
      .orderBy(messages.conversationId, desc(messages.createdAt)),
    db.select({ conversationId: agentProposals.conversationId, count: sql<number>`count(*)::int` }).from(agentProposals)
      .where(and(inArray(agentProposals.conversationId, ids), eq(agentProposals.status, 'pending'), gt(agentProposals.expiresAt, new Date())))
      .groupBy(agentProposals.conversationId),
    rows.some((r) => r.channel) ? loadSettings() : null,
  ]);
  return rows.map((r) => {
    const run = active.find((a) => a.conversationId === r.id);
    const first = firsts.find((f) => f.conversationId === r.id);
    return {
      id: r.id, title: r.title, preview: (first ? saidIn(first) : '').slice(0, 140),
      archived: Boolean(r.archivedAt), lastMessageAt: r.lastMessageAt.toISOString(), createdAt: r.createdAt.toISOString(),
      activeRun: run ? { id: run.id, status: run.status } : null,
      unread: answers.some((a) => a.conversationId === r.id),
      failed: !run && lasts.find((l) => l.conversationId === r.id)?.status === 'failed',
      pendingApprovals: pending.find((p) => p.conversationId === r.id)?.count ?? 0,
      channel: r.channel ? { provider: r.channel, amounts: settings?.messengerAmounts ?? false } : null,
      version: r.version,
    };
  });
}

/** The person's conversations, newest first; archived ones only when asked for (R21). */
export async function listConversations(actor: Actor, opts: { archived?: boolean } = {}): Promise<ConversationView[]> {
  assertPerson(actor);
  const rows = await getDb().db.select().from(conversations)
    .where(and(eq(conversations.ownerId, actor.userId), eq(conversations.kind, 'chat'), opts.archived ? isNotNull(conversations.archivedAt) : isNull(conversations.archivedAt)))
    .orderBy(desc(conversations.lastMessageAt)).limit(100);
  return views(rows);
}

/**
 * What a message says, without the Markdown of an answer: a link is its text,
 * so a word of an address that every record link carries is not a match.
 */
const READABLE = sql`case when ${messages.role} = 'assistant'
  then regexp_replace(regexp_replace(${messages.text}, '\\[([^\\]]*)\\]\\([^)]*\\)', '\\1', 'g'), '\\*\\*|\`|^#+ ', '', 'gn')
  else ${messages.text} end`;

/**
 * The person's conversations whose title or messages contain `q`, archived
 * ones too, newest first. ordi's own notices are not searched: the panel
 * shows them in other words.
 */
export async function searchConversations(actor: Actor, q: string): Promise<ConversationMatch[]> {
  assertPerson(actor);
  const { db } = getDb();
  const contains = (text: string) => `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const like = contains(q);
  // Its longest word in the stored text first: clearing an answer of Markdown costs ten times the look.
  const word = contains(q.split(/\s+/).reduce((a, b) => (b.length > a.length ? b : a)));
  const own = and(eq(conversations.ownerId, actor.userId), eq(conversations.kind, 'chat'));
  const said = db.selectDistinctOn([messages.conversationId], {
    conversationId: messages.conversationId, messageId: messages.id, text: sql<string>`${READABLE}`.as('readable'),
  }).from(messages).innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .where(and(own, inArray(messages.role, ['user', 'assistant']), sql`${messages.text} ilike ${word}`, sql`${READABLE} ilike ${like}`))
    .orderBy(messages.conversationId, desc(messages.createdAt)).as('said');
  const found = await db.select({ conversation: conversations, messageId: said.messageId, text: said.text }).from(conversations)
    .leftJoin(said, eq(said.conversationId, conversations.id))
    .where(and(own, or(isNotNull(said.messageId), sql`${conversations.title} ilike ${like}`)))
    .orderBy(desc(conversations.lastMessageAt)).limit(50);
  const list = await views(found.map((f) => f.conversation));
  return list.map((view, i) => {
    const { messageId, text } = found[i]!;
    return { ...view, match: messageId ? { messageId, snippet: matchSnippet(text ?? '', q) } : null };
  });
}

export interface ConversationDetail {
  conversation: ConversationView;
  messages: MessageView[];
  /** The proposals its turns made, oldest first, as the owner reads them (R6). */
  proposals: ProposalView[];
}

export async function getConversation(actor: Actor, id: string): Promise<ConversationDetail> {
  const row = await loadOwn(actor, id);
  const rows = await getDb().db.select().from(messages).where(eq(messages.conversationId, id))
    .orderBy(desc(messages.createdAt)).limit(300);
  return {
    conversation: (await views([row]))[0]!,
    messages: rows.reverse().map(messageView),
    proposals: await listConversationProposals(actor, id),
  };
}

/** The live log of one of the conversation's turns: the panel's stream catch-up. */
export async function getTurnEvents(actor: Actor, conversationId: string, runId: string, afterSeq: number) {
  await loadOwn(actor, conversationId);
  const run = await loadRun(runId).catch(() => null);
  if (!run || run.conversationId !== conversationId) throw err.notFound('Run not found');
  return listRunEvents(runId, afterSeq);
}

/** Tells the owner's open panels that the conversation moved on. */
export function notify(ownerId: string, conversationId: string, opts: { stateOnly?: boolean } = {}): void {
  // Ids only, to the owner alone: the panel reads the conversation again.
  // stateOnly: no message, title or archive changed, so a search says the same.
  broadcaster.broadcast({ event: 'assistant.conversation', data: { conversationId, ...opts }, userScope: [ownerId], sessionOnly: true });
}

/** A turn is refused before it is queued, with the limit or the reason named (R23, R43). */
async function assertCanTurn(actor: Actor): Promise<void> {
  const refusal = await turnRefusal(actor.userId);
  if (refusal) throw err.domain(refusal.message, refusal);
}

/** The skill a message names, for whoever sends it: one of theirs or a shared one. */
async function skillForMessage(actor: Actor, input: AssistantMessageInput): Promise<MessageSkill | null> {
  if (!input.skillId || !input.skillVersion) return null;
  const skill = await skillToRun(actor, input.skillId, input.skillVersion);
  return { id: skill.id, name: skill.name, instruction: skill.instruction, writtenBy: skill.mine ? null : skill.owner.name };
}

export async function createConversation(actor: Actor, input: AssistantMessageInput) {
  assertPerson(actor);
  await assertCanTurn(actor);
  const skill = await skillForMessage(actor, input);
  const id = ulid();
  await getDb().db.insert(conversations).values({ id, ownerId: actor.userId });
  const sent = await addMessage(actor, id, input, skill);
  return { conversation: (await views([await loadOwn(actor, id)]))[0]!, ...sent };
}

export async function sendMessage(actor: Actor, id: string, input: AssistantMessageInput) {
  const row = await loadOwn(actor, id);
  await assertCanTurn(actor);
  const skill = await skillForMessage(actor, input);
  // Writing in an archived conversation brings it back.
  if (row.archivedAt) await getDb().db.update(conversations).set({ archivedAt: null }).where(eq(conversations.id, id));
  return addMessage(actor, id, input, skill);
}

async function addMessage(actor: Actor, conversationId: string, input: AssistantMessageInput, skill: MessageSkill | null) {
  const { db } = getDb();
  const [message] = await db.insert(messages).values({
    id: ulid(), conversationId, role: 'user', text: input.text, status: 'queued', page: input.page ?? null,
    ...(skill ? { meta: { skill } } : {}),
  }).returning();
  await db.update(conversations).set({ lastMessageAt: new Date() }).where(eq(conversations.id, conversationId));
  const runId = await queueNextTurn(conversationId);
  notify(actor.userId, conversationId);
  // Queued: a turn is running, and this message goes into the next one (R11).
  const [after] = await db.select().from(messages).where(eq(messages.id, message!.id));
  return { message: messageView(after!), runId, queued: !runId };
}

/**
 * Why the owner's next turn may not start on its own now: the same checks a
 * message they send passes (R43) – the assistant on, `assistant.use` held,
 * a credential there, the month's limit not reached.
 */
async function automaticTurnRefusal(owner: typeof users.$inferSelect): Promise<TurnRefusal | null> {
  if (!(await loadRolePermissions(owner.roleId)).has('assistant.use')) {
    return { reason: 'no_permission', message: 'Your role no longer lets you use the assistant.' };
  }
  return turnRefusal(owner.id);
}

/**
 * The turn for everything waiting in the conversation, unless one is active
 * already – then the end of that one calls this again. The prompt is the
 * context block (who, when, which page) and the waiting messages in order, with
 * a block for each page they were sent from.
 *
 * `automatic`: the turn starts by itself – the end of a turn, a decided
 * proposal – rather than from a message the person just sent (which passed
 * the checks on its way in). A refusal keeps what waits queued, for the
 * person's next message, and says in the conversation why nothing started.
 * What waits from a messenger is dropped instead, and the person told there:
 * nobody would expect it to run by itself once the limit or their access is
 * back, weeks later perhaps.
 *
 * A turn holds messages of one place, the app or a messenger, since its answer
 * goes back there; what was written elsewhere meanwhile is the turn after it.
 */
export async function queueNextTurn(conversationId: string, opts: { automatic?: boolean } = {}): Promise<string | null> {
  const { db } = getDb();
  const [conv] = await db.select().from(conversations).where(eq(conversations.id, conversationId));
  if (!conv) return null;
  const { taken: waiting, channel } = sameOrigin(await db.select().from(messages)
    .where(and(eq(messages.conversationId, conversationId), eq(messages.status, 'queued')))
    .orderBy(asc(messages.createdAt)));
  if (!waiting.length || await activeRunOf(conversationId)) return null;
  const [owner] = await db.select().from(users).where(eq(users.id, conv.ownerId));
  if (!owner?.isActive) {
    await dropChannelMessages(db, [conversationId]);
    return null;
  }
  if (opts.automatic || channel) {
    const refusal = await automaticTurnRefusal(owner);
    if (refusal) {
      await refuseTurn(conv, refusal);
      return null;
    }
  }
  // Asked for in a messenger, and access there has ended since: it never runs. What was written in the app goes on without it.
  if (channel && await channelRefusal(channel, conv.ownerId, conv.id)) {
    await dropChannelMessages(db, [conversationId]);
    return queueNextTurn(conversationId, { automatic: true });
  }
  const prompt = buildAssistantTurn({
    person: { name: owner.name, locale: owner.locale, timezone: owner.timezone }, today: dayIn(owner.timezone),
    parts: turnParts(waiting, { withoutSecrets: !!conv.channel }), writtenIn: channel ? messengerName(channel) : null, newBlockId,
  });
  const [last] = await db.select({ id: agentRuns.id }).from(agentRuns).where(eq(agentRuns.conversationId, conversationId))
    .orderBy(desc(agentRuns.createdAt)).limit(1);
  // Together: a worker that starts the run at once finds which messages it answers.
  const runId = await db.transaction(async (tx) => {
    const queued = await insertSubjectRun(tx, {
      subject: 'conversation', subjectId: conversationId, agentUserId: owner.id, prompt, trigger: 'message',
      requestedBy: owner.id, parentRunId: last?.id ?? null, sessionId: conv.sessionId,
    });
    if (queued) {
      await tx.update(messages).set({ status: 'sent', runId: queued })
        .where(and(inArray(messages.id, waiting.map((m) => m.id)), eq(messages.status, 'queued')));
    }
    return queued;
  });
  if (runId) await announceQueuedRun(runId, 'message');
  return runId;
}

/** The next turn may not start: said in the conversation, and in the messenger when something from there waited for it. */
async function refuseTurn(conv: ConversationRow, refusal: TurnRefusal): Promise<void> {
  const told = await getDb().db.transaction(async (tx) => {
    const dropped = await dropChannelMessages(tx, [conv.id]);
    const [left] = await tx.select({ id: messages.id }).from(messages).where(and(eq(messages.conversationId, conv.id), eq(messages.status, 'queued'))).limit(1);
    // Another process was here first, and has said it.
    if (!dropped.length && !left) return false;
    await tx.insert(messages).values({
      id: ulid(), conversationId: conv.id, role: 'notice', text: `The next turn was not started: ${refusal.message}`, status: 'sent',
      meta: { kind: 'not_started', reason: refusal.reason, ...(refusal.limit !== undefined ? { limit: refusal.limit } : {}) },
    });
    const last = dropped.at(-1);
    const channel = last && messageChannel(last);
    if (!channel) return false;
    await channelHooks()?.refused(tx, channel, { conversationId: conv.id, ownerId: conv.ownerId, messageId: last.id, thread: messageThread(last), refusal });
    return true;
  });
  if (told) channelHooks()?.wake();
}

/**
 * Ends what people who were deactivated had asked for in a messenger, the
 * turn that runs included: it must not start or be answered once they are
 * back. Called when a person is deactivated, and by the messenger worker for
 * a turn queued at that very moment.
 */
export async function stopTurnsOfDeactivated(userId?: string): Promise<void> {
  const { db } = getDb();
  const theirs = and(eq(users.isActive, false), ...(userId ? [eq(users.id, userId)] : []));
  const waiting = await db.selectDistinct({ id: conversations.id }).from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId)).innerJoin(users, eq(users.id, conversations.ownerId))
    .where(and(theirs, eq(messages.status, 'queued'), fromChannel));
  if (waiting.length) await dropChannelMessages(db, waiting.map((c) => c.id));
  const active = await db.select({ run: agentRuns }).from(agentRuns).innerJoin(users, eq(users.id, agentRuns.agentUserId))
    .where(and(theirs, eq(agentRuns.subject, 'conversation'), inArray(agentRuns.status, [...ACTIVE]), sql`${agentRuns.error} is distinct from 'cancel requested'`));
  for (const { run } of active) if (await turnChannel(run.id)) await stopRun(run, run.agentUserId);
}

const messengerName = (channel: string): string => MESSENGER_NAMES[channel as MessengerProvider] ?? channel;

/** The id of one turn's blocks of other people's text: nobody writing such a text can know it (people-text.ts). */
const newBlockId = (): string => randomBytes(12).toString('hex');

/** Why a turn of this conversation may not be asked for or answered in the messenger now, or null. */
async function channelRefusal(channel: string, ownerId: string, conversationId: string): Promise<string | null> {
  const hooks = channelHooks();
  return hooks ? hooks.accessRefusal(channel, ownerId, conversationId) : 'The messenger is not connected';
}

/** The turn is about to start, perhaps long after it was asked for: is it still allowed? */
async function startRefusal(run: RunRow): Promise<string | null> {
  const channel = run.conversationId ? await turnChannel(run.id) : null;
  return channel ? channelRefusal(channel, run.agentUserId, run.conversationId!) : null;
}

/**
 * Stop (R26): the running turn is cancelled – the worker aborts it, and its
 * end is recorded as any turn's – and what was waiting for the next one is
 * dropped with it.
 */
export async function stopConversation(actor: Actor, id: string): Promise<ConversationView> {
  const row = await loadOwn(actor, id);
  await stopTurn(actor, id);
  notify(actor.userId, id, { stateOnly: true });
  return (await views([row]))[0]!;
}

/** Cancels the conversation's running turn and what waits behind it. The caller has checked whose it is. */
export async function stopTurn(actor: Pick<Actor, 'userId'>, id: string): Promise<void> {
  const { db } = getDb();
  await db.update(messages).set({ status: 'cancelled' }).where(and(eq(messages.conversationId, id), eq(messages.status, 'queued')));
  const run = await activeRunOf(id);
  if (run) await stopRun(run, actor.userId);
}

/**
 * Stop, said in a messenger: only what was asked for in that place of it. One
 * conversation may be asked in several, and in the app, and those go on.
 * Answers whether there was anything to stop.
 */
export async function stopTurnAt(actor: Pick<Actor, 'userId'>, id: string, place: ChannelPlace): Promise<boolean> {
  const { db } = getDb();
  const dropped = await db.update(messages).set({ status: 'cancelled' })
    .where(and(eq(messages.conversationId, id), eq(messages.status, 'queued'), askedAt(place))).returning({ id: messages.id });
  const run = await activeRunOf(id);
  const [asked] = run ? await db.select({ id: messages.id }).from(messages)
    .where(and(eq(messages.runId, run.id), inArray(messages.role, ['user', 'notice']), askedAt(place))).limit(1) : [];
  if (run && asked) await stopRun(run, actor.userId);
  return dropped.length > 0 || !!asked;
}

async function stopRun(run: RunRow, by: string): Promise<void> {
  if (run.status === 'running') {
    await getDb().db.update(agentRuns).set({ error: 'cancel requested' }).where(eq(agentRuns.id, run.id));
    await recordRunEvent(run.id, 'status', { status: 'cancel_requested', by });
  } else {
    await revokeRunToken(run);
    await finishRun(run.id, { status: 'cancelled', error: 'cancelled' });
  }
}

/** Rename or archive (R21). A name the person gives is never replaced by the model's. */
export async function updateConversation(actor: Actor, id: string, input: { title?: string; archived?: boolean }): Promise<ConversationView> {
  await loadOwn(actor, id);
  const { db } = getDb();
  await db.update(conversations).set({
    ...(input.title !== undefined ? { title: input.title, titleSource: 'person' } : {}),
    ...(input.archived !== undefined ? { archivedAt: input.archived ? new Date() : null } : {}),
  }).where(eq(conversations.id, id));
  notify(actor.userId, id);
  return (await views([await loadOwn(actor, id)]))[0]!;
}

/**
 * The owner has the conversation open: what it answered up to the message
 * `upTo` is no longer news, on any of their devices. An answer written since
 * they saw that one still is.
 */
export async function markConversationRead(actor: Actor, id: string, upTo: string): Promise<ConversationView> {
  await loadOwn(actor, id);
  // In SQL: a JS date would drop the microseconds and leave the answer itself unread.
  await getDb().db.update(conversations).set({
    readAt: sql`greatest(${conversations.readAt}, (select ${messages.createdAt} from ${messages} where ${messages.id} = ${upTo} and ${messages.conversationId} = ${id}))`,
  }).where(eq(conversations.id, id));
  notify(actor.userId, id, { stateOnly: true });
  return (await views([await loadOwn(actor, id)]))[0]!;
}

/** The person's own conversation as a skill is drafted from it: the turns that were answered, without one that was stopped or failed, or what it was asked. */
export async function conversationForSkill(actor: Actor, id: string): Promise<{ title: string; messages: { role: 'person' | 'assistant'; text: string; runId: string | null }[] }> {
  const row = await loadOwn(actor, id);
  const rows = await getDb().db.select().from(messages)
    .where(and(eq(messages.conversationId, id), inArray(messages.role, ['user', 'assistant']), eq(messages.status, 'sent')))
    .orderBy(asc(messages.createdAt));
  const answered = new Set(rows.flatMap((m) => (m.role === 'assistant' && m.text.trim() ? [m.runId] : [])));
  return {
    title: row.title,
    messages: rows.filter((m) => m.runId && answered.has(m.runId)).map((m) => {
      const skill = skillOf(m);
      // A run of an earlier skill counts for what it asked, not only for its name.
      const text = skill ? [skill.instruction, m.text].filter(Boolean).join('\n\n') : m.text;
      return { role: m.role === 'user' ? 'person' as const : 'assistant' as const, text, runId: m.runId };
    }),
  };
}

/* ─────────────────────────── A text for an editor ─────────────────────────── */

/**
 * One text, asked for in an editor (plan 2026-12-24-004, U2): a conversation
 * of kind `text` with a single turn. It passes the checks, spends the
 * credential and counts toward the limits as a message in the panel does,
 * but its run is given no tools, so all it can do is answer. Whoever asked
 * reads the answer and decides what to do with it.
 */
export interface TextTurnView {
  id: string;
  /** waiting: Claude's own limit was reached; the turn goes on when it resets, or is stopped. */
  status: 'working' | 'waiting' | 'ready' | 'failed' | 'cancelled';
  text: string;
  error: string | null;
}

/** What the turn needs at its start, kept on its message. */
interface TextTurnMeta { kind: 'text'; systemAppend: string; answerSchema?: Record<string, unknown>; end?: TextTurnEnd }

/**
 * For a turn whose answer ordi itself waits for: which hook is told how it
 * ended, and what it was about. Kept with the turn, so a restart meanwhile
 * changes nothing.
 */
export interface TextTurnEnd { hook: string; ref: string }
type TextTurnEndHook = (ref: string, turn: TextTurnView) => Promise<void>;
const endHooks = new Map<string, TextTurnEndHook>();
export function onTextTurnEnd(name: string, hook: TextTurnEndHook): void {
  endHooks.set(name, hook);
}

/** `answerSchema`: the turn's text is then JSON of that shape, or whatever the model wrote where the runtime cannot hold it to one. */
export async function startTextTurn(actor: Actor, input: { prompt: string; systemAppend: string; title: string; answerSchema?: Record<string, unknown>; end?: TextTurnEnd }): Promise<TextTurnView> {
  assertPerson(actor);
  await assertCanTurn(actor);
  const { db } = getDb();
  const id = ulid();
  const runId = await db.transaction(async (tx) => {
    await tx.insert(conversations).values({ id, ownerId: actor.userId, kind: 'text', title: input.title.slice(0, 200), titleSource: 'person' });
    const queued = await insertSubjectRun(tx, {
      subject: 'conversation', subjectId: id, agentUserId: actor.userId, prompt: input.prompt, trigger: 'message', requestedBy: actor.userId,
    });
    if (!queued) throw err.domain('The text could not be asked for. Try again.');
    await tx.insert(messages).values({
      id: ulid(), conversationId: id, role: 'user', text: input.prompt, status: 'sent', runId: queued,
      meta: { kind: 'text', systemAppend: input.systemAppend, answerSchema: input.answerSchema, end: input.end } satisfies TextTurnMeta,
    });
    return queued;
  });
  await announceQueuedRun(runId, 'message');
  return textTurn(actor, id);
}

async function loadOwnText(actor: Actor, id: string): Promise<void> {
  assertPerson(actor);
  const [row] = await getDb().db.select({ ownerId: conversations.ownerId, kind: conversations.kind }).from(conversations).where(eq(conversations.id, id));
  if (!row || row.ownerId !== actor.userId || row.kind !== 'text') throw err.notFound('Suggestion not found');
}

export async function textTurn(actor: Actor, id: string): Promise<TextTurnView> {
  await loadOwnText(actor, id);
  return readTextTurn(id);
}

/** How the turn stands, for ordi itself: a person goes through textTurn. */
export async function readTextTurn(id: string): Promise<TextTurnView> {
  const { db } = getDb();
  const [answer] = await db.select().from(messages).where(and(eq(messages.conversationId, id), eq(messages.role, 'assistant')));
  if (!answer) {
    // Its run says how it stands, and how it ended when the answer was not recorded.
    const [run] = await db.select().from(agentRuns).where(eq(agentRuns.conversationId, id)).orderBy(desc(agentRuns.createdAt)).limit(1);
    if (run && ACTIVE.includes(run.status)) return { id, status: run.status === 'waiting_quota' ? 'waiting' : 'working', text: '', error: null };
    if (run?.status === 'cancelled') return { id, status: 'cancelled', text: '', error: null };
    if (run?.status === 'succeeded' && run.summary?.trim()) return { id, status: 'ready', text: run.summary, error: null };
    return { id, status: 'failed', text: '', error: run?.error ?? 'The answer was lost' };
  }
  const status = answer.status === 'cancelled' ? 'cancelled' : answer.status === 'failed' || !answer.text.trim() ? 'failed' : 'ready';
  return { id, status, text: status === 'ready' ? answer.text : '', error: status === 'failed' ? answer.error ?? 'The answer was empty' : null };
}

export async function stopTextTurn(actor: Actor, id: string): Promise<TextTurnView> {
  await loadOwnText(actor, id);
  await stopTurn(actor, id);
  notify(actor.userId, id);
  return textTurn(actor, id);
}

/** A turn due this long and not taken up, or not heard of: no worker is there to run it. */
const UNCLAIMED_MS = 60 * 60_000;
/** …and this long since it was asked for, whatever it waits for (a provider's limit can be days away). */
const WAITED_MS = 6 * 60 * 60_000;

/** Ends a turn nobody will run, so what waits for it does not wait for ever. For ordi's own turns: a person stops theirs. */
export async function dropUnclaimedTextTurn(id: string, now = new Date()): Promise<void> {
  const { db } = getDb();
  const run = await activeRunOf(id);
  if (!run) return;
  const started = run.status === 'claimed' || run.status === 'running';
  const [person] = await db.select({ isActive: users.isActive }).from(users).where(eq(users.id, run.agentUserId));
  const since = started ? run.updatedAt : run.nextAttemptAt ?? run.createdAt;
  const nobody = now.getTime() - since.getTime() > UNCLAIMED_MS
    || (!started && (!person?.isActive || now.getTime() - run.createdAt.getTime() > WAITED_MS));
  if (!nobody) return;
  // Only as it was read: a worker may be taking it up right now. The database keeps microseconds, a date does not.
  const ended = await db.update(agentRuns).set({ status: 'cancelled' })
    .where(and(eq(agentRuns.id, run.id), eq(agentRuns.status, run.status), lt(agentRuns.updatedAt, new Date(run.updatedAt.getTime() + 1)))).returning({ id: agentRuns.id });
  if (ended.length) await finishRun(run.id, { status: 'cancelled', error: 'Nobody ran it' });
}

/* ─────────────────────────── The run's side ─────────────────────────── */

/** What the turn's runtime is told: the rules, the turn, and the conversation so far for a lost session. */
async function startTurn(run: RunRow) {
  const { db } = getDb();
  const [owner] = await db.select().from(users).where(eq(users.id, run.agentUserId));
  const [conv] = run.conversationId ? await db.select().from(conversations).where(eq(conversations.id, run.conversationId)) : [];
  if (conv?.kind === 'text') {
    const [asked] = await db.select({ meta: messages.meta }).from(messages).where(and(eq(messages.conversationId, conv.id), eq(messages.role, 'user')));
    const meta = asked?.meta as TextTurnMeta | undefined;
    return {
      prompt: run.prompt, promptIfSessionLost: run.prompt, systemAppend: meta?.systemAppend ?? '',
      titleSource: null, noTools: true, ...(meta?.answerSchema ? { answerSchema: meta.answerSchema } : {}),
    };
  }
  const name = owner?.name ?? 'the person';
  // Everything said before this turn, as ordi recorded it: the session-lost rebuild (R21).
  const earlier = conv
    ? await db.select().from(messages).where(and(
      eq(messages.conversationId, conv.id), inArray(messages.status, ['sent', 'failed']),
      sql`(${messages.runId} is null or ${messages.runId} <> ${run.id})`, sql`${messages.createdAt} < ${run.createdAt.toISOString()}::timestamptz`,
    )).orderBy(asc(messages.createdAt))
    : [];
  // ordi's own "not started" notes are for the person; the model has nothing to do with them.
  const history: AssistantHistoryEntry[] = earlier.filter((m) => (saidIn(m).trim() || messageQuote(m)) && (m.meta as { kind?: string })?.kind !== 'not_started')
    .map((m) => ({ role: m.role as AssistantHistoryEntry['role'], quote: messageQuote(m), text: skillOf(m) ? `(runs the skill ${JSON.stringify(skillOf(m)!.name)}) ${m.text}`.trim() : m.text }));
  const messenger = conv?.channel
    ? { name: messengerName(conv.channel), amounts: (await loadSettings()).messengerAmounts, answersThere: !!await turnChannel(run.id) }
    : null;
  const firstMessage = conv && !conv.title && conv.titleSource === 'auto' && !earlier.some((m) => m.role === 'assistant')
    ? (await db.select({ text: OPENING_TEXT, meta: messages.meta }).from(messages).where(and(eq(messages.conversationId, conv.id), eq(messages.role, 'user')))
      .orderBy(OPENING_ORDER, asc(messages.createdAt)).limit(1)).map(saidIn)[0] ?? null
    : null;
  return {
    prompt: run.prompt,
    promptIfSessionLost: buildAssistantTurnAfterLostSession({ personName: name, history, turn: run.prompt, newBlockId }),
    systemAppend: buildAssistantRules({ personName: name, appUrl: env.appUrl, messenger }),
    // A message that only forwards somebody's text names no conversation: the next one may.
    titleSource: firstMessage?.trim() || null,
  };
}

interface NamedSkill { id: string; name: string; by: string | null }

/**
 * The skills the turn found by name: those it followed, for its answer to say
 * so – it read them, and was not writing skills, which reads them too – and
 * those the person has not read in this version, for them to read and run.
 */
async function skillsFound(run: RunRow): Promise<{ skills?: NamedSkill[]; toConfirm?: NamedSkill[] }> {
  const { db } = getDb();
  const calls = await db.select({ name: sql<string>`${agentRunEvents.payload}->>'name'`, input: sql<string>`${agentRunEvents.payload}->>'input'` }).from(agentRunEvents)
    .where(and(eq(agentRunEvents.runId, run.id), eq(agentRunEvents.type, 'tool_use'), sql`${agentRunEvents.payload}->>'name' ~ '^mcp__ordi__(get|create|update|delete)_skill$'`));
  if (!calls.length || calls.some((c) => c.name !== 'mcp__ordi__get_skill')) return {};
  const ids = [...new Set(calls.flatMap((c) => c.input?.match(/[0-9A-HJKMNP-TV-Z]{26}/g) ?? []))];
  const rows = ids.length ? await db.select({
    id: assistantSkills.id, name: assistantSkills.name, ownerId: assistantSkills.ownerId, owner: users.name, version: assistantSkills.version, agreedTo: assistantSkillConsents.skillVersion,
  }).from(assistantSkills).innerJoin(users, eq(users.id, assistantSkills.ownerId))
    .leftJoin(assistantSkillConsents, and(eq(assistantSkillConsents.skillId, assistantSkills.id), eq(assistantSkillConsents.userId, run.agentUserId)))
    .where(and(inArray(assistantSkills.id, ids), or(eq(assistantSkills.shared, true), eq(assistantSkills.ownerId, run.agentUserId)))) : [];
  const named = (mayRun: boolean) => rows.filter((r) => (r.agreedTo === r.version) === mayRun)
    .map((r) => ({ id: r.id, name: r.name, by: r.ownerId === run.agentUserId ? null : r.owner }));
  const [followed, toConfirm] = [named(true), named(false)];
  return { ...(followed.length ? { skills: followed } : {}), ...(toConfirm.length ? { toConfirm } : {}) };
}

/** A turn ended (finishRun): its answer as a message, the session and the title kept, and the next turn queued. */
async function turnFinished(run: RunRow, extra: { title: string | null }): Promise<void> {
  if (!run.conversationId) return;
  const { db } = getDb();
  const [conv] = await db.select().from(conversations).where(eq(conversations.id, run.conversationId));
  // An agent's conversation (not the assistant's) has no row here.
  if (!conv) return;
  const [already] = await db.select({ id: messages.id }).from(messages)
    .where(and(eq(messages.runId, run.id), eq(messages.role, 'assistant')));
  if (!already) {
    const status = run.status === 'cancelled' ? 'cancelled' : run.status === 'failed' ? 'failed' : 'sent';
    const text = run.summary ?? '';
    const place = await turnPlace(run.id);
    const meta = conv.kind === 'chat' ? await skillsFound(run) : {};
    await db.transaction(async (tx) => {
      await tx.insert(messages).values({
        id: ulid(), conversationId: conv.id, role: 'assistant', text, status, runId: run.id,
        error: status === 'sent' ? null : run.error, meta,
      });
      // Asked for in a messenger, it is answered there: stored together, so a crash loses neither or both.
      if (place) await channelHooks()?.answered(tx, place.channel, { run, conversationId: conv.id, ownerId: conv.ownerId, thread: place.thread, status, text });
    });
    if (place) channelHooks()?.wake();
  }
  await db.update(conversations).set({
    sessionId: run.sessionId ?? conv.sessionId, lastMessageAt: new Date(),
    ...(extra.title && conv.titleSource === 'auto' && !conv.title ? { title: extra.title } : {}),
  }).where(eq(conversations.id, conv.id));
  if (conv.kind === 'text') await tellTextTurnEnded(conv.id);
  await queueNextTurn(conv.id, { automatic: true });
  notify(conv.ownerId, conv.id);
}

async function tellTextTurnEnded(id: string): Promise<void> {
  const [asked] = await getDb().db.select({ meta: messages.meta }).from(messages).where(and(eq(messages.conversationId, id), eq(messages.role, 'user')));
  const end = (asked?.meta as TextTurnMeta | undefined)?.end;
  if (end) await endHooks.get(end.hook)?.(end.ref, await readTextTurn(id));
}

/** R5: a decided proposal is told to the assistant as the conversation's next turn. */
async function proposalDecided(proposalId: string): Promise<void> {
  const { db } = getDb();
  const [row] = await db.select().from(agentProposals).where(eq(agentProposals.id, proposalId));
  if (!row?.conversationId) return;
  const [conv] = await db.select().from(conversations).where(eq(conversations.id, row.conversationId));
  if (!conv) return;
  // As the owner reads it: what it changes, by the names they may see.
  const view = await getProposal(await agentActor(conv.ownerId), proposalId).catch(() => null);
  if (!view || view.status === 'pending') return;
  let outcome: Parameters<typeof proposalOutcomeNotice>[0] = {
    decidedBy: view.decidedBy?.name ?? 'Someone', title: view.title, summary: view.summary, status: view.status,
    result: view.result, error: view.error, reason: view.declineReason,
  };
  // The approved call ran with the person's whole role: its answer may hold what a messenger's conversation may not read.
  if (conv.channel) {
    outcome = outcomeWithoutSecrets(outcome);
    if (!(await loadSettings()).messengerAmounts) outcome = outcomeWithoutAmounts(view.tool, outcome);
  }
  const text = proposalOutcomeNotice(outcome);
  // Decided with a button in the messenger, the assistant goes on there; decided in the app, in the app.
  const channel = row.decidedIn && row.decidedIn === conv.channel && !conv.channelDetachedAt ? row.decidedIn : null;
  const thread = channel ? await channelHooks()?.approvalThread(channel, proposalId) : null;
  await db.insert(messages).values({
    id: ulid(), conversationId: conv.id, role: 'notice', text, status: 'queued', meta: { proposalId, status: view.status, decidedIn: channel ?? 'app', ...(channel ? { channel } : {}), ...(thread ? { thread } : {}) },
  });
  await db.update(conversations).set({ lastMessageAt: new Date() }).where(eq(conversations.id, conv.id));
  await queueNextTurn(conv.id, { automatic: true });
  notify(conv.ownerId, conv.id);
}

export const assistantRunHooks: AssistantHooks = {
  profile: () => ASSISTANT_RUN_PROFILE,
  start: startTurn,
  startRefusal,
  finished: turnFinished,
  proposalDecided,
};
