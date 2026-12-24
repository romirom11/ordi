/**
 * Hourly rates and the hours logged without one (PRD §10.2). An entry copies
 * its rate when it is logged, so hours from before a rate was set have none;
 * applying the rates to them is a step someone takes, and it never touches an
 * hour that is billed or already has a rate.
 */
import { getDb, sql } from '@ordi/db';
import type { Actor } from '../../context';
import { writeActivity } from '../../core/activity';
import { accessibleProjectIds } from '../../core/access';
import { hasNoRate, notInvoiced } from './billing';

const round2 = (n: number) => Math.round(n * 100) / 100;

/** The rate an hour of `te` would be logged at now: the person's own, else the project's (as snapshotHourlyRate). */
const currentRate = sql`cross join lateral (
  select pr.hourly_rate, pr.currency from project_rates pr
  where pr.project_id = te.project_id and (pr.user_id = te.user_id or pr.user_id is null)
  order by pr.user_id nulls last limit 1) r`;

/**
 * Unbilled hours with no rate, how many of them the rates set now would price,
 * and at what. No names: who worked how long is not a project admin's to see.
 */
export async function unratedHours(projectId: string) {
  const { db } = getDb();
  const where = sql`te.project_id = ${projectId} and ${hasNoRate} and ${notInvoiced}`;
  const [all] = await db.execute(sql`select coalesce(sum(te.duration_seconds), 0) as secs from time_entries te where ${where}`) as unknown as { secs: string }[];
  const priced = await db.execute(sql`
    select r.hourly_rate, r.currency, sum(te.duration_seconds) as secs from time_entries te ${currentRate}
    where ${where} group by 1, 2 order by 3 desc`) as unknown as { hourly_rate: string; currency: string; secs: string }[];
  return {
    hours: round2(Number(all?.secs ?? 0) / 3600),
    pricedHours: round2(priced.reduce((sum, r) => sum + Number(r.secs), 0) / 3600),
    rates: priced.map((r) => ({ hourlyRate: Number(r.hourly_rate), currency: r.currency })),
  };
}

/** Give those hours the rates set now. Hours nobody has a rate for stay as they are and are counted. */
export async function applyRates(actor: Actor, projectId: string): Promise<{ entries: number; hours: number; hoursStillWithoutRate: number }> {
  const { db } = getDb();
  const result = await db.transaction(async (tx) => {
    // The conditions stand outside as well: an entry billed while this waited for its lock is left alone.
    const rows = await tx.execute(sql`
      update time_entries te set hourly_rate = src.hourly_rate, rate_currency = src.currency
      from (select te.id, r.hourly_rate, r.currency from time_entries te ${currentRate}
        where te.project_id = ${projectId} and ${hasNoRate} and ${notInvoiced}) src
      where te.id = src.id and ${hasNoRate} and ${notInvoiced}
      returning te.duration_seconds`) as unknown as { duration_seconds: number }[];
    const hours = round2(rows.reduce((sum, r) => sum + Number(r.duration_seconds), 0) / 3600);
    if (rows.length) {
      await writeActivity(tx, { entityType: 'project_rate', entityId: projectId, action: 'applied', after: { projectId, entries: rows.length, hours }, actorId: actor.userId, actorType: actor.actorType });
    }
    return { entries: rows.length, hours };
  });
  return { ...result, hoursStillWithoutRate: (await unratedHours(projectId)).hours };
}

/**
 * Client projects with no rate at all, among those the actor can open. A
 * finished project is only worth naming while it has hours to price.
 */
export async function projectsWithoutRate(actor: Actor) {
  const ids = await accessibleProjectIds(actor);
  if (!ids.length) return [];
  const { db } = getDb();
  const rows = await db.execute(sql`
    select p.id, p.key, p.name, c.id as company_id, c.name as company_name, coalesce(h.secs, 0) as secs
    from projects p
    join project_types pt on pt.id = p.project_type_id and pt.revenue_source = 'client_billing'
    join companies c on c.id = p.company_id
    left join lateral (select sum(te.duration_seconds) as secs from time_entries te
      where te.project_id = p.id and ${hasNoRate} and ${notInvoiced}) h on true
    where p.deleted_at is null and p.id in (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})
      and not exists (select 1 from project_rates pr where pr.project_id = p.id)
      and (p.status in ('active', 'paused') or h.secs > 0)
    order by h.secs desc nulls last, p.name`) as unknown as { id: string; key: string; name: string; company_id: string; company_name: string; secs: string }[];
  return rows.map((r) => ({
    projectId: r.id, projectKey: r.key, projectName: r.name, companyId: r.company_id, companyName: r.company_name,
    /** Hours already logged there that no invoice can price yet. */
    unratedHours: round2(Number(r.secs) / 3600),
  }));
}
