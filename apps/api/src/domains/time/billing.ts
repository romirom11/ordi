/** SQL about billing hours, for a query that calls time_entries `te`. */
import { sql } from '@ordi/db';
import { hasLiveInvoice } from '../finance/live-invoice';

/**
 * The currency of a time entry's hourly rate: the one its rate was
 * agreed in, else (an entry with no rate, or from before the currency was
 * kept) its client's, else the workspace's. Rates in different currencies are
 * never added together: group by this.
 */
export const entryCurrency = sql`coalesce(
  te.rate_currency,
  (select co.default_currency from projects pc join companies co on co.id = pc.company_id where pc.id = te.project_id),
  (select ws.default_currency from workspace_settings ws limit 1),
  'USD')`;

/**
 * Hours logged when nobody had set a rate. A rate of 0 that someone did set
 * keeps its currency on the entry: those hours are free on purpose.
 */
export const hasNoRate = sql`(te.hourly_rate = 0 and te.rate_currency is null)`;

/**
 * The tasks an accepted change order brought, with their subtasks, when it has
 * a price of its own: that price pays for their hours, in a project billed by
 * the hour too. One accepted at 0 leaves them to be billed. One deleted after
 * it was invoiced still pays for them, for as long as that invoice stands.
 */
const pricedByChange = sql`(with recursive priced as (
    select cot.task_id as id from change_order_tasks cot join quotes cq on cq.id = cot.quote_id
    where cq.status = 'accepted' and cq.total > 0 and (cq.deleted_at is null or ${hasLiveInvoice('cq')})
    union select st.id from tasks st join priced on st.parent_id = priced.id)
  select id from priced)`;

/** Billable hours on no invoice, in a live project of a client whose type bills one. Hours on an internal project are nobody's unbilled work. */
export const notInvoiced = sql`(te.billable = true and te.invoice_item_id is null and exists (
  select 1 from projects pb join project_types ptb on ptb.id = pb.project_type_id
  where pb.id = te.project_id and pb.deleted_at is null and pb.company_id is not null and ptb.revenue_source = 'client_billing'))`;

/** Hours an invoice could still take: those of notInvoiced that no change order pays for. */
export const isUnbilled = sql`(${notInvoiced} and te.task_id not in ${pricedByChange})`;
