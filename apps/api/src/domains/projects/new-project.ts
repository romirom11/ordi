/** What a new project is proposed with, for the suggestion about a won deal and the dialog that sets its project up. */
import { sql, type Database } from '@ordi/db';

type Reader = Pick<Database, 'execute'>;

/** The type of a client's project: one that requires a client, then one that bills it, then the default. Null when there are no types. */
export async function clientProjectTypeId(db: Reader): Promise<string | null> {
  const [type] = await db.execute(sql`
    select id from project_types
    order by requires_client desc, (revenue_source = 'client_billing') desc, is_default desc, position, id limit 1`) as unknown as { id: string }[];
  return type?.id ?? null;
}

export async function projectKeysInUse(db: Reader): Promise<Set<string>> {
  return new Set((await db.execute(sql`select key from projects where deleted_at is null`) as unknown as { key: string }[]).map((r) => r.key));
}
