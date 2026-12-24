import { getDb, sql } from '@ordi/db';
import { ulid } from 'ulid';
import type { DbOrTx } from './ledger.service';

/** Atomic document numbering (PRD §11.3). In a transaction, a rolled back document gives its number back. */
export async function nextNumber(docType: 'invoice' | 'quote', db: DbOrTx = getDb().db): Promise<string> {
  const year = new Date().getUTCFullYear();
  const periodKey = String(year);
  const prefix = docType === 'invoice' ? 'INV' : 'QUO';
  const [seq] = await db.execute(sql`
    insert into number_sequences (id, doc_type, period_key, last_value, pattern, reset_period)
    values (${ulid()}, ${docType}, ${periodKey}, 1, ${prefix + '-{YYYY}-{seq:4}'}, 'year')
    on conflict (doc_type, period_key) do update set last_value = number_sequences.last_value + 1
    returning last_value`) as any[];
  const n = Number(seq.last_value);
  return `${prefix}-${year}-${String(n).padStart(4, '0')}`;
}
