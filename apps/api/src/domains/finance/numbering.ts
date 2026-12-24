/**
 * Invoice, quote and change order numbers (PRD §11.3): a pattern per document type and a
 * count that goes on for ever or starts over every year. The count is one row
 * of number_sequences per period: the year, or `all`. The pattern and the
 * reset are the same on every row of a type.
 */
import { getDb, schema, eq, desc, sql } from '@ordi/db';
import { ulid } from 'ulid';
import {
  DEFAULT_NUMBER_PATTERNS, NUMBERED_DOCUMENTS, formatDocumentNumber, numberPatternProblem,
  type NumberedDocument, type NumberReset, type NumberSequenceInput,
} from '@ordi/shared';
import type { DbOrTx } from './ledger.service';

const today = () => new Date().toISOString().slice(0, 10);
const periodKey = (reset: NumberReset) => (reset === 'year' ? today().slice(0, 4) : 'all');

interface Numbering { pattern: string; resetPeriod: NumberReset; lastValue: number }

/**
 * A stored pattern that cannot number documents gives way to the default one.
 * Older versions counted by the year whatever the reset said, so a running
 * count without a row of its own goes on from the newest year.
 */
async function numberingOf(docType: NumberedDocument, db: DbOrTx): Promise<Numbering> {
  const rows = await db.select().from(schema.numberSequences).where(eq(schema.numberSequences.docType, docType)).orderBy(desc(schema.numberSequences.periodKey));
  const stored = rows[0];
  const resetPeriod: NumberReset = stored?.resetPeriod === 'none' ? 'none' : 'year';
  const pattern = stored?.pattern ?? DEFAULT_NUMBER_PATTERNS[docType];
  const usable = !numberPatternProblem(pattern, resetPeriod);
  const numbering = usable ? { pattern, resetPeriod } : { pattern: DEFAULT_NUMBER_PATTERNS[docType], resetPeriod: 'year' as const };
  const own = rows.find((r) => r.periodKey === periodKey(numbering.resetPeriod));
  return { ...numbering, lastValue: (own ?? (numbering.resetPeriod === 'none' ? stored : undefined))?.lastValue ?? 0 };
}

async function taken(docType: NumberedDocument, number: string, db: DbOrTx): Promise<boolean> {
  const table = docType === 'invoice' ? schema.invoices : schema.quotes;
  const [row] = await db.select({ id: table.id }).from(table).where(eq(table.number, number)).limit(1);
  return !!row;
}

/** The first count from `from` on whose number no document has. */
async function firstFree(docType: NumberedDocument, pattern: string, from: number, db: DbOrTx): Promise<number> {
  let value = from;
  while (await taken(docType, formatDocumentNumber(pattern, value, today()), db)) value += 1;
  return value;
}

/**
 * The next number, atomically. In a transaction, a rolled back document gives
 * its number back. A number a document already has, from before the pattern or
 * the count was changed, is passed over.
 */
export async function nextNumber(docType: NumberedDocument, db: DbOrTx = getDb().db): Promise<string> {
  const { pattern, resetPeriod, lastValue } = await numberingOf(docType, db);
  for (;;) {
    const [seq] = await db.execute(sql`
      insert into number_sequences (id, doc_type, period_key, last_value, pattern, reset_period)
      values (${ulid()}, ${docType}, ${periodKey(resetPeriod)}, ${lastValue + 1}, ${pattern}, ${resetPeriod})
      on conflict (doc_type, period_key) do update set last_value = number_sequences.last_value + 1
      returning last_value`) as unknown as { last_value: number }[];
    const number = formatDocumentNumber(pattern, Number(seq!.last_value), today());
    if (!(await taken(docType, number, db))) return number;
  }
}

/** How each document type is numbered, and the number its next document gets. */
export async function listNumberSequences(db: DbOrTx = getDb().db) {
  return Promise.all(NUMBERED_DOCUMENTS.map(async (docType) => {
    const { pattern, resetPeriod, lastValue } = await numberingOf(docType, db);
    const nextValue = await firstFree(docType, pattern, lastValue + 1, db);
    return { docType, pattern, resetPeriod, nextValue, nextNumber: formatDocumentNumber(pattern, nextValue, today()) };
  }));
}

/** Changes how new documents are numbered; the ones there are keep their numbers. Without `nextValue` the count goes on. */
export async function updateNumberSequence(input: NumberSequenceInput) {
  const { docType, resetPeriod } = input;
  const pattern = input.pattern.trim();
  const { db } = getDb();
  return db.transaction(async (tx) => {
    await tx.select().from(schema.numberSequences).where(eq(schema.numberSequences.docType, docType)).for('update');
    const from = input.nextValue ?? (await numberingOf(docType, tx)).lastValue + 1;
    // What the settings show is what is stored: a count some document already has is passed over here.
    const lastValue = await firstFree(docType, pattern, from, tx) - 1;
    await tx.insert(schema.numberSequences)
      .values({ id: ulid(), docType, periodKey: periodKey(resetPeriod), lastValue, pattern, resetPeriod })
      .onConflictDoUpdate({ target: [schema.numberSequences.docType, schema.numberSequences.periodKey], set: { lastValue } });
    await tx.update(schema.numberSequences).set({ pattern, resetPeriod }).where(eq(schema.numberSequences.docType, docType));
    return listNumberSequences(tx);
  });
}
