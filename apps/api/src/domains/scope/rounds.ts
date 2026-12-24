/**
 * Rounds of revisions (R21). A person says that a request is one; which round
 * it is and whether it goes beyond the number agreed is worked out here,
 * whenever it is read, so taking one back or agreeing on another number puts
 * the others right.
 */
import { sql, type SQL } from '@ordi/db';

/** `r`: how the statement calls client_requests. A round declined is one the client did not get. */
function roundOf(r: SQL): SQL<number> {
  return sql<number>`(select 1 + count(*)::int from client_requests o where o.project_id = ${r}.project_id and o.is_revision and o.status <> 'declined' and (o.checked_at, o.id) < (${r}.checked_at, ${r}.id))`;
}

/** What a request is and what becomes of it, as everybody reads it. */
export function standing(r: SQL) {
  const round = roundOf(r);
  const beyond = sql`coalesce(${round} > (select s.revisions from scopes s where s.project_id = ${r}.project_id), false)`;
  return {
    round: sql<number | null>`case when ${r}.is_revision then ${round} end`,
    verdict: sql<string | null>`case when ${r}.is_revision then case when ${beyond} then 'outside' else 'inside' end else ${r}.verdict end`,
    // Within the number it will be done, with nothing left to decide.
    status: sql<string>`case when ${r}.is_revision and ${r}.status = 'open' and not ${beyond} then 'accepted' else ${r}.status end`,
  };
}
