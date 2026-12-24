/**
 * A proposal as a message with buttons (plan 2026-12-24-006, KD8, KTD5):
 * written from the proposal and its records at the moment it is sent or
 * changed, never earlier. With it go new buttons: random ids the messenger
 * holds and ordi keeps only as hashes, each with the fingerprint of what the
 * person is shown. What a press does is in approvals.ts.
 */
import { getDb, schema, eq, and, isNull } from '@ordi/db';
import { ulid } from 'ulid';
import { env } from '../../env';
import { generateToken, sha256 } from '../../lib/crypto';
import type { DbOrTx } from '../agents/runs';
import { agentActor } from '../agents/run-service';
import { OUTCOME_UNKNOWN } from '../agents/proposals';
import { proposalDetails, type ProposalDetails } from '../agents/proposal-details';
import { loadSettings } from '../assistant/settings';
import type { Button, OutboundText } from './adapter';
import { ending, headOf, question, word, cleaner, type ApprovalHead, type ApprovalNote, type ShownIn } from './approval-words';
import { adapterOf, conversationLink, personWithAccess, type ConnectionRow, type LinkedPerson } from './store';
import { botLocale } from './words';

const { messengerMessages, messengerButtons, messengerLinks, agentProposals } = schema;
export type MessageRow = typeof messengerMessages.$inferSelect;
export type ProposalRow = typeof agentProposals.$inferSelect;

/** One turn's approvals sent as messages; the rest are left to ordi, and the person is told how many. */
export const APPROVALS_AT_ONCE = 10;
/** How long "are you sure" stands. */
const SURE_MS = 5 * 60_000;

/** How a proposal stands: its status, with what the status alone does not tell. */
export type Outcome = 'pending' | 'running' | 'approved' | 'declined' | 'expired' | 'failed' | 'unknown';

export function outcomeOf(p: Pick<ProposalRow, 'status' | 'expiresAt' | 'executedAt' | 'error'>): Outcome {
  if (p.status === 'pending') return p.expiresAt <= new Date() ? 'expired' : 'pending';
  if (p.status === 'approved') return p.executedAt ? 'approved' : 'running';
  if (p.status === 'failed') return p.error === OUTCOME_UNKNOWN ? 'unknown' : 'failed';
  return p.status as Outcome;
}

/**
 * What the message shows (messenger_messages.view). An outcome, or:
 * question, confirm – it waits for a press;
 * deciding – a press was taken and is being carried out;
 * redo – what it shows is not known: the question is to be put there again;
 * replace, replaced – a newer message asks instead of it;
 * elsewhere – it can be decided only in ordi;
 * late – a press came too late to count: the question is to be put there again;
 * changed, lapsed, interrupted, late, on a message not sent yet: why it asks again.
 */
export type ApprovalView = Outcome | 'question' | 'confirm' | 'deciding' | 'redo' | 'replace' | 'replaced' | 'elsewhere' | ApprovalNote;

/** Nothing comes after these, and what the message named is forgotten. */
const SETTLED: readonly string[] = ['approved', 'declined', 'expired', 'failed', 'replaced'] satisfies ApprovalView[];

/** The key of the first message about a proposal. One that takes its place has more behind it. */
export const approvalKey = (proposalId: string): string => `approval:${proposalId}`;

/** Writes the messages that ask, once per proposal. What they say is worked out when they are sent. */
export async function enqueueApprovals(tx: Pick<DbOrTx, 'insert'>, out: {
  connection: Pick<ConnectionRow, 'provider' | 'botId'>; chatId: string; linkId: string; conversationId: string | null; runId: string | null; proposalIds: string[]; part?: number;
}): Promise<void> {
  if (!out.proposalIds.length) return;
  await tx.insert(messengerMessages).values(out.proposalIds.map((proposalId, i) => ({
    id: ulid(), provider: out.connection.provider, botId: out.connection.botId, chatId: out.chatId, linkId: out.linkId, key: approvalKey(proposalId), kind: 'approval',
    proposalId, view: 'question', part: (out.part ?? 0) + i, conversationId: out.conversationId, runId: out.runId,
  }))).onConflictDoNothing({ target: [messengerMessages.provider, messengerMessages.chatId, messengerMessages.key] });
}

/** An approval's message with everything it speaks of, for the person it goes to. */
export interface Approval { message: MessageRow; proposal: ProposalRow; who: LinkedPerson; shown: ShownIn }

/** Null when its person may not use the assistant there now, or the proposal is gone. */
export async function loadApproval(message: MessageRow): Promise<Approval | null> {
  if (!message.proposalId || !message.linkId) return null;
  const { db } = getDb();
  const [row] = await db.select({ proposal: agentProposals, userId: messengerLinks.userId }).from(agentProposals)
    .innerJoin(messengerLinks, eq(messengerLinks.id, message.linkId)).where(eq(agentProposals.id, message.proposalId));
  const who = row ? await personWithAccess(row.userId) : null;
  if (!row || !who) return null;
  const { messengerAmounts } = await loadSettings();
  const link = message.conversationId ? conversationLink(message.conversationId) : `${env.appUrl.replace(/\/+$/, '')}/inbox`;
  return { message, proposal: row.proposal, who, shown: { locale: botLocale(who.locale), amounts: messengerAmounts, timezone: who.timezone, link, appUrl: env.appUrl } };
}

/** What the proposal would do now, as its person reads it. */
export const detailsFor = async (a: Pick<Approval, 'proposal' | 'who'>): Promise<ProposalDetails> => proposalDetails(await agentActor(a.who.userId), a.proposal);

export interface Drawn { text: OutboundText; buttons: Button[][]; view: ApprovalView; head: ApprovalHead | null; note?: ApprovalNote | null }

/** `keepOld`: another copy of the message may be there, with buttons of its own. */
async function mint(a: Approval, fingerprint: string, rows: { text: string; action: string }[][], expiresAt: Date, keepOld: boolean): Promise<Button[][]> {
  const made = rows.map((row) => row.map((b) => ({ ...b, id: generateToken(24) })));
  await getDb().db.transaction(async (tx) => {
    if (!keepOld) await dropUnused(tx, a.message.id);
    await tx.insert(messengerButtons).values(made.flat().map((b) => ({
      id: ulid(), idHash: sha256(b.id), linkId: a.message.linkId!, messageId: a.message.id, proposalId: a.proposal.id, action: b.action, fingerprint, expiresAt,
    })));
  });
  return made.map((row) => row.map(({ text, id }) => ({ text, id })));
}

/** The message shows other buttons from now on, or none. The used ones stay: a press that is repeated is known for one. */
export async function dropUnused(tx: Pick<DbOrTx, 'delete'>, messageId: string): Promise<void> {
  await tx.delete(messengerButtons).where(and(eq(messengerButtons.messageId, messageId), isNull(messengerButtons.usedAt)));
}

/** The question about what the proposal would do now (`d`), or the second one, with new buttons. */
export async function drawQuestion(a: Approval, d: ProposalDetails, opts: { sure?: boolean; note?: ApprovalNote | null; keepOld?: boolean } = {}): Promise<Drawn> {
  const adapter = adapterOf(a.message.provider);
  // Nobody decides on what they may not read; the app shows the card for what it is.
  if (d.label === null) {
    const text = word(a.shown.locale, 'hidden', { link: a.shown.link });
    return { text: adapter.compose([[{ text }]]), buttons: [], view: 'elsewhere', head: null };
  }
  const { lines, buttons } = question(a.proposal.tool, d, a.shown, { sure: !!opts.sure, note: opts.note });
  const until = opts.sure ? new Date(Math.min(Date.now() + SURE_MS, a.proposal.expiresAt.getTime())) : a.proposal.expiresAt;
  return {
    text: adapter.compose(lines), buttons: await mint(a, d.fingerprint, buttons, until, !!opts.keepOld),
    view: opts.sure ? 'confirm' : 'question', head: headOf(a.proposal.tool, d), note: opts.note,
  };
}

const NOTES: readonly ApprovalNote[] = ['changed', 'lapsed', 'interrupted', 'late'];

/** The message as it is first sent, or null when there is nothing to ask any more. */
export async function drawFirst(message: MessageRow): Promise<{ text: OutboundText; buttons: Button[][]; then: Partial<MessageRow> } | null> {
  const a = await loadApproval(message);
  if (!a) return null;
  const outcome = outcomeOf(a.proposal);
  if (outcome !== 'pending') {
    // Decided before the person was ever asked: nothing to say. Another message told them to look here, though.
    if (message.key === approvalKey(a.proposal.id)) return null;
    const ended = drawEnding(a, outcome);
    return { text: ended.text, buttons: [], then: { view: ended.view, body: ended.head, attempts: 0, nextAttemptAt: new Date() } };
  }
  const drawn = await drawQuestion(a, await detailsFor(a), { sure: message.view === 'confirm', note: NOTES.find((n) => n === message.view) ?? null, keepOld: true });
  return { text: drawn.text, buttons: drawn.buttons, then: { view: drawn.view, body: drawn.head, attempts: 0, nextAttemptAt: new Date() } };
}

/** The tools whose answer tells that the approved call did less than all of it. */
function didAll(proposal: ProposalRow): boolean {
  if (proposal.tool !== 'approve_content' || !proposal.result) return true;
  try {
    const { changed = [], refused = [] } = JSON.parse(proposal.result) as { changed?: unknown[]; refused?: unknown[] };
    return !changed.length && !refused.length;
  } catch { return true; }
}

/** How it ended, or that it is decided elsewhere: no buttons. */
export function drawEnding(a: Approval, view: Exclude<ApprovalView, 'pending' | 'question' | 'confirm' | 'deciding' | 'redo' | 'replace' | ApprovalNote>): Drawn {
  const { shown, proposal } = a;
  const head = a.message.body as ApprovalHead | null;
  const say = (key: Parameters<typeof word>[1], vars?: Record<string, string>) => word(shown.locale, key, vars);
  const inApp = !proposal.decidedIn;
  const link = head?.link ? `${shown.appUrl.replace(/\/+$/, '')}${head.link}` : shown.link;
  const text = view === 'approved' ? !didAll(proposal) ? say('partly', { link: shown.link }) : proposal.tool === 'publish_content_now' ? say('publishing', { link }) : say(inApp ? 'approvedInApp' : 'approved')
    : view === 'declined' ? say(inApp ? 'declinedInApp' : 'declined')
      : view === 'failed' ? say('failed', { error: cleaner(shown.locale, shown.amounts)(proposal.error ?? '?', 400) })
        : say(view, { link: shown.link });
  return { text: adapterOf(a.message.provider).compose(ending(head, shown, text)), buttons: [], view, head: SETTLED.includes(view) ? null : head };
}
