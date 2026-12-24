/**
 * A brand that has been publishing has nothing for next week (plan
 * 2026-12-24-003): from Thursday, whoever runs it is offered a draft made of
 * the best free idea, dated at the brand's usual hour.
 */
import { sql } from '@ordi/db';
import { contentIdeaPath, contentItemPath, zonedInstant } from '@ordi/shared';
import { defineCheck, type SuggestionAction } from '../check';
import { weekdayOf, workCalendar } from '../calendar';
import { SCORE } from '../scores';
import { addDays, clip, dayText, plural, quote, say } from '../words';

/** Earlier in the week next week is still being planned. */
const FROM_WEEKDAY = 4;
/** Published in this many of the last weeks, this one included, and in this or the last one: later than that it has stopped. */
const WEEKS = 4;
const WEEKS_PUBLISHED = 2;

interface Facts {
  brandId: string;
  brand: string;
  /** Next week's Monday. */
  week: string;
  lastPublished: string;
  /** Written or being written, with no date. */
  undated: number;
  idea: { id: string; version: number; topic: string; priority: string } | null;
  accountId: string | null;
  account: string | null;
  /** The day and hour of the last publication, a week on. */
  day: string;
  time: string;
  timezone: string;
}

interface Row {
  id: string; name: string; project_id: string; lead_id: string | null; created_by: string | null; planner: string | null;
  days: string[]; last_at: string; undated: number; idea: Facts['idea']; account: { id: string; name: string } | null;
}

export const contentEmptyWeek = defineCheck<Facts>({
  kind: 'content_empty_week',
  modules: ['content'],
  permissions: ['projects.read'],
  label: { en: 'Empty week in the content plan', uk: 'Порожній тиждень у контент-плані' },
  events: {
    'content.submitted': (e) => [e.payload.brandId as string], 'content.approved': (e) => [e.payload.brandId as string], 'content.returned': (e) => [e.payload.brandId as string],
  },
  hint: {
    en: 'A brand that publishes regularly has nothing planned for next week. From Thursday on.',
    uk: 'Бренд, що публікується регулярно, не має нічого на наступний тиждень. Починаючи з четверга.',
  },

  async find({ db, now, subjectIds }) {
    if (subjectIds && !subjectIds.length) return [];
    const calendar = await workCalendar(db, now);
    const { today, timeZone } = calendar;
    if (weekdayOf(today) < FROM_WEEKDAY) return [];
    const monday = addDays(today, 1 - weekdayOf(today));
    const week = addDays(monday, 7);
    const at = (day: string) => zonedInstant(day, '00:00', timeZone).toISOString();
    // Counted by brand and by day, so one post for several accounts is one week's work whatever it is made of. A comment under somebody's post is not a publication of the brand's.
    const rows = await db.execute(sql`
      with done as (
        select i.brand_id, i.account_id, i.created_by, coalesce(i.published_at, i.publish_at) as at from content_items i
        where i.deleted_at is null and i.status = 'published' and i.type not in ('comment', 'reply_batch')
          and coalesce(i.published_at, i.publish_at) >= ${at(addDays(monday, -7 * (WEEKS - 1)))}::timestamptz
          and coalesce(i.published_at, i.publish_at) <= ${now.toISOString()}::timestamptz
      )
      select b.id, b.name, b.project_id, p.lead_id, b.created_by,
        (select array_agg(distinct to_char(d.at at time zone ${timeZone}, 'YYYY-MM-DD')) from done d where d.brand_id = b.id) as days,
        (select max(d.at) from done d where d.brand_id = b.id) as last_at,
        (select d.created_by from done d join users u on u.id = d.created_by and u.is_active and u.actor_type = 'user'
          where d.brand_id = b.id group by d.created_by order by count(*) desc, d.created_by limit 1) as planner,
        (select count(distinct coalesce(i.sibling_of, i.id))::int from content_items i
          where i.brand_id = b.id and i.deleted_at is null and i.publish_at is null and i.status in ('draft', 'in_review', 'approved')) as undated,
        (select jsonb_build_object('id', x.id, 'version', x.version, 'topic', x.topic, 'priority', x.priority) from content_ideas x
          where x.brand_id = b.id and x.deleted_at is null and x.status = 'new'
            and not exists (select 1 from content_rubrics cr where cr.id = x.rubric_id and cr.archived_at is not null)
          order by case x.priority when 'high' then 0 when 'medium' then 1 else 2 end, x.created_at desc, x.id desc limit 1) as idea,
        (select jsonb_build_object('id', a.id, 'name', n.name || ' ' || a.handle) from content_accounts a
          join content_networks n on n.id = a.network_id
          where a.brand_id = b.id and a.archived_at is null
          order by (select count(*) from done d where d.account_id = a.id) desc, a.position, a.id limit 1) as account
      from content_brands b
      join projects p on p.id = b.project_id and p.deleted_at is null and p.status = 'active'
      where b.deleted_at is null and b.id in (select brand_id from done)
        ${subjectIds ? sql`and b.id = any(${sql.param([...subjectIds])}::text[])` : sql``}
        and not exists (select 1 from content_items i where i.brand_id = b.id and i.deleted_at is null
          and i.publish_at >= ${at(week)}::timestamptz and i.publish_at < ${at(addDays(week, 7))}::timestamptz)
      order by b.id`) as unknown as Row[];

    return rows.flatMap((r) => {
      const weeks = new Set(r.days.map((day) => addDays(day, 1 - weekdayOf(day))));
      if (weeks.size < WEEKS_PUBLISHED || !(weeks.has(monday) || weeks.has(addDays(monday, -7)))) return [];
      const last = new Date(r.last_at);
      return [{
        subjectType: 'content_brand', subjectId: r.id, projectId: r.project_id, projectRole: 'member' as const,
        // The project's lead, else whoever has been making the brand's publications.
        people: [r.lead_id, r.planner, r.created_by],
        facts: {
          brandId: r.id, brand: r.name, week, lastPublished: last.toISOString(), undated: r.undated, idea: r.idea,
          accountId: r.account?.id ?? null, account: r.account?.name ?? null,
          day: addDays(week, weekdayOf(calendar.dayOf(last)) - 1),
          time: new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit' }).format(last), timezone: timeZone,
        },
        fingerprint: `week:${week}`,
        score: SCORE.contentEmptyWeek,
      }];
    });
  },

  describe(f, ctx) {
    const plan = `/content?brand=${encodeURIComponent(f.brandId)}&mode=week&date=${f.week}`;
    const open: SuggestionAction = f.undated
      ? { id: 'open', label: say(ctx, { en: 'Give them a date', uk: 'Призначити дати' }), href: `${plan}&undated=1` }
      : { id: 'open', label: say(ctx, { en: 'Open the content plan', uk: 'Відкрити контент-план' }), href: plan };
    // What is written comes before what is only an idea.
    const { idea } = f;
    const make: SuggestionAction | null = idea && f.accountId && !f.undated ? {
      id: 'make', label: say(ctx, { en: 'Make a draft of the idea', uk: 'Зробити чернетку з ідеї' }), tool: 'idea_to_content',
      fields: [{ key: 'day', kind: 'date', label: say(ctx, { en: 'Goes out on', uk: 'Дата виходу' }), value: f.day }],
      args: (v) => ({ id: idea.id, version: idea.version, account: f.accountId, publishAt: `${v.day}T${f.time}`, timezone: f.timezone }),
      preview: (v) => ({ kind: 'lines', lines: [{ label: idea.topic, detail: f.account!, value: `${dayText(v.day!, ctx)}, ${f.time}` }] }),
      done: (result, v) => ({
        text: say(ctx, { en: `The draft is in the plan for ${dayText(v.day!, ctx)}. Its text is yours to write.`, uk: `Чернетка в плані на ${dayText(v.day!, ctx)}. Текст за вами.` }),
        href: result?.id ? contentItemPath(String(result.id)) : plan,
      }),
    } : null;
    const waiting = f.undated
      ? say(ctx, {
        en: `${f.undated} ${plural(f.undated, 'en', { en: ['draft has', 'drafts have'], uk: ['', '', ''] })} no date yet`,
        uk: `без дати ${plural(f.undated, 'uk', { en: ['', ''], uk: ['чекає', 'чекають', 'чекають'] })} ${f.undated} ${plural(f.undated, 'uk', { en: ['', ''], uk: ['чернетка', 'чернетки', 'чернеток'] })}`,
      })
      : null;
    const reasons = [{
      text: [
        say(ctx, { en: `The last post went out on ${dayText(f.lastPublished, ctx)}`, uk: `Останній пост вийшов ${dayText(f.lastPublished, ctx)}` }), waiting,
      ].filter(Boolean).join(' · '),
      href: plan,
    }];
    if (make) {
      reasons.push({
        text: say(ctx, { en: `The best free idea: ${quote(clip(idea!.topic, 90), 'en')}`, uk: `Найважливіша вільна ідея: ${quote(clip(idea!.topic, 90), 'uk')}` }),
        href: contentIdeaPath(idea!.id),
      });
    }
    return {
      title: say(ctx, { en: `${f.brand} has nothing to publish next week`, uk: `${f.brand}: на наступний тиждень немає публікацій` }),
      href: plan, reasons, actions: [make ?? open],
    };
  },
});
