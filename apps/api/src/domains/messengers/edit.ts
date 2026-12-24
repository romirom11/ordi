/**
 * Changing a message with buttons that is already in the chat, an approval's
 * or a suggestion's (shown.ts).
 */
import { getDb, schema, eq, sql } from '@ordi/db';
import { ulid } from 'ulid';
import { enqueue } from './outbox';
import { dropUnused, inSeconds, setMessage, type MessageRow, type Shown } from './shown';
import { adapterOf, tokenOf, type ConnectionRow } from './store';

const { messengerMessages } = schema;

/** Waits after a change nobody knows went through. */
const AGAIN_SECONDS = [2, 5, 15, 60, 300, 900];

/**
 * Puts it into the message. What cannot be known to have arrived is put there
 * again by whoever follows the message. `quiet`: a message that cannot be
 * changed is not worth another one that says it.
 */
export async function show(connection: ConnectionRow, message: MessageRow, drawn: Shown, opts: { quiet?: boolean } = {}): Promise<void> {
  if (!drawn.buttons.length) await dropUnused(getDb().db, message.id);
  const result = await adapterOf(connection.provider).edit(tokenOf(connection), message.chatId, message.externalMessageId!, drawn.text, drawn.buttons);
  if (result.ok) {
    await setMessage(message.id, { view: drawn.view, body: drawn.head, attempts: 0, lastError: null, nextAttemptAt: sql`now()` });
    return;
  }
  if (result.kind === 'gone') return showInstead(connection, message, drawn, result.error, !!opts.quiet);
  const wait = result.afterSeconds ?? AGAIN_SECONDS[Math.min(message.attempts, AGAIN_SECONDS.length - 1)]!;
  // A question is asked again with new buttons; an ending is tried for as long as the message shows something else.
  await setMessage(message.id, { ...(drawn.buttons.length ? { view: 'redo' } : {}), attempts: message.attempts + 1, lastError: result.error, nextAttemptAt: inSeconds(wait) });
}

/**
 * The message is gone or cannot be changed any more: what it was to say goes
 * out as a new one, once for each thing it says, and its buttons decide
 * nothing from now on.
 */
async function showInstead(connection: ConnectionRow, message: MessageRow, drawn: Shown, error: string, quiet: boolean): Promise<void> {
  const asks = drawn.buttons.length > 0;
  await getDb().db.transaction(async (tx) => {
    await dropUnused(tx, message.id);
    if (asks && !quiet) {
      const { provider, botId, chatId, threadId, linkId, kind, proposalId, suggestionId, conversationId, runId } = message;
      await tx.insert(messengerMessages).values({
        id: ulid(), provider, botId, chatId, threadId, linkId, key: `${kind}:${proposalId ?? suggestionId}:${message.id}`, kind, proposalId, suggestionId,
        view: drawn.note ?? drawn.view, body: drawn.head, conversationId, runId,
      }).onConflictDoNothing({ target: [messengerMessages.provider, messengerMessages.chatId, messengerMessages.key] });
    } else if (!asks && !quiet && drawn.view !== 'running' && drawn.view !== 'replaced') {
      // "Working on it" is not worth a message of its own, and instead of a replaced one there is the newer.
      await enqueue(tx, {
        connection, chatId: message.chatId, thread: message.threadId, linkId: message.linkId, key: `instead:${message.id}:${drawn.view}`, kind: 'note', texts: [drawn.text],
        // That a conversation is no longer held there is no reason to keep back the line that says so.
        conversationId: drawn.view === 'elsewhere' ? null : message.conversationId, runId: message.runId,
      });
    }
    await tx.update(messengerMessages).set({ view: asks ? 'replaced' : drawn.view, body: asks ? null : drawn.head, attempts: 0, lastError: error, nextAttemptAt: sql`now()` }).where(eq(messengerMessages.id, message.id));
  });
  // Its text cannot be changed; perhaps its buttons can still be taken away.
  await adapterOf(connection.provider).dropButtons(tokenOf(connection), message.chatId, message.externalMessageId!);
}
