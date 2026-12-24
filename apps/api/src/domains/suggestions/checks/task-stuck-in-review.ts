/**
 * A task stands in review and nobody says why (plan 2026-12-24-003). Its
 * reporter is offered what moves it: closing it when its pull request is
 * merged, asking the assignee in a comment, or looking at it when it is
 * theirs or an agent's to be looked at.
 */
import { sql } from '@ordi/db';
import { AGENT_RUN_ACTIVE_STATUSES, taskPath } from '@ordi/shared';
import { isReviewStatus } from '../../projects/status-names';
import { mayHave, peopleAccess, projectVisibilities } from '../access';
import { defineCheck, type SuggestionAction } from '../check';
import { workCalendar } from '../calendar';
import { SCORE } from '../scores';
import { dayText, days, daysSince, say } from '../words';

const WAIT_DAYS = 3;
/** What stands there longer than this is a column nobody uses (R14). */
const MAX_AGE_DAYS = 60;
/** "Client review": the wait is the client's, and nobody on the team can end it. */
const CLIENTS_TURN = /client|customer|клієнт|замовник/i;

type Way = 'merged' | 'ask' | 'look';

interface Facts {
  way: Way;
  taskId: string;
  projectId: string;
  ref: string;
  title: string;
  project: string;
  status: string;
  since: string;
  dueDate: string | null;
  /** The people to ask. */
  assignees: { id: string; name: string }[];
  /** Null: closing it is not ours to offer (a pull request is still open), or there is no such status. */
  done: { id: string; name: string } | null;
}

interface Row {
  id: string; number: number; title: string; due_date: string | null; project_id: string; project: string; key: string; status: string;
  reporter_id: string | null; created_by: string | null; lead_id: string | null; entered_at: string; touched_at: string | null;
  merged_at: string | null; open_pr: boolean; assignees: { id: string; name: string; person: boolean; runs: boolean }[] | null; done: { id: string; name: string } | null;
}

/** Whether the text, as the person left it, still calls them: "@Max" is not "@Max Weber", and a name taken out is not told. */
const isNamed = (text: string, name: string): boolean => {
  for (let i = text.indexOf(`@${name}`); i >= 0; i = text.indexOf(`@${name}`, i + 1)) {
    if (!/^[\p{L}\p{N}]/u.test(text.slice(i + 1 + name.length))) return true;
  }
  return false;
};

export const taskStuckInReview = defineCheck<Facts>({
  kind: 'task_stuck_in_review',
  modules: [],
  permissions: ['projects.read'],
  label: { en: 'Task stuck in review', uk: 'Задача застрягла на перевірці' },
  events: {
    'task.status_changed': (e) => [e.aggregateId], 'task.assigned': (e) => [e.aggregateId], 'task.updated': (e) => [e.aggregateId],
    'comment.created': (e) => [e.payload.taskId as string],
  },
  hint: {
    en: 'A task has been in review for 3 working days with no comment and no change.',
    uk: 'Задача 3 робочі дні на перевірці, без коментарів і змін.',
  },

  async find({ db, now, subjectIds }) {
    if (subjectIds && !subjectIds.length) return [];
    const statuses = (await db.execute(sql`
      select s.id, s.name from task_statuses s join projects p on p.id = s.project_id and p.deleted_at is null and p.status = 'active'
      where s.category = 'in_progress'`) as unknown as { id: string; name: string }[])
      .filter((s) => isReviewStatus(s.name) && !CLIENTS_TURN.test(s.name)).map((s) => s.id);
    if (!statuses.length) return [];
    const calendar = await workCalendar(db, now);
    // When it came there: its last move, by the trail or, for a bulk edit, by its event. With neither, no earlier than its last edit.
    // The tasks in review are few among all: they are picked first, and only then is anything looked up for them.
    const rows = await db.execute(sql`
      with held as materialized (
        select t.id, t.number, t.title, t.due_date, t.project_id, t.status_id, t.reporter_id, t.created_by, t.updated_at from tasks t
        where t.deleted_at is null and t.status_id = any(${sql.param(statuses)}::text[])
          ${subjectIds ? sql`and t.id = any(${sql.param([...subjectIds])}::text[])` : sql``}
          and not exists (select 1 from task_questions q where q.task_id = t.id and q.status = 'open')
          and not exists (select 1 from agent_runs r where r.task_id = t.id and r.status = any(${sql.param([...AGENT_RUN_ACTIVE_STATUSES])}::text[]))
      ),
      moved as (
        select x.id, max(x.at) as at from (
          select h.id, a.created_at as at from held h join activity_log a on a.entity_type = 'task' and a.entity_id = h.id and a.diff->'statusId'->>'to' = h.status_id
          union all
          select h.id, e.occurred_at from held h join events e on e.aggregate_type = 'task' and e.aggregate_id = h.id and e.type = 'task.status_changed'
        ) x group by 1
      ),
      said as (select c.task_id, max(c.updated_at) as at from comments c where c.task_id in (select id from held) and c.deleted_at is null group by 1),
      pr as (
        select g.task_id, max(g.updated_at) filter (where g.state = 'merged') as merged_at, bool_or(g.state = 'open') as open_pr
        from git_links g where g.task_id in (select id from held) and g.type in ('pr', 'mr') group by 1
      ),
      team as (
        select ta.task_id, jsonb_agg(jsonb_build_object('id', u.id, 'name', u.name, 'person', u.actor_type = 'user', 'runs', coalesce(ap.enabled, false)) order by u.name, u.id) as people
        from task_assignees ta join users u on u.id = ta.user_id and u.is_active left join agent_profiles ap on ap.user_id = u.id
        where ta.task_id in (select id from held) group by 1
      ),
      done as (
        select distinct on (d.project_id) d.project_id, jsonb_build_object('id', d.id, 'name', d.name) as status
        from task_statuses d where d.category = 'done' order by d.project_id, d.position, d.id
      )
      select h.id, h.number, h.title, h.due_date, h.project_id, p.name as project, p.key, s.name as status, h.reporter_id, h.created_by, p.lead_id,
        coalesce(moved.at, h.updated_at) as entered_at, said.at as touched_at, pr.merged_at, coalesce(pr.open_pr, false) as open_pr,
        team.people as assignees, done.status as done
      from held h
      join projects p on p.id = h.project_id
      join task_statuses s on s.id = h.status_id
      left join moved on moved.id = h.id
      left join said on said.task_id = h.id
      left join pr on pr.task_id = h.id
      left join team on team.task_id = h.id
      left join done on done.project_id = h.project_id
      where coalesce(moved.at, h.updated_at) > ${new Date(now.getTime() - MAX_AGE_DAYS * 86_400_000).toISOString()}::timestamptz
      order by h.id`) as unknown as Row[];

    // Asked are those who can open the task now; one who left the project would never see it.
    const access = await peopleAccess(db, rows.flatMap((r) => (r.assignees ?? []).filter((a) => a.person).map((a) => a.id)));
    const visibilities = await projectVisibilities(db, rows.map((r) => r.project_id));
    const mayOpen = (id: string, projectId: string): boolean =>
      access.has(id) && mayHave(access.get(id)!, { permissions: ['projects.read'], projectId, projectRole: 'viewer', alsoNames: [] }, visibilities);

    return rows.flatMap((r) => {
      const entered = new Date(r.entered_at);
      const touched = r.touched_at ? new Date(r.touched_at) : entered;
      // Talked about since: it moves, just not on the board.
      if (!calendar.waited(touched > entered ? touched : entered, WAIT_DAYS)) return [];
      // Merged before it came here is another round of the work: this review is of what came after.
      const merged = !!r.merged_at && !r.open_pr && new Date(r.merged_at) > entered;
      // Merged today: whoever merged it is about to close it.
      if (merged && calendar.dayOf(new Date(r.merged_at!)) >= calendar.today) return [];
      const team = r.assignees ?? [];
      const reporter = r.reporter_id ?? r.created_by;
      // An agent on the task would take the comment for an order and start working.
      const others = team.some((a) => a.id === reporter || a.runs) ? [] : team.filter((a) => a.person && mayOpen(a.id, r.project_id));
      const way: Way = merged && r.done ? 'merged' : others.length ? 'ask' : 'look';
      return [{
        subjectType: 'task', subjectId: r.id, projectId: r.project_id, projectRole: 'member' as const,
        // Never ask somebody about their own task.
        people: [reporter, r.lead_id].filter((id) => way !== 'ask' || !others.some((a) => a.id === id)),
        facts: {
          way, taskId: r.id, projectId: r.project_id, ref: `${r.key}-${r.number}`, title: r.title, project: r.project, status: r.status,
          since: entered.toISOString(), dueDate: r.due_date, assignees: others.map(({ id, name }) => ({ id, name })),
          done: r.open_pr ? null : r.done,
        },
        // Back in review, or merged meanwhile: news. Asked once is asked.
        fingerprint: `${entered.toISOString()}:${way === 'merged' ? 'merged' : 'waiting'}`,
        score: SCORE.taskStuckInReview(!!r.due_date && r.due_date < calendar.today),
      }];
    });
  },

  describe(f, ctx) {
    const href = taskPath(f.projectId, f.taskId);
    const names = f.assignees.map((a) => a.name).join(', ');
    const waits = days(daysSince(f.since, ctx), ctx.locale);
    const late = f.dueDate && f.dueDate < ctx.today ? say(ctx, { en: `was due ${dayText(f.dueDate, ctx)}`, uk: `термін був ${dayText(f.dueDate, ctx)}` }) : null;
    const since = dayText(f.since, ctx);
    const close: SuggestionAction[] = f.done ? [{
      id: 'mark_done', label: say(ctx, { en: 'Mark it done', uk: 'Позначити виконаною' }), tool: 'update_task_status',
      args: () => ({ taskId: f.taskId, statusId: f.done!.id }),
      done: () => ({ text: say(ctx, { en: `${f.ref} is in “${f.done!.name}” now.`, uk: `${f.ref} тепер у статусі «${f.done!.name}».` }), href }),
    }] : [];
    const look: SuggestionAction = { id: 'open', label: say(ctx, { en: 'Open the task', uk: 'Відкрити задачу' }), href };
    const ask: SuggestionAction = {
      id: 'ask', label: say(ctx, { en: 'Ask in a comment', uk: 'Запитати в коментарі' }), tool: 'comment_on_task',
      fields: [{
        key: 'text', kind: 'long_text', label: say(ctx, { en: 'Comment', uk: 'Коментар' }),
        value: `${f.assignees.map((a) => `@${a.name}`).join(' ')}, ${say(ctx, {
          en: `this has been in review since ${since}. What is it waiting for? If it is me, say what you need.`,
          uk: `задача на перевірці з ${since}. Чого бракує, щоб її закрити? Якщо справа за мною, напишіть, що потрібно.`,
        })}`,
      }],
      args: (v) => ({ taskId: f.taskId, text: v.text, mentionUserIds: f.assignees.filter((a) => isNamed(v.text!, a.name)).map((a) => a.id) }),
      preview: (v) => ({ kind: 'text', text: v.text! }),
      done: () => ({ text: say(ctx, { en: `Asked in ${f.ref}.`, uk: `Запитано в ${f.ref}.` }), href }),
    };
    return {
      title: f.way === 'merged'
        ? say(ctx, { en: `Merged but still in review: ${f.title}`, uk: `Код уже злито, а задача на перевірці: ${f.title}` })
        : say(ctx, { en: `In review for ${waits}: ${f.title}`, uk: `На перевірці ${waits}: ${f.title}` }),
      href,
      reasons: [{
        text: [f.ref, f.project, names, say(ctx, { en: `in “${f.status}” since ${since}`, uk: `у «${f.status}» з ${since}` }), late].filter(Boolean).join(' · '), href,
      }],
      actions: f.way === 'merged' ? close : f.way === 'ask' ? [ask] : [look, ...close],
    };
  },
});
