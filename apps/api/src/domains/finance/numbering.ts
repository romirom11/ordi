/**
 * Invoice and quote numbers (PRD §11.3): a pattern per document type and a
 * count that goes on for ever or starts over every year. The count is one row
 * of number_sequences per period: the year, or `all`. The pattern and the
 * reset are the same on every row of a type.
 */
import { getDb, schema, eq, sql } from '@ordi/db';
import { ulid } from 'ulid';
import {
  DEFAULT_NUMBER_PATTERNS, formatDocumentNumber, numberPatternProblem,
  type NumberedDocument, type NumberReset, type NumberSequenceInput,
} from '@ordi/shared';
import type { DbOrTx } from './ledger.service';

const today = () => new Date().toISOString().slice(0, 10);
const periodKey = (reset: NumberReset) => (reset === 'year' ? today().slice(0, 4) : 'all');

interface Numbering { pattern: string; resetPeriod: NumberReset; lastValue: number }

/** A stored pattern that cannot number documents gives way to the default one. */
async function numberingOf(docType: NumberedDocument, db: DbOrTx): Promise<Numbering> {
  const rows = await db.select().from(schema.numberSequences).where(eq(schema.numberSequences.docType, docType));
  const stored = rows[0];
  const resetPeriod: NumberReset = stored?.resetPeriod === 'none' ? 'none' : 'year';
  const pattern = stored?.pattern ?? DEFAULT_NUMBER_PATTERNS[docType];
  const usable = !numberPatternProblem(pattern, resetPeriod);
  const numbering = usable ? { pattern, resetPeriod } : { pattern: DEFAULT_NUMBER_PATTERNS[docType], resetPeriod: 'year' as const };
  return { ...numbering, lastValue: rows.find((r) => r.periodKey === periodKey(numbering.resetPeriod))?.lastValue ?? 0 };
}

async function taken(docType: NumberedDocument, number: string, db: DbOrTx): Promise<boolean> {
  const table = docType === 'invoice' ? schema.invoices : schema.quotes;
  const [row] = await db.select({ id: table.id }).from(table).where(eq(table.number, number)).limit(1);
  return !!row;
}

/**
 * The next number, atomically. In a transaction, a rolled back document gives
 * its number back. A number a document already has, from before the pattern or
 * the count was changed, is passed over.
 */
export async function nextNumber(docType: NumberedDocument, db: DbOrTx = getDb().db): Promise<string> {
  const { pattern, resetPeriod } = await numberingOf(docType, db);
  for (;;) {
    const [seq] = await db.execute(sql`
      insert into number_sequences (id, doc_type, period_key, last_value, pattern, reset_period)
      values (${ulid()}, ${docType}, ${periodKey(resetPeriod)}, 1, ${pattern}, ${resetPeriod})
      on conflict (doc_type, period_key) do update set last_value = number_sequences.last_value + 1
      returning last_value`) as unknown as { last_value: number }[];
    const number = formatDocumentNumber(pattern, Number(seq!.last_value), today());
    if (!(await taken(docType, number, db))) return number;
  }
}

/** How each document type is numbered, and the number its next document gets. */
export async function listNumberSequences(db: DbOrTx = getDb().db) {
  return Promise.all((['invoice', 'quote'] as const).map(async (docType) => {
    const { pattern, resetPeriod, lastValue } = await numberingOf(docType, db);
    let nextValue = lastValue + 1;
    while (await taken(docType, formatDocumentNumber(pattern, nextValue, today()), db)) nextValue += 1;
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
    const lastValue = input.nextValue ? input.nextValue - 1 : (await numberingOf(docType, tx)).lastValue;
    await tx.insert(schema.numberSequences)
      .values({ id: ulid(), docType, periodKey: periodKey(resetPeriod), lastValue, pattern, resetPeriod })
      .onConflictDoUpdate({ target: [schema.numberSequences.docType, schema.numberSequences.periodKey], set: { lastValue } });
    await tx.update(schema.numberSequences).set({ pattern, resetPeriod }).where(eq(schema.numberSequences.docType, docType));
    return listNumberSequences(tx);
  });
}
