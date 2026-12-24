/**
 * Messages with buttons, as they are shown (plan 2026-12-24-006,
 * KD8): an approval (approval-message.ts) and a suggestion
 * (suggestion-message.ts) alike. The messenger holds random ids for the
 * buttons and ordi keeps only their hashes, each with the fingerprint of what
 * the person is shown. Changing one that is already there is in edit.ts.
 */
import { getDb, schema, eq, and, isNull, sql } from '@ordi/db';
import { ulid } from 'ulid';
import { generateToken, sha256 } from '../../lib/crypto';
import type { DbOrTx } from '../agents/runs';
import type { Button, OutboundText } from './adapter';

const { messengerMessages, messengerButtons } = schema;
export type MessageRow = typeof messengerMessages.$inferSelect;
export type ButtonRow = typeof messengerButtons.$inferSelect;

export const inSeconds = (n: number) => sql`now() + make_interval(secs => ${n})`;
export const setMessage = (id: string, set: { [K in keyof typeof messengerMessages.$inferInsert]?: unknown }) =>
  getDb().db.update(messengerMessages).set(set as Partial<typeof messengerMessages.$inferInsert>).where(eq(messengerMessages.id, id));

/** What the message is to show: `view` names it, `head` is what is kept to say it again, `note` is why it asks again. */
export interface Shown<View extends string = string> { text: OutboundText; buttons: Button[][]; view: View; head: object | null; note?: string | null }

/** `keepOld`: another copy of the message may be there, with buttons of its own. */
export async function mint(
  message: MessageRow, rows: { text: string; action: string; fingerprint: string; suggestionAction?: string }[][], expiresAt: Date, keepOld: boolean,
): Promise<Button[][]> {
  const made = rows.map((row) => row.map((b) => ({ ...b, id: generateToken(24) })));
  await getDb().db.transaction(async (tx) => {
    if (!keepOld) await dropUnused(tx, message.id);
    if (!made.length) return;
    await tx.insert(messengerButtons).values(made.flat().map((b) => ({
      id: ulid(), idHash: sha256(b.id), linkId: message.linkId!, messageId: message.id, proposalId: message.proposalId, suggestionAction: b.suggestionAction ?? null,
      action: b.action, fingerprint: b.fingerprint, expiresAt,
    })));
  });
  return made.map((row) => row.map(({ text, id }) => ({ text, id })));
}

/** The message shows other buttons from now on, or none. The used ones stay: a press that is repeated is known for one. */
export async function dropUnused(tx: Pick<DbOrTx, 'delete'>, messageId: string): Promise<void> {
  await tx.delete(messengerButtons).where(and(eq(messengerButtons.messageId, messageId), isNull(messengerButtons.usedAt)));
}
