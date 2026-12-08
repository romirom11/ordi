import { getDb, schema, sql } from '@ordi/db';

/**
 * Whether the first-run setup wizard (PRD §20) still has to make the first
 * account: true while the users table is empty. The setup routes open and
 * lock on it, and the usage statistics wait for it (docs/telemetry.md).
 */
export async function needsSetup(): Promise<boolean> {
  const { db } = getDb();
  const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.users);
  return (row?.n ?? 0) === 0;
}
