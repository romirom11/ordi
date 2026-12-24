/**
 * What the two sales checks share: every lead and deal still being worked on
 * with its last signs of life, and the message a person can send next.
 *
 * ordi writes to no lead: a sales activity is a plan, and what was sent or
 * received is what somebody logged. So a check reads silence only where
 * nothing at all was logged, also elsewhere at the same client: a call noted
 * on the deal answers the lead's email too.
 */
import { sql } from '@ordi/db';
import { zonedInstant } from '@ordi/shared';
import type { CheckReader, DescribeContext, SuggestionLocale, ToolAction } from './check';
import { dayText, say } from './words';

export interface SalesRecord {
  kind: 'lead' | 'deal';
  id: string;
  title: string;
  /** A lead's status; a deal's stage by its name. */
  state: string;
  probability: number;
  leadScore: number;
  amount: string | null;
  currency: string | null;
  expectedClose: string | null;
  company: string;
  /** Whose it is, then who else could take it. */
  people: (string | null)[];
  ownerId: string | null;
  ownerActive: boolean;
  /** Set when the owner is gone: who a step planned now belongs to. */
  takesOver: string | null;
  /** Who replied, else the record's contact, else the client's main one. */
  contact: { id: string; firstName: string; name: string } | null;
  /** The first message, as the lead's card has it. */
  opener: string | null;
  channel: string | null;
  /** The last thing they wrote back, on this very record. */
  reply: { id: string; at: Date; loggedAt: Date; text: string; channel: string | null } | null;
  /** Something is planned here or elsewhere at the client, overdue included: the work queue has it. */
  planned: boolean;
  /** The last thing somebody did for the client: an activity done, a note, a quote. */
  lastDone: Date | null;
  /** A deal's last move to another stage, and when a lead became it. */
  moved: Date | null;
  convertedAt: Date | null;
  /** The last sign of any life, an edit of the record included. */
  lastTouch: Date;
  /** What a dismissal is about: the last thing done or said, not an edit. */
  mark: string;
}

type Raw = Record<string, any>;
const date = (v: unknown): Date | null => (v ? new Date(v as string) : null);
const latest = (...dates: (Date | null)[]): Date | null =>
  dates.reduce<Date | null>((a, b) => (b && (!a || b > a) ? b : a), null);

/** Open leads and deals of clients that are not paused or archived. */
export async function salesRecords(db: CheckReader, subjectIds?: readonly string[]): Promise<SalesRecord[]> {
  if (subjectIds && !subjectIds.length) return [];
  const only = (id: ReturnType<typeof sql>) => (subjectIds ? sql`and ${id} = any(${sql.param([...subjectIds])}::text[])` : sql``);
  // Everything is gathered once for the open records and their clients, then joined: looked up per record it takes minutes on a large workspace.
  const rows = await db.execute(sql`
    with rec as materialized (
      select 'lead' as kind, l.id, l.title, l.status as state, 0 as probability, coalesce(l.score, 0) as lead_score,
        null::numeric as amount, null::text as currency, null::text as expected_close, l.company_id, l.owner_id, l.created_by, l.created_at,
        l.contact_id, l.opener, l.suggested_channel, c.name as company, c.owner_id as company_owner_id
      from leads l join companies c on c.id = l.company_id and c.deleted_at is null and c.status not in ('paused', 'archived')
      where l.deleted_at is null and l.status not in ('converted', 'disqualified', 'no_response', 'nurture') ${only(sql`l.id`)}
      union all
      select 'deal', d.id, d.title, s.name, s.probability, 0, d.amount, d.currency, d.expected_close_date, d.company_id, d.owner_id, d.created_by, d.created_at,
        l.contact_id, l.opener, l.suggested_channel, c.name, c.owner_id
      from deals d join companies c on c.id = d.company_id and c.deleted_at is null and c.status not in ('paused', 'archived')
      join deal_stages s on s.id = d.stage_id and not s.is_won and not s.is_lost
      left join leads l on l.id = d.source_lead_id
      where d.deleted_at is null ${only(sql`d.id`)}
    ),
    client as materialized (select distinct company_id from rec),
    own as materialized (
      select a.lead_id as rec_id, a.id, a.type, a.channel, a.context, a.contact_id, a.completed_at, a.created_at
      from sales_activities a where a.lead_id in (select id from rec where kind = 'lead') and a.deleted_at is null and a.status = 'completed'
      union all
      select a.deal_id, a.id, a.type, a.channel, a.context, a.contact_id, a.completed_at, a.created_at
      from sales_activities a where a.deal_id in (select id from rec where kind = 'deal') and a.deleted_at is null and a.status = 'completed'
    ),
    reply as (select distinct on (rec_id) * from own where type = 'reply' order by rec_id, completed_at desc nulls last, id desc),
    done as (select distinct on (rec_id) rec_id, id from own where type <> 'reply' order by rec_id, completed_at desc nulls last, id),
    via as (select distinct on (rec_id) rec_id, channel from own where channel <> '' order by rec_id, completed_at desc nulls last, id),
    act as (
      select a.company_id, bool_or(a.status = 'planned') as planned, max(a.completed_at) filter (where a.status = 'completed' and a.type <> 'reply') as done_at
      from sales_activities a where a.company_id in (select company_id from client) and a.deleted_at is null group by 1
    ),
    note as (
      select x.company_id, max(x.at) as at from (
        select n.company_id, n.updated_at as at from notes n where n.deleted_at is null and n.company_id in (select company_id from client)
        union all
        select p.company_id, n.updated_at from notes n join contacts p on p.id = n.contact_id where n.deleted_at is null and p.company_id in (select company_id from client)
        union all
        select l.company_id, n.updated_at from notes n join leads l on l.id = n.lead_id where n.deleted_at is null and l.company_id in (select company_id from client)
        union all
        select d.company_id, n.updated_at from notes n join deals d on d.id = n.deal_id where n.deleted_at is null and d.company_id in (select company_id from client)
      ) x group by 1
    ),
    quote as (select q.company_id, max(q.updated_at) as at from quotes q where q.deleted_at is null and q.company_id in (select company_id from client) group by 1),
    log as (
      select rec.id as rec_id, max(e.created_at) as at,
        max(e.created_at) filter (where e.action = 'stage_changed') as moved_at,
        max(e.created_at) filter (where e.action = 'created_from_lead') as converted_at
      from rec join activity_log e on e.entity_type = rec.kind and e.entity_id = rec.id group by 1
    ),
    person as (
      select distinct on (rec.id) rec.id as rec_id, p.id, p.first_name, p.last_name
      from rec join contacts p on p.company_id = rec.company_id and p.deleted_at is null left join reply on reply.rec_id = rec.id
      where p.id = reply.contact_id or p.id = rec.contact_id or p.is_primary
      order by rec.id, (p.id = reply.contact_id) desc nulls last, (p.id = rec.contact_id) desc nulls last, p.id
    )
    select rec.*, u.is_active as owner_active,
      case when cu.is_active and cu.actor_type = 'user' then cu.id when mu.is_active and mu.actor_type = 'user' then mu.id end as takes_over,
      person.id as contact_id, person.first_name, person.last_name,
      reply.id as reply_id, reply.completed_at as reply_at, reply.created_at as reply_logged_at, reply.context as reply_text, reply.channel as reply_channel,
      act.planned, act.done_at, done.id as done_id, via.channel, note.at as note_at, quote.at as quote_at,
      log.at as log_at, log.moved_at, log.converted_at
    from rec
    left join users u on u.id = rec.owner_id
    left join users cu on cu.id = rec.company_owner_id
    left join users mu on mu.id = rec.created_by
    left join reply on reply.rec_id = rec.id
    left join done on done.rec_id = rec.id
    left join via on via.rec_id = rec.id
    left join act on act.company_id = rec.company_id
    left join note on note.company_id = rec.company_id
    left join quote on quote.company_id = rec.company_id
    left join log on log.rec_id = rec.id
    left join person on person.rec_id = rec.id
    order by rec.id`) as unknown as Raw[];

  return rows.map((r) => {
    const reply = r.reply_id
      ? { id: r.reply_id, at: new Date(r.reply_at), loggedAt: new Date(r.reply_logged_at), text: String(r.reply_text ?? ''), channel: r.reply_channel }
      : null;
    const lastDone = latest(date(r.done_at), date(r.note_at), date(r.quote_at));
    const name = [r.first_name, r.last_name].filter(Boolean).join(' ').trim();
    return {
      kind: r.kind, id: r.id, title: r.title, state: r.state, probability: Number(r.probability), leadScore: Number(r.lead_score),
      amount: r.amount, currency: r.currency, expectedClose: r.expected_close, company: r.company,
      people: [r.owner_id, r.company_owner_id, r.created_by],
      ownerId: r.owner_id, ownerActive: r.owner_active === true, takesOver: r.owner_active === true ? null : r.takes_over,
      contact: name ? { id: r.contact_id, firstName: String(r.first_name ?? '').trim(), name } : null,
      opener: r.opener, channel: r.channel || r.reply_channel || r.suggested_channel || null,
      reply, planned: r.planned === true, lastDone, moved: date(r.moved_at), convertedAt: date(r.converted_at),
      lastTouch: latest(new Date(r.created_at), date(r.log_at), lastDone, reply?.at ?? null, reply?.loggedAt ?? null)!,
      mark: [r.state, r.done_id ?? '', reply?.id ?? '', date(r.moved_at)?.toISOString() ?? ''].join(':'),
    };
  });
}

/** Only thanks and nothing else. "Ok" or "sounds good" by itself may well mean it is our turn, so it counts as a reply to act on. */
const THANKS = /^(?:(?:thanks?|thank you|thx|got it|noted|ok(?:ay)?|very|so|much|a lot|and|дякую|дякуємо|зрозуміло|прийнято|добре|гаразд|ок|окей|дуже|щиро|вам|і)(?:[^\p{L}\p{N}]+|$))+$/iu;
const THANKING = /thank|thx|got it|noted|дяку|зрозуміло|прийнято/iu;
const AUTOMATIC = /out of (?:the )?office|automatic(?:ally generated)? (?:reply|response)|auto-?reply|автоматичн\p{L}+ відповід|автовідповід|я (?:зараз )?у відпустці/iu;
const REFUSAL = /not interested|no longer interested|unsubscribe|remove me from|stop (?:writing|emailing|contacting)|не цікав|нецікав|не актуальн|неактуальн|відпишіть|не пишіть|не турбуйте/iu;

/** They said no, in so many words. A long letter that mentions it is read by a person. */
export const refused = (text: string): boolean => text.length <= 300 && !text.includes('?') && REFUSAL.test(text);

/**
 * A reply nobody owes an answer to: a thank-you, an absence notice, a refusal
 * (the lead is to be closed, not written to). Told by a few plain phrases, and
 * never where the person asks something.
 */
export function needsNoAnswer(text: string): boolean {
  const t = text.trim();
  if (AUTOMATIC.test(t)) return true;
  if (t.includes('?')) return false;
  return !/[\p{L}\p{N}]/u.test(t) || (THANKING.test(t) && THANKS.test(t)) || refused(t);
}

/**
 * The last word is theirs: they wrote, and since then nobody did, noted or
 * planned a thing. `waitsSince` is when somebody here could first have
 * answered: a reply logged late, or a lead made a deal since, starts anew.
 */
export function unanswered(r: SalesRecord): { reply: NonNullable<SalesRecord['reply']>; waitsSince: Date } | null {
  const { reply } = r;
  if (!reply || r.planned || needsNoAnswer(reply.text)) return null;
  if ((r.lastDone && r.lastDone > reply.at) || (r.moved && r.moved > reply.at)) return null;
  return { reply, waitsSince: latest(reply.at, reply.loggedAt, r.convertedAt)! };
}

/* ─────────────────────────── The message ─────────────────────────── */

/** The language of a text where it is plain to see: Cyrillic is Ukrainian here, common English words are English. */
export function languageOf(...texts: (string | null | undefined)[]): SuggestionLocale | null {
  for (const text of texts) {
    if (!text) continue;
    const cyrillic = text.match(/\p{Script=Cyrillic}/gu)?.length ?? 0;
    const latin = text.match(/\p{Script=Latin}/gu)?.length ?? 0;
    if (cyrillic > latin) return 'uk';
    if (new Set(text.toLowerCase().match(/\b(?:the|and|you|we|is|are|for|to|of|your|our|it|this|with|can|thanks|hi|hello)\b/g)).size >= 2) return 'en';
  }
  return null;
}

/** "Hi Anna," in English. Ukrainian calls a person by a form of the name code cannot build, so it greets without one. */
export function greeting(language: SuggestionLocale, firstName: string | null | undefined): string {
  if (language === 'uk') return 'Добрий день.';
  return firstName && /^[\p{Script=Latin}'’\- ]+$/u.test(firstName) ? `Hi ${firstName},` : 'Hello,';
}

const CHANNELS: Record<string, string> = {
  linkedin: 'LinkedIn', telegram: 'Telegram', instagram: 'Instagram', facebook: 'Facebook', whatsapp: 'WhatsApp', viber: 'Viber', x: 'X', slack: 'Slack',
};

/** A channel as it is written; it is free text in ordi. */
export function channelName(channel: string | null, ctx: Pick<DescribeContext, 'locale'>): string | null {
  if (!channel) return null;
  if (/^e-?mail$/i.test(channel)) return say(ctx, { en: 'email', uk: 'пошта' });
  return CHANNELS[channel.toLowerCase()] ?? channel;
}

export interface MessageFacts {
  kind: 'lead' | 'deal';
  id: string;
  channel: string | null;
  /** Whom it goes to: who replied, else the record's own contact. */
  contactId: string | null;
  /** Set when the record's owner is gone. */
  assignTo: string | null;
  /** The workspace's next working day, for who cannot write now. */
  nextDay: string;
}

const about = (f: MessageFacts, subject: string) => ({
  ...(f.kind === 'lead' ? { leadId: f.id } : { dealId: f.id }),
  ...(f.contactId ? { contactId: f.contactId } : {}),
  type: 'follow_up', subject,
  ...(f.channel ? { channel: f.channel } : {}), ...(f.assignTo ? { ownerId: f.assignTo } : {}),
});

/**
 * Writes it now: the form opens on the draft, the person finishes the line in
 * brackets, and sending the form copies the text and records it as sent. ordi
 * sends nothing, so the button says exactly that.
 */
export function writeMessage(f: MessageFacts, ctx: DescribeContext, words: { id: string; label: string; subject: string; text: string }, href: string): ToolAction {
  const fillIn = /\[([^\]]+)\]/.exec(words.text)?.[1];
  return {
    id: words.id, label: words.label, tool: 'schedule_sales_activity', editFirst: true, copyField: 'text',
    submitLabel: say(ctx, { en: 'Copy and record as sent', uk: 'Скопіювати й записати як надіслане' }),
    fields: [{ key: 'text', kind: 'long_text', label: say(ctx, { en: 'Your message', uk: 'Ваше повідомлення' }), value: words.text, ...(fillIn ? { fillIn } : {}) }],
    args: (v) => ({ ...about(f, words.subject), context: v.text, completed: true, ...(f.kind === 'lead' ? { leadStatus: 'waiting_reply' } : {}) }),
    done: (_result, v) => ({ text: say(ctx, { en: 'Recorded as sent.', uk: 'Записано як надіслане.' }), href, copy: v.text }),
  };
}

/** For who cannot write now: the step goes to the work queue, on the day they pick. */
export function planMessage(f: MessageFacts, ctx: DescribeContext, words: { label: string; subject: string; context?: string }, href: string): ToolAction {
  return {
    id: 'plan', label: words.label, tool: 'schedule_sales_activity', editFirst: true,
    fields: [{ key: 'day', kind: 'date', label: say(ctx, { en: 'Do it on', uk: 'Коли зробити' }), value: f.nextDay }],
    args: (v) => ({ ...about(f, words.subject), ...(words.context ? { context: words.context } : {}), dueAt: zonedInstant(v.day!, '18:00', ctx.timezone).toISOString() }),
    done: (_result, v) => ({ text: say(ctx, { en: `Planned for ${dayText(v.day!, ctx)}.`, uk: `Заплановано на ${dayText(v.day!, ctx)}.` }), href }),
  };
}
