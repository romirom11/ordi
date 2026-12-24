/**
 * A task is due on the next working day and nobody has begun (plan
 * 2026-12-24-003): its assignee starts it or moves the deadline while there
 * is still a day to say so.
 */
import { sql } from '@ordi/db';
import { AGENT_RUN_ACTIVE_STATUSES, taskPath } from '@ordi/shared';
import { isReviewStatus } from '../../projects/status-names';
import { defineCheck, type SuggestionAction } from '../check';
import { workCalendar } from '../calendar';
import { SCORE } from '../scores';
import { dayText, daysSince, say } from '../words';

/** The deadline offered instead, in working days after the old one. */
const MOVE_DAYS = 2;

interface Facts {
  taskId: string;
  projectId: string;
  ref: string;
  title: string;
  project: string;
  status: string;
  dueDate: string;
  newDate: string;
  urgent: boolean;
  /** The first status work begins in; null when the project has none. */
  start: { id: string; name: string } | null;
}

interface Row {
  id: string; number: number; title: string; due_date: string; priority: string; created_at: string; project_id: string; project: string; key: string;
  status: string; people: string[] | null; statuses: { id: string; name: string }[] | null; planned_at: string | null;
}

/** The first in-progress status that is not a review: where starting puts a task. One that says it waits or is tested is no start, and guessing at the one after it is worse. */
const NOT_A_START = /block|wait|hold|pause|qa\b|test|блок|очіку|чека|пауз|призупин|тест/i;
const startStatus = (statuses: Row['statuses']): Facts['start'] => {
  const first = statuses?.find((s) => !isReviewStatus(s.name));
  return first && !NOT_A_START.test(first.name) ? first : null;
};

export const taskDueNotStarted = defineCheck<Facts>({
  kind: 'task_due_not_started',
  modules: [],
  permissions: ['projects.read'],
  label: { en: 'Due tomorrow, not started', uk: 'Термін завтра, а не розпочато' },
  events: { 'task.status_changed': (e) => [e.aggregateId], 'task.assigned': (e) => [e.aggregateId], 'task.updated': (e) => [e.aggregateId], 'comment.created': (e) => [e.payload.taskId as string] },
  hint: {
    en: 'A task of yours is due on the next working day, and work on it has not begun.',
    uk: 'Термін вашої задачі припадає на наступний робочий день, а роботу ще не розпочато.',
  },

  async find({ db, now, subjectIds }) {
    if (subjectIds && !subjectIds.length) return [];
    const calendar = await workCalendar(db, now);
    // On a Friday, also what is due over the weekend: nobody looks before Monday.
    const until = calendar.nextWorkingDay(calendar.today);
    // Begun anywhere counts as begun: a branch, logged time, a subtask on its way. Held up by another task or by a question, it is not theirs to start.
    const rows = await db.execute(sql`
      select t.id, t.number, t.title, t.due_date, t.priority, t.created_at, t.project_id, p.name as project, p.key, s.name as status,
        (select array_agg(u.id order by u.created_at, u.id) from task_assignees ta
          join users u on u.id = ta.user_id and u.is_active and u.actor_type = 'user' where ta.task_id = t.id) as people,
        (select jsonb_agg(jsonb_build_object('id', b.id, 'name', b.name) order by b.position, b.id) from task_statuses b
          where b.project_id = t.project_id and b.category = 'in_progress') as statuses,
        greatest(
          (select max(a.created_at) from activity_log a where a.entity_type = 'task' and a.entity_id = t.id and a.diff ? 'dueDate'),
          (select max(e.occurred_at) from events e where e.aggregate_type = 'task' and e.aggregate_id = t.id and e.type = 'task.assigned')
        ) as planned_at
      from tasks t
      join projects p on p.id = t.project_id and p.deleted_at is null and p.status = 'active'
      join task_statuses s on s.id = t.status_id and s.category in ('backlog', 'todo')
      where t.deleted_at is null and t.due_date > ${calendar.today} and t.due_date <= ${until}
        and (t.start_date is null or t.start_date <= ${calendar.today})
        ${subjectIds ? sql`and t.id = any(${sql.param([...subjectIds])}::text[])` : sql``}
        and not exists (select 1 from task_relations r join tasks b on b.id = r.task_id and b.deleted_at is null
          join task_statuses bs on bs.id = b.status_id and bs.category not in ('done', 'canceled')
          where r.type = 'blocks' and r.related_task_id = t.id)
        and not exists (select 1 from tasks c join task_statuses cs on cs.id = c.status_id and cs.category in ('in_progress', 'done')
          where c.parent_id = t.id and c.deleted_at is null)
        and not exists (select 1 from task_questions q where q.task_id = t.id and q.status = 'open')
        and not exists (select 1 from agent_runs r where r.task_id = t.id and r.status = any(${sql.param([...AGENT_RUN_ACTIVE_STATUSES])}::text[]))
        and not exists (select 1 from git_links g where g.task_id = t.id)
        and not exists (select 1 from time_entries e where e.task_id = t.id)
        and not exists (select 1 from active_timers e where e.task_id = t.id)
      order by t.id`) as unknown as Row[];

    return rows.flatMap((r) => {
      // Made, given or dated today: a plan, not an oversight.
      const today = [r.created_at, r.planned_at].some((at) => at && calendar.dayOf(new Date(at)) >= calendar.today);
      if (today || !r.people?.length) return [];
      const urgent = r.priority === 'urgent' || r.priority === 'high';
      return [{
        subjectType: 'task', subjectId: r.id, projectId: r.project_id, projectRole: 'member' as const, people: r.people,
        facts: {
          taskId: r.id, projectId: r.project_id, ref: `${r.key}-${r.number}`, title: r.title, project: r.project, status: r.status, dueDate: r.due_date,
          newDate: calendar.addWorkingDays(r.due_date, MOVE_DAYS), urgent,
          start: startStatus(r.statuses),
        },
        fingerprint: `due:${r.due_date}`,
        score: SCORE.taskDueNotStarted(urgent),
      }];
    });
  },

  describe(f, ctx) {
    const href = taskPath(f.projectId, f.taskId);
    const tomorrow = daysSince(f.dueDate, ctx) === -1;
    const when = dayText(f.dueDate, ctx);
    const start: SuggestionAction[] = f.start ? [{
      id: 'start', label: say(ctx, { en: 'Start it', uk: 'Почати' }), tool: 'update_task_status',
      args: () => ({ taskId: f.taskId, statusId: f.start!.id }),
      done: () => ({ text: say(ctx, { en: `${f.ref} is in “${f.start!.name}” now.`, uk: `${f.ref} тепер у статусі «${f.start!.name}».` }), href }),
    }] : [];
    return {
      title: tomorrow
        ? say(ctx, { en: `Due tomorrow, not started: ${f.title}`, uk: `Термін завтра, а роботу не розпочато: ${f.title}` })
        : say(ctx, { en: `Due ${when}, not started: ${f.title}`, uk: `Термін ${when}, а роботу не розпочато: ${f.title}` }),
      href,
      reasons: [{
        text: [f.ref, f.project, f.status, f.urgent ? say(ctx, { en: 'high priority', uk: 'високий пріоритет' }) : null].filter(Boolean).join(' · '), href,
      }],
      actions: [...start, {
        id: 'move', label: say(ctx, { en: 'Move the deadline', uk: 'Перенести термін' }), tool: 'update_task', editFirst: true,
        fields: [{ key: 'day', kind: 'date', label: say(ctx, { en: 'New deadline', uk: 'Новий термін' }), value: f.newDate }],
        args: (v) => ({ taskId: f.taskId, dueDate: v.day }),
        done: (_r, v) => ({ text: say(ctx, { en: `${f.ref} is due ${dayText(v.day!, ctx)} now.`, uk: `Новий термін ${f.ref}: ${dayText(v.day!, ctx)}.` }), href }),
      }],
    };
  },
});
