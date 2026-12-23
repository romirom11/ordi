/**
 * A publication goes out by the next working day and is not approved (plan
 * 2026-12-24-003). In review, it waits for whoever approves in the brand's
 * project: they read the exact text on the card and approve it there. A
 * draft waits for its writer: to review in one click when it is ready, else
 * to be opened, with what is missing said.
 *
 * A post for several accounts of which only some are ready is decided in the
 * plan: approving the ready ones here would send it out in halves.
 *
 * One card per brand and side of the desk, not one per publication: a brand
 * that posts daily to three networks is one morning's decision, not nine. A
 * post made for several accounts (sibling_of) is one post here.
 *
 * Approving goes through approve_content with each publication's version: a
 * text changed since the card was read refuses the click (`rev`), and one
 * changed in the moment after is left as it is.
 */
import { sql } from '@ordi/db';
import {
  CONTENT_ITEM_TYPES_WITH_TARGET, checkContentText, contentItemPath, type ContentItemType, type SuggestionPreview,
} from '@ordi/shared';
import { localDateKey, safeTimeZone } from '../../../lib/timezone';
import { defineCheck, type DescribeContext, type SuggestionAction } from '../check';
import { SENT_TYPES } from '../../content/delivery-state';
import { workCalendar } from '../calendar';
import { SCORE } from '../scores';
import { clip, dayText, daysSince, plural, quote, say } from '../words';

/** More texts than this are not read on a card: the plan opens instead. */
const APPROVE_AT_ONCE = 3;

/** What keeps it from going out as it is. The review route has the last word on the first five. */
type Problem =
  | { kind: 'account' | 'rubric' | 'text' | 'target' | 'returned' }
  | { kind: 'blocker' | 'banned'; what: string }
  | { kind: 'too_long'; network: string; over: number };

interface Item {
  id: string;
  version: number;
  topic: string;
  parts: string[];
  account: string;
  publishAt: string;
  /** Asked for in the note, and nothing is attached. */
  mediaNote: string | null;
  /** The channel ordi publishes it to by itself once it is approved. */
  channel: string | null;
  problems: Problem[];
}

interface Facts {
  side: 'review' | 'draft';
  brandId: string;
  brand: string;
  /** Each post with its versions for other accounts, the first to go out first. */
  posts: Item[][];
}

interface Row {
  id: string; version: number; status: string; topic: string; type: string; publish_at: string; timezone: string; updated_at: string; group_key: string;
  returned: boolean; blocker: string | null; target_url: string | null; media_note: string | null; media: number; parts: string[] | null;
  handle: string; account_archived: boolean; channel: string | null; network: string; char_limit: number | null; rubric_ok: boolean;
  brand_id: string; brand: string; banned_symbols: string[]; banned_words: string[]; never_mention: string[]; brand_by: string | null;
  project_id: string; lead_id: string | null; writer: string | null; authors: string[]; members: string[] | null;
}

function problemsOf(r: Row): Problem[] {
  const parts = (r.parts ?? []).map((body) => ({ body }));
  const out: Problem[] = [];
  if (r.returned) out.push({ kind: 'returned' });
  if (!parts.some((p) => p.body.trim())) out.push({ kind: 'text' });
  if (r.blocker?.trim()) out.push({ kind: 'blocker', what: clip(r.blocker, 80) });
  if (r.account_archived) out.push({ kind: 'account' });
  if (!r.rubric_ok) out.push({ kind: 'rubric' });
  if (CONTENT_ITEM_TYPES_WITH_TARGET.includes(r.type as ContentItemType) && !r.target_url) out.push({ kind: 'target' });
  const card = { bannedSymbols: r.banned_symbols, bannedWords: r.banned_words, neverMention: r.never_mention };
  for (const w of checkContentText(parts, { name: r.network, charLimit: r.char_limit }, card)) {
    out.push(w.kind === 'too_long' ? { kind: 'too_long', network: r.network, over: w.length! - w.limit! } : { kind: 'banned', what: w.text });
  }
  return out;
}

export const contentDueNotApproved = defineCheck<Facts>({
  kind: 'content_due_not_approved',
  modules: ['content'],
  // Without projects.read one is a guest of the brand's project: a client, whom ordi does not send to work.
  permissions: ['projects.read'],
  label: { en: 'Publication not approved in time', uk: 'Публікацію вчасно не погоджено' },
  hint: {
    en: 'A publication goes out by the next working day and is still a draft or waits for approval.',
    uk: 'Публікація виходить до кінця наступного робочого дня, а вона ще чернетка або чекає на погодження.',
  },
  events: {
    'content.submitted': (e) => [e.payload.brandId as string],
    'content.approved': (e) => [e.payload.brandId as string],
    'content.returned': (e) => [e.payload.brandId as string],
  },

  async find({ db, now, subjectIds }) {
    if (subjectIds && !subjectIds.length) return [];
    const calendar = await workCalendar(db, now);
    const window = (at: ReturnType<typeof sql>) =>
      sql`${at} > ${now.toISOString()}::timestamptz and ${at} < ${new Date(now.getTime() + 9 * 86_400_000).toISOString()}::timestamptz`;
    /** Its day where it is planned, when that is until the next working day: on a Friday the weekend and Monday too. */
    const dayDue = (r: { publish_at: string; timezone: string }): string | null => {
      const zone = safeTimeZone(r.timezone);
      const day = localDateKey(new Date(r.publish_at), zone);
      return day <= calendar.nextWorkingDay(localDateKey(now, zone)) ? day : null;
    };
    const rows = (await db.execute(sql`
      select i.id, i.version, i.status, i.topic, i.type, i.publish_at, i.timezone, i.updated_at, coalesce(i.sibling_of, i.id) as group_key,
        i.returned, i.blocker, i.target_url, i.media_note,
        (select count(*)::int from content_item_assets m where m.item_id = i.id) as media,
        (select jsonb_agg(p.body order by p.position) from content_item_parts p where p.item_id = i.id) as parts,
        a.handle, a.archived_at is not null as account_archived, ch.title as channel, n.name as network, n.char_limit,
        case when i.rubric_id is null then not exists (select 1 from content_rubrics r where r.brand_id = b.id and r.archived_at is null)
          else exists (select 1 from content_rubrics r where r.id = i.rubric_id and r.brand_id = b.id and r.archived_at is null) end as rubric_ok,
        b.id as brand_id, b.name as brand, b.banned_symbols, b.banned_words, b.never_mention, b.created_by as brand_by, p.id as project_id, p.lead_id,
        (select u.id from unnest(array[i.assignee_id, i.created_by]) with ordinality as w(id, n)
          join users u on u.id = w.id and u.is_active and u.actor_type = 'user' order by w.n limit 1) as writer,
        array_remove(array[i.assignee_id, i.created_by], null) as authors,
        (select array_agg(m.user_id order by (m.role = 'admin') desc, m.created_at, m.user_id) from project_members m
          where m.project_id = p.id and m.role in ('admin', 'member')) as members
      from content_items i
      join content_brands b on b.id = i.brand_id and b.deleted_at is null
      join projects p on p.id = b.project_id and p.deleted_at is null and p.status = 'active'
      join content_accounts a on a.id = i.account_id
      join content_networks n on n.id = a.network_id
      left join content_channels ch on ch.account_id = a.id and ch.token is not null
      where i.deleted_at is null and i.status in ('draft', 'in_review')
        and ${window(sql`i.publish_at`)}
        ${subjectIds ? sql`and b.id = any(${sql.param([...subjectIds])}::text[])` : sql``}
      order by i.publish_at, i.created_at, i.id`) as unknown as Row[])
      .filter((r) => {
        if (!dayDue(r)) return false;
        // A draft somebody touched today is being written.
        return r.status === 'in_review' || calendar.dayOf(new Date(r.updated_at)) < calendar.today;
      });

    // The last day a card speaks for, whatever state that day's publications are in: approving one of them must not look like news.
    const lastDay = new Map<string, string>();
    const brandIds = [...new Set(rows.map((r) => r.brand_id))];
    if (brandIds.length) {
      for (const r of await db.execute(sql`
        select i.brand_id, i.publish_at, i.timezone from content_items i
        where i.deleted_at is null and i.brand_id = any(${sql.param(brandIds)}::text[]) and ${window(sql`i.publish_at`)}`) as unknown as Pick<Row, 'brand_id' | 'publish_at' | 'timezone'>[]) {
        const day = dayDue(r);
        if (day && day > (lastDay.get(r.brand_id) ?? '')) lastDay.set(r.brand_id, day);
      }
    }

    const cards = new Map<string, Row[]>();
    for (const r of rows) {
      const key = r.status === 'in_review' ? `${r.brand_id}:review` : `${r.brand_id}:draft:${r.writer ?? ''}`;
      cards.set(key, [...(cards.get(key) ?? []), r]);
    }
    return [...cards].map(([key, items]) => {
      const first = items[0]!;
      const side = first.status === 'in_review' ? 'review' as const : 'draft' as const;
      const authors = new Set(items.flatMap((r) => r.authors));
      const approvers = [first.lead_id, ...(first.members ?? []), first.brand_by].filter((id): id is string => !!id);
      const posts = new Map<string, Item[]>();
      for (const r of items) {
        posts.set(r.group_key, [...(posts.get(r.group_key) ?? []), {
          id: r.id, version: r.version, topic: clip(r.topic || (r.parts ?? []).join(' '), 90), parts: r.parts ?? [], account: `${r.network} ${r.handle}`,
          publishAt: new Date(r.publish_at).toISOString(), mediaNote: r.media_note?.trim() && !r.media ? clip(r.media_note, 100) : null,
          channel: r.channel !== null && SENT_TYPES.includes(r.type) ? clip(r.channel, 60) : null, problems: problemsOf(r),
        }]);
      }
      return {
        subjectType: 'content_brand', subjectId: first.brand_id, subjectKey: key, projectId: first.project_id, projectRole: 'member' as const,
        // Another pair of eyes first; whoever wrote it when there is nobody else.
        people: side === 'draft' ? [first.writer, first.lead_id, first.brand_by]
          : [...approvers.filter((id) => !authors.has(id)), ...approvers.filter((id) => authors.has(id))],
        facts: { side, brandId: first.brand_id, brand: first.brand, posts: [...posts.values()] },
        // Another day's publications are news. What happens to one day's is not: it was looked at and decided.
        fingerprint: `${key}:${lastDay.get(first.brand_id)}`,
        score: side === 'review' ? SCORE.contentInReview : SCORE.contentDraft,
      };
    });
  },

  describe(f, ctx) {
    const items = f.posts.flat();
    const first = items[0]!;
    const ready = f.posts.map((post) => post.filter((i) => !i.problems.length)).filter((post) => post.length);
    const stuck = f.posts.filter((post) => post.some((i) => i.problems.length));
    const halves = f.posts.some((post) => post.some((i) => i.problems.length) && post.some((i) => !i.problems.length));
    const one = f.posts.length === 1;
    const plan = `/content?brand=${encodeURIComponent(f.brandId)}&mode=week&date=${dayIn(first.publishAt, ctx)}`;
    const href = one ? contentItemPath((stuck[0]?.find((i) => i.problems.length) ?? first).id) : plan;
    const n = f.posts.length;
    const lastDay = dayIn(items.reduce((a, b) => (a.publishAt > b.publishAt ? a : b)).publishAt, ctx);
    const by = lastDay === dayIn(first.publishAt, ctx) ? relativeDay(lastDay, ctx) : say(ctx, { en: `by ${dayText(lastDay, ctx)}`, uk: `до ${dayText(lastDay, ctx)}` });
    // The whole clause bends with the number, also after the day: "21 публікація виходить завтра, чекає…".
    const goOut = plural(n, ctx.locale, { en: ['post goes out', 'posts go out'], uk: ['публікація виходить', 'публікації виходять', 'публікацій виходять'] });
    const waits = plural(n, 'uk', { en: ['', ''], uk: ['чекає', 'чекають', 'чекають'] });
    const drafts = plural(n, 'uk', { en: ['', ''], uk: ['чернетка', 'чернетки', 'чернетки'] });
    const title = one
      ? (f.side === 'review'
        ? say(ctx, { en: `Goes out ${by}, waits for your approval: ${first.topic}`, uk: `Виходить ${by}, чекає на ваше погодження: ${first.topic}` })
        : say(ctx, { en: `Goes out ${by}, still a draft: ${first.topic}`, uk: `Виходить ${by}, а ще чернетка: ${first.topic}` }))
      : (f.side === 'review'
        ? say(ctx, { en: `${f.brand}: ${n} ${goOut} ${by}, waiting for your approval`, uk: `${f.brand}: ${n} ${goOut} ${by}, ${waits} на ваше погодження` })
        : say(ctx, { en: `${f.brand}: ${n} ${goOut} ${by}, still drafts`, uk: `${f.brand}: ${n} ${goOut} ${by}, а ще ${drafts}` }));

    const reasons = [{
      text: one
        ? [f.brand, first.publishAt && timeText(first.publishAt, ctx), accounts(f.posts[0]!)].filter(Boolean).join(' · ')
        : names(f.posts, ctx),
      href,
    }];
    const missing = stuck.map((post) => {
      const what = [...new Set(post.flatMap((i) => i.problems.map((p) => problemText(p, ctx))))].slice(0, 3).join(', ');
      return one ? what : `${quote(post[0]!.topic, ctx.locale)}: ${what}`;
    });
    const note = items.find((i) => i.mediaNote)?.mediaNote;
    if (missing.length) reasons.push({ text: say(ctx, { en: `To fix: ${missing.slice(0, 2).join('; ')}`, uk: `Виправити: ${missing.slice(0, 2).join('; ')}` }), href });
    else if (note) reasons.push({ text: say(ctx, { en: `No media attached, the note says: ${note}`, uk: `Медіа не додано, а в нотатці: ${note}` }), href });

    const action = actionOf(f, ready, ctx, { one: one && !halves, halves, href, plan });
    // Approving here is the last thing a person does before it is public: said before the click.
    const channels = [...new Set(ready.flat().flatMap((i) => i.channel ?? []))].map((c) => quote(c, ctx.locale)).join(', ');
    if (action.id === 'approve' && channels) {
      reasons.push({ text: say(ctx, { en: `Once approved, ordi publishes to ${channels} by itself`, uk: `Після погодження ordi публікує в ${channels} самостійно` }), href });
    }
    return { title, href, reasons, actions: [action] };
  },
});

const dayIn = (iso: string, ctx: DescribeContext): string => localDateKey(new Date(iso), ctx.timezone);

/** "today", "tomorrow", else "28 December". */
function relativeDay(day: string, ctx: DescribeContext): string {
  const away = -daysSince(day, ctx);
  if (away === 0) return say(ctx, { en: 'today', uk: 'сьогодні' });
  return away === 1 ? say(ctx, { en: 'tomorrow', uk: 'завтра' }) : dayText(day, ctx);
}

const timeText = (iso: string, ctx: DescribeContext): string =>
  `${relativeDay(dayIn(iso, ctx), ctx)}, ${new Intl.DateTimeFormat('en-GB', { timeZone: ctx.timezone, hour: '2-digit', minute: '2-digit' }).format(new Date(iso))}`;

const accounts = (post: readonly Item[]): string => [...new Set(post.map((i) => i.account))].join(', ');

/** The first ones by name: “A”, “B” and 2 more. */
function names(posts: readonly Item[][], ctx: DescribeContext): string {
  const shown = posts.slice(0, 3).map((p) => quote(clip(p[0]!.topic, 50), ctx.locale)).join(', ');
  const rest = posts.length - 3;
  return rest > 0 ? `${shown} ${say(ctx, { en: `and ${rest} more`, uk: `і ще ${rest}` })}` : shown;
}

function problemText(p: Problem, ctx: DescribeContext): string {
  switch (p.kind) {
    case 'returned': return say(ctx, { en: 'it was returned with corrections', uk: 'повернуто на доопрацювання' });
    case 'text': return say(ctx, { en: 'there is no text', uk: 'немає тексту' });
    case 'account': return say(ctx, { en: 'its account is archived', uk: 'акаунт в архіві' });
    case 'rubric': return say(ctx, { en: 'it has no rubric', uk: 'не вибрано рубрику' });
    case 'target': return say(ctx, { en: 'there is no link to the post it answers', uk: 'немає посилання на пост, на який це відповідь' });
    case 'blocker': return say(ctx, { en: `blocked: ${p.what}`, uk: `заблоковано: ${p.what}` });
    case 'banned': return say(ctx, { en: `the brand does not use “${p.what}”`, uk: `бренд не вживає «${p.what}»` });
    case 'too_long': return say(ctx, {
      en: `${p.over} ${plural(p.over, 'en', { en: ['character', 'characters'], uk: ['', '', ''] })} too long for ${p.network}`,
      uk: `на ${p.over} ${plural(p.over, 'uk', { en: ['', ''], uk: ['символ', 'символи', 'символів'] })} довше, ніж дозволяє ${p.network}`,
    });
  }
}

const textOf = (i: Item): string => i.parts.join('\n\n· · ·\n\n');

/** The exact texts: one alone as it is, several each under its account and time, the same text for several accounts once. */
function textPreview(posts: readonly Item[][], ctx: DescribeContext, one: boolean): SuggestionPreview {
  const texts = posts.flatMap((post) => {
    const same = new Map<string, Item[]>();
    for (const i of post) same.set(textOf(i), [...(same.get(textOf(i)) ?? []), i]);
    return [...same];
  });
  // With one post the card's own line names its accounts and its time.
  if (one && texts.length === 1) return { kind: 'text', text: texts[0]![0] };
  return { kind: 'text', text: texts.map(([text, items]) => `${accounts(items)} · ${timeText(items[0]!.publishAt, ctx)}\n\n${text}`).join('\n\n────────\n\n') };
}

function actionOf(f: Facts, ready: Item[][], ctx: DescribeContext, at: { one: boolean; halves: boolean; href: string; plan: string }): SuggestionAction {
  const open: SuggestionAction = at.one
    ? { id: 'open', label: say(ctx, { en: 'Open the publication', uk: 'Відкрити публікацію' }), href: at.href }
    : { id: 'open', label: say(ctx, { en: 'Open the content plan', uk: 'Відкрити контент-план' }), href: at.plan };
  if (at.halves) return open;
  const items = ready.flat();
  if (f.side === 'draft') {
    const [only] = items;
    // One post for several accounts is several reviews: that is done in the plan.
    if (!at.one || items.length !== 1 || f.posts[0]!.length !== 1) return open;
    return {
      id: 'submit', label: say(ctx, { en: 'Send to review', uk: 'Подати на перевірку' }), tool: 'submit_for_review',
      args: () => ({ id: only!.id, version: only!.version }),
      preview: () => textPreview(ready, ctx, at.one),
      done: () => ({ text: say(ctx, { en: 'Sent to review.', uk: 'Подано на перевірку.' }), href: contentItemPath(only!.id) }),
    };
  }
  if (!ready.length || ready.length > APPROVE_AT_ONCE) return open;
  return {
    id: 'approve',
    label: ready.length === 1 ? say(ctx, { en: 'Approve', uk: 'Погодити' })
      : ready.length === 2 ? say(ctx, { en: 'Approve both', uk: 'Погодити обидві' })
        : say(ctx, { en: `Approve all ${ready.length}`, uk: `Погодити всі ${ready.length}` }),
    tool: 'approve_content',
    args: () => ({ items: items.map((i) => ({ id: i.id, version: i.version })) }),
    preview: () => textPreview(ready, ctx, at.one),
    done: (result) => {
      const left = items.length - ((result?.approved as unknown[] | undefined)?.length ?? items.length);
      return {
        text: left > 0
          ? say(ctx, { en: `Not approved: ${left} of ${items.length}. Look at them in the plan.`, uk: `Не погоджено: ${left} з ${items.length}. Перегляньте їх у плані.` })
          : say(ctx, { en: 'Approved.', uk: 'Погоджено.' }),
        href: at.one ? contentItemPath(items[0]!.id) : at.plan,
      };
    },
  };
}
