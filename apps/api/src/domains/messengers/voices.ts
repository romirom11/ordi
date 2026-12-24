/**
 * Voice messages (plan 2026-12-24-006, R18). A recording waits in the inbox
 * like any message, and the chat behind it waits with it, so what was written
 * after it is not answered first. Fetching and transcribing take their time
 * outside the transaction that handles the chat (inbox.ts): nobody else's
 * chat, and no lease, waits for them.
 *
 * One process listens to a message at a time: it claims it for a while, and
 * what it heard is written only under that claim. One that dies leaves the
 * message as it was, and after a while another listens again. The words are
 * then handled like written ones, once. The sound is held in memory only.
 */
import { getDb, schema, eq, and, isNull, sql } from '@ordi/db';
import { ASSISTANT_MESSAGE_MAX, DICTATION_MAX_BYTES, DICTATION_MAX_SECONDS, MESSENGER_NAMES, TRANSCRIPTION_REASONS, type MessengerProvider, type TranscriptionReason } from '@ordi/shared';
import { logger } from '../../lib/logger';
import { ApiException } from '../../lib/errors';
import { env } from '../../env';
import type { DbOrTx } from '../agents/runs';
import { agentActor } from '../agents/run-service';
import { isRecordingType, transcribe } from '../assistant/transcription';
import type { Heard, InboundMessage, Line, OutboundText, Recording } from './adapter';
import { adapterOf, errorKind, personWithAccess, tokenOf, wakeMessengers, type ConnectionRow, type LinkedPerson } from './store';
import { botLocale, say, type BotLocale } from './words';

const { messengerUpdates, messengerLinks } = schema;

/** Longer than fetching and transcribing may take together: 15 s to ask for the file, 30 to read it, 60 for the provider. */
const CLAIM_SECONDS = 150;
/** A message whose listener keeps dying is given up. */
export const MOST_TRIES = 3;
/** Recordings a process holds in memory at once, each up to 10 MB. */
const AT_ONCE = 4;

/** What a listener needs, read when it claimed the message. */
export interface Hearing { connection: ConnectionRow; updateId: string; claim: Date; linkId: string; chatId: string; thread: string | null; userId: string; locale: BotLocale; recording: Recording; destination: string }

const underWay = new Map<string, { claim: Date; stop: AbortController; work: Promise<void> }>();

/** Places kept for messages whose claim has not committed yet: many chats are handled at once. */
let kept = 0;
/** Keeps a place among those listened to at once; false when there is none. */
export function keepRoom(): boolean {
  if (underWay.size + kept >= AT_ONCE) return false;
  kept += 1;
  return true;
}
export function leaveRoom(): void { kept -= 1; }

const claimed = (id: string, claim: Date) => and(eq(messengerUpdates.id, id), isNull(messengerUpdates.handledAt), eq(messengerUpdates.hearingUntil, claim));

/** Takes the message for this process, in the transaction that decided it should be listened to. */
export async function claimHearing(tx: Pick<DbOrTx, 'update'>, id: string): Promise<Date> {
  // Whole milliseconds, as a Date holds: it is compared later.
  const [row] = await tx.update(messengerUpdates)
    .set({ attempts: sql`${messengerUpdates.attempts} + 1`, hearingUntil: sql`date_trunc('milliseconds', clock_timestamp() + make_interval(secs => ${CLAIM_SECONDS}))` })
    .where(eq(messengerUpdates.id, id)).returning({ claim: messengerUpdates.hearingUntil });
  return row!.claim!;
}

/** Starts listening, once the claim has committed. Nobody waits for it: the worker is woken when it is done. */
export function startHearing(hearing: Hearing): void {
  const stop = new AbortController();
  const work = hear(hearing, stop.signal).catch((e: unknown) => {
    // Still claimed: another try follows when the claim runs out.
    logger.error(errorKind(e), 'messenger voice message not heard');
  }).finally(() => { underWay.delete(hearing.updateId); wakeMessengers(); });
  underWay.set(hearing.updateId, { claim: hearing.claim, stop, work });
}

/** Ends the download at once, if this process is at it. What was sent to the service already cannot be taken back. */
export function stopHearing(updateId: string): void { underWay.get(updateId)?.stop.abort(); }

const UNWANTED = Symbol('unwanted');
/**
 * Asked right before the recording leaves: fetching it took a while, and
 * meanwhile the person may have stopped it, unlinked the account or lost their
 * access, or another process listens to it now.
 */
async function stillWanted({ updateId, claim, linkId, chatId, userId }: Hearing): Promise<void> {
  const { db } = getDb();
  const [[mine], [link], who] = await Promise.all([
    db.select({ id: messengerUpdates.id }).from(messengerUpdates).where(claimed(updateId, claim)),
    db.select({ id: messengerLinks.id }).from(messengerLinks).where(and(eq(messengerLinks.id, linkId), eq(messengerLinks.chatId, chatId))),
    personWithAccess(userId),
  ]);
  if (!mine || !link || !who) throw UNWANTED;
}

async function hear(hearing: Hearing, stopped: AbortSignal): Promise<void> {
  const { connection, updateId, claim, chatId, thread, userId, locale, recording, destination } = hearing;
  const adapter = adapterOf(connection.provider);
  const token = tokenOf(connection);
  void adapter.typing(token, chatId, { thread, locale });
  const file = await adapter.fetchFile(token, recording.file, DICTATION_MAX_BYTES, stopped);
  if (stopped.aborted) return;
  let heard: Heard;
  if (!file.ok) heard = { failed: file.kind === 'too_large' ? 'too_large' : 'not_fetched' };
  else {
    try {
      const { text } = await transcribe({ actor: await agentActor(userId), bytes: file.bytes, mime: recording.mime, destination, confirm: () => stillWanted(hearing) });
      heard = { text: storable(text).slice(0, ASSISTANT_MESSAGE_MAX) };
    } catch (e) {
      // Left as it is: the next look at the chat finds what became of it.
      if (e === UNWANTED) return release(updateId, claim);
      const reason = e instanceof ApiException ? (e.details as { reason?: TranscriptionReason } | undefined)?.reason : undefined;
      if (!reason || !TRANSCRIPTION_REASONS.includes(reason)) throw e;
      heard = { failed: reason };
    }
  }
  const { db } = getDb();
  // The workspace changed the service meanwhile, so nothing was sent: the person is told of the new one first.
  if ('failed' in heard && heard.failed === 'destination_changed') {
    return release(updateId, claim);
  }
  await db.update(messengerUpdates).set({ hearingUntil: null, body: sql`jsonb_set(${messengerUpdates.body}, '{heard}', ${JSON.stringify(heard)}::jsonb)` }).where(claimed(updateId, claim));
}

/** Gives the message back unheard, if this process still has it. */
async function release(id: string, claim: Date): Promise<void> {
  await getDb().db.update(messengerUpdates).set({ hearingUntil: null }).where(claimed(id, claim));
}

/** Without what Postgres refuses in jsonb: NUL, and halves of a character. */
const storable = (text: string): string => text.replace(/\0|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');

/** Resolves once nothing is being listened to. */
export async function voicesHeard(): Promise<void> {
  while (underWay.size) await Promise.allSettled([...underWay.values()].map((h) => h.work));
}

/** Gives back what a stopping process still listens to, so another starts at once; what it hears late is not written. */
export async function releaseHearings(): Promise<void> {
  for (const [id, { claim, stop }] of [...underWay]) {
    stop.abort();
    await release(id, claim);
  }
}

/* ── What is said about it ── */

/** Why it is not listened to at all, from what the messenger announced of it; null when it is worth trying. */
export function unheardOf(recording: Recording | undefined): 'too_large' | 'bad_type' | null {
  if (!recording || !isRecordingType(recording.mime)) return 'bad_type';
  return recording.seconds > DICTATION_MAX_SECONDS || (recording.bytes ?? 0) > DICTATION_MAX_BYTES ? 'too_large' : null;
}

/** Why there are no words, for the person. */
export function whyNot(who: LinkedPerson, provider: string, reason: TranscriptionReason | 'not_fetched'): string {
  const locale = botLocale(who.locale);
  switch (reason) {
    case 'voice_off': return who.managesAgents ? say(locale, 'voiceOffManager', { link: `${env.appUrl.replace(/\/+$/, '')}/settings/agents` }) : say(locale, 'voiceOff');
    case 'too_large': return say(locale, 'voiceTooLong');
    case 'bad_type': return say(locale, 'voiceBadType');
    case 'hourly_limit': return say(locale, 'voiceLimit');
    case 'not_fetched': return say(locale, 'voiceNotFetched', { name: MESSENGER_NAMES[provider as MessengerProvider] });
    case 'provider_unreachable': case 'provider_timeout': case 'provider_limit': case 'destination_changed': return say(locale, 'voiceDown');
    case 'provider_key': case 'provider_model': case 'provider_refused': return say(locale, 'voiceRefused');
  }
}

/** Under a messenger's limit with the words around it. */
const SHOWN_CHARS = 3500;

/** What was heard, shown back before it is answered. */
export function heardBack(provider: string, locale: BotLocale, text: string): OutboundText[] {
  const parts: Line[][] = [];
  for (let rest = text; rest;) {
    let end = rest.length;
    if (end > SHOWN_CHARS) {
      const space = rest.lastIndexOf(' ', SHOWN_CHARS);
      end = space > SHOWN_CHARS / 2 ? space + 1 : /[\uD800-\uDBFF]/.test(rest[SHOWN_CHARS - 1]!) ? SHOWN_CHARS - 1 : SHOWN_CHARS;
    }
    // Lines of its own would read as ordi's.
    parts.push([[...(parts.length ? [] : [{ text: say(locale, 'heard') }]), { text: rest.slice(0, end).replace(/\s+/g, ' ').trim(), italic: true }]]);
    rest = rest.slice(end);
  }
  return parts.map((lines) => adapterOf(provider).compose(lines));
}

/** The words of a message as the assistant gets them: the person's own, and what is somebody else's beside them. */
export function wordsOf(m: InboundMessage): { text: string; quote: { how: 'forwarded' | 'quoted'; text: string; from: string | null } | null } {
  const heard = m.heard && 'text' in m.heard ? m.heard.text : '';
  const all = [m.text, heard].filter((s) => s.trim()).join('\n');
  if (m.forwardedFrom) return { text: '', quote: { how: 'forwarded', text: all, from: m.forwardedFrom.name } };
  // A sound file holds whoever spoke in it: a call, a client's message. Its caption is the person's.
  if (heard && m.recording && !m.recording.spoken) return { text: m.text, quote: { how: 'forwarded', text: heard, from: null } };
  return { text: all, quote: m.quoted ? { how: 'quoted', text: m.quoted.text, from: m.quoted.from } : null };
}
