import { Hono } from 'hono';
import { getDb, schema, eq, and, or, isNull, inArray, sql, desc } from '@ordi/db';
import { ulid } from 'ulid';
import { dashboardInputSchema, dashboardWidgetInputSchema } from '@ordi/shared';
import type { Actor, AppEnv } from '../../context';
import { requireAuth, currentActor } from '../../core/auth';
import { rejectReadOnlyWrites } from '../../core/rbac';
import { scopeActivityToResources, visibleActivityTypes } from '../../core/activity';
import { isIssued } from '../finance/revenue';
import { accessibleProjectIds } from '../../core/access';
import { err } from '../../lib/errors';

export function dashboardRoutes() {
  const app = new Hono<AppEnv>();
  app.use('*', requireAuth);
  // Access here is decided per record, not by guard(), so a read-only token
  // has to be refused explicitly or it writes wherever its owner can.
  app.use('*', rejectReadOnlyWrites());

  // Home dashboard (PRD §14.1): one response, widgets gated by permissions.
  app.get('/dashboard', async (c) => {
    const actor = currentActor(c);
    const { db } = getDb();
    const perms = actor.access.permissions;
    const projectIds = await accessibleProjectIds(actor);
    const out: Record<string, unknown> = {};
    const today = new Date().toISOString().slice(0, 10);

    // My tasks today / overdue – within the projects the actor can open, like
    // every other task list. An assignment into a project one cannot reach used
    // to show here and 404 on click.
    const myTasks = projectIds.length ? await db.execute(sql`
      select t.id, t.title, t.due_date, t.priority, p.key, t.number, ts.category, t.project_id
      from tasks t
      join task_assignees ta on ta.task_id = t.id and ta.user_id = ${actor.userId}
      join projects p on p.id = t.project_id
      join task_statuses ts on ts.id = t.status_id
      where t.deleted_at is null and ts.category not in ('done','canceled')
        and t.project_id in ${sql.raw('(' + projectIds.map((id) => `'${id.replace(/'/g, "''")}'`).join(',') + ')')}
      order by t.due_date nulls last limit 50`) : [];
    out.myTasks = {
      overdue: (myTasks as any[]).filter((t) => t.due_date && t.due_date < today),
      today: (myTasks as any[]).filter((t) => t.due_date === today),
      upcoming: (myTasks as any[]).filter((t) => !t.due_date || t.due_date > today),
    };

    // Finance and pipeline numbers deliberately do NOT live here: the home
    // dashboard is the same for everyone – money views belong to Finance and
    // to custom dashboards, where they are asked for, not defaulted.

    // Team events for the next two weeks: absences, holidays, birthdays.
    // Deliberately not permission-gated – who is away and whose birthday is
    // coming is workspace-public, the same call the HR calendar makes.
    const horizon = new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10);
    const leaves = await db.execute(sql`
      select lr.from_date, lr.to_date, lr.status, lt.name as leave_type,
        btrim(coalesce(e.first_name,'') || ' ' || coalesce(e.last_name,'')) as name,
        u.avatar as avatar
      from leave_requests lr
      join employees e on e.id = lr.employee_id and e.deleted_at is null
      left join users u on u.id = e.user_id
      left join leave_types lt on lt.id = lr.leave_type_id
      where lr.status in ('approved','pending') and lr.from_date <= ${horizon} and lr.to_date >= ${today}
      order by lr.from_date limit 20`);
    const holidays = await db.execute(sql`
      select date, name from holidays where date >= ${today} and date <= ${horizon} order by date limit 10`);
    const birthdays = await db.execute(sql`
      select btrim(coalesce(e.first_name,'') || ' ' || coalesce(e.last_name,'')) as name, e.birthday, u.avatar as avatar
      from employees e left join users u on u.id = e.user_id
      where e.deleted_at is null and e.status != 'terminated' and e.birthday is not null`);
    type TeamEvent = { kind: string; date: string; name: string; endDate?: string; label?: string | null; status?: string; avatar?: string | null };
    const events: TeamEvent[] = [];
    for (const l of leaves as any[]) {
      events.push({
        kind: 'absence', date: l.from_date > today ? l.from_date : today, endDate: l.to_date,
        name: l.name, label: l.leave_type, status: l.status, avatar: l.avatar ?? null,
      });
    }
    for (const h of holidays as any[]) events.push({ kind: 'holiday', date: h.date, name: h.name });
    const thisYear = Number(today.slice(0, 4));
    for (const b of birthdays as any[]) {
      const monthDay = String(b.birthday).slice(5, 10);
      for (const year of [thisYear, thisYear + 1]) {
        const date = `${year}-${monthDay}`;
        if (date >= today && date <= horizon) events.push({ kind: 'birthday', date, name: b.name, avatar: b.avatar ?? null });
      }
    }
    events.sort((a, b) => a.date.localeCompare(b.date) || a.kind.localeCompare(b.kind));
    out.teamEvents = events.slice(0, 12);

    // Recent activity, filtered by access: sensitivity (normal only unless
    // privileged), entity domain (only types the actor's permissions cover; own
    // actions always visible) and then the resource itself – the domain check
    // alone let a private project's records narrate themselves to anyone with
    // projects.read. Over-fetch, because that last pass removes rows.
    const canSensitive = perms.has('people.read_sensitive') || perms.has('people.read_compensation');
    const visibleTypes = visibleActivityTypes(perms);
    const candidates = await db.select().from(schema.activityLog)
      .where(and(
        canSensitive ? undefined : eq(schema.activityLog.sensitivity, 'normal'),
        visibleTypes === null ? undefined : or(
          eq(schema.activityLog.actorId, actor.userId),
          visibleTypes.length ? inArray(schema.activityLog.entityType, visibleTypes) : undefined,
        ),
      ))
      .orderBy(desc(schema.activityLog.createdAt)).limit(90);
    out.recentActivity = (await scopeActivityToResources(actor, candidates)).slice(0, 15);
    out.projectCount = projectIds.length;

    return c.json(out);
  });

  // ── Custom dashboards (PRD §14.1) ──
  app.get('/dashboards', async (c) => {
    const actor = currentActor(c);
    const { db } = getDb();
    const rows = await db.select().from(schema.dashboards).where(
      or(eq(schema.dashboards.ownerId, actor.userId), eq(schema.dashboards.visibility, 'workspace')),
    );
    return c.json({ data: rows });
  });

  app.post('/dashboards', async (c) => {
    const actor = currentActor(c);
    const body = dashboardInputSchema.parse(await c.req.json());
    const { db } = getDb();
    const id = ulid();
    await db.insert(schema.dashboards).values({ id, ownerId: actor.userId, name: body.name, visibility: body.visibility });
    return c.json({ id }, 201);
  });

  app.get('/dashboards/:id', async (c) => {
    const actor = currentActor(c);
    const { db } = getDb();
    const dash = await loadDashboard(actor, c.req.param('id'), 'view');
    const widgets = await db.select().from(schema.dashboardWidgets).where(eq(schema.dashboardWidgets.dashboardId, dash.id));
    return c.json({ ...dash, widgets, canEdit: dash.ownerId === actor.userId });
  });

  app.post('/dashboards/:id/widgets', async (c) => {
    const actor = currentActor(c);
    const dash = await loadDashboard(actor, c.req.param('id'), 'edit');
    const body = dashboardWidgetInputSchema.parse(await c.req.json());
    const { db } = getDb();
    const id = ulid();
    await db.insert(schema.dashboardWidgets).values({
      id, dashboardId: dash.id, widgetType: body.widgetType, source: body.source,
      config: body.config, layout: body.layout,
    });
    return c.json({ id }, 201);
  });

  app.delete('/dashboards/:id/widgets/:widgetId', async (c) => {
    const actor = currentActor(c);
    const dash = await loadDashboard(actor, c.req.param('id'), 'edit');
    const { db } = getDb();
    // Scoped to the dashboard in the path: owning one dashboard is no handle
    // on another's widgets.
    const gone = await db.delete(schema.dashboardWidgets)
      .where(and(eq(schema.dashboardWidgets.id, c.req.param('widgetId')), eq(schema.dashboardWidgets.dashboardId, dash.id)))
      .returning({ id: schema.dashboardWidgets.id });
    if (!gone.length) throw err.notFound();
    return c.json({ ok: true });
  });

  // Widget data – computed server-side with forced permission overlay (PRD §14.1).
  app.get('/dashboards/:id/widgets/:widgetId/data', async (c) => {
    const actor = currentActor(c);
    const dash = await loadDashboard(actor, c.req.param('id'), 'view');
    const { db } = getDb();
    const [widget] = await db.select().from(schema.dashboardWidgets)
      .where(and(eq(schema.dashboardWidgets.id, c.req.param('widgetId')), eq(schema.dashboardWidgets.dashboardId, dash.id)));
    if (!widget) throw err.notFound();
    const source = widget.source;
    const perms = actor.access.permissions;
    const sourcePerm: Record<string, string> = {
      invoices: 'finance.read', deals: 'deals.read', profitability: 'finance.read_costs', tasks: 'projects.read', time: 'time.read_all',
    };
    const needed = sourcePerm[source];
    if (needed && !perms.has(needed) && !(source === 'tasks')) {
      throw err.forbidden(`Widget requires ${needed}`, needed);
    }
    const cfg = widget.config as any;
    const data = await computeWidget(source, cfg, actor);
    return c.json({ data });
  });

  return app;
}

/**
 * A dashboard as the actor may use it. Seeing one follows the list: your own,
 * or one shared with the workspace; anything else is not found, so a private
 * dashboard's existence never leaks. Changing its widgets is the owner's
 * alone: sharing with the workspace shares it for reading, and there is no
 * "shared for editing" setting to say otherwise.
 */
async function loadDashboard(actor: Actor, id: string, mode: 'view' | 'edit') {
  const { db } = getDb();
  const [dash] = await db.select().from(schema.dashboards).where(eq(schema.dashboards.id, id));
  const own = !!dash && dash.ownerId === actor.userId;
  if (!dash || (!own && dash.visibility !== 'workspace')) throw err.notFound();
  if (mode === 'edit' && !own) throw err.forbidden('Only the owner can change this dashboard');
  return dash;
}

/** A person an agent does the task for: the work is counted once, for the agent. */
const BESIDE_AGENT = sql`(exists (select 1 from users u where u.id = ta.user_id and u.actor_type = 'user')
  and exists (select 1 from task_assignees tb join users b on b.id = tb.user_id where tb.task_id = ta.task_id and b.actor_type = 'agent' and b.is_active))`;

/** The widget's points. A sum of money names its `currency`, one point per key and currency: they never add up to one. */
async function computeWidget(source: string, cfg: any, actor: any): Promise<any[]> {
  const { db } = getDb();
  const metric = cfg.metric ?? 'count';
  if (source === 'tasks') {
    const projectIds = await accessibleProjectIds(actor);
    if (!projectIds.length) return [];
    const groupExpr = cfg.groupBy === 'priority' ? sql`t.priority`
      : cfg.groupBy === 'assignee' ? sql`ta.user_id`
      : sql`ts.category`;
    const value = metric === 'sum_estimate' ? sql`coalesce(sum(t.estimate),0)` : sql`count(*)::int`;
    // Joined to its assignees a task is one row per person, so only a widget
    // grouped by assignee joins them: any other counts each task once.
    if (cfg.groupBy !== 'assignee') {
      return await db.execute(sql`
        select ${groupExpr} as key, ${value} as value
        from tasks t join task_statuses ts on ts.id = t.status_id
        where t.deleted_at is null and t.project_id in (${sql.join(projectIds.map((id: string) => sql`${id}`), sql`, `)})
        group by key`) as any[];
    }
    const rows = await db.execute(sql`
      select ${groupExpr} as key, ${value} as value
      from tasks t
      join task_statuses ts on ts.id = t.status_id
      left join task_assignees ta on ta.task_id = t.id and not ${BESIDE_AGENT}
      where t.deleted_at is null and t.project_id in ${sql.raw('(' + projectIds.map((id: string) => `'${id}'`).join(',') + ')')}
      group by key`);
    return rows as any[];
  }
  if (source === 'invoices') {
    if (metric === 'sum_amount') {
      // Money counts once an invoice is issued, less its credit notes (finance/revenue.ts).
      return await db.execute(sql`
        select i.status as key, i.currency,
          sum(i.total - coalesce((select sum(cn.amount) from credit_notes cn where cn.invoice_id = i.id),0)) as value
        from invoices i where ${isIssued} group by i.status, i.currency order by i.status, i.currency`) as any[];
    }
    return await db.execute(sql`select status as key, count(*)::int as value from invoices where deleted_at is null group by status`) as any[];
  }
  if (source === 'deals') {
    if (metric === 'sum_amount') {
      return await db.execute(sql`
        select s.name as key, d.currency, coalesce(sum(d.amount),0) as value
        from deals d join deal_stages s on s.id = d.stage_id where d.deleted_at is null group by s.name, d.currency order by s.name, d.currency`) as any[];
    }
    return await db.execute(sql`
      select s.name as key, count(*)::int as value
      from deals d join deal_stages s on s.id = d.stage_id where d.deleted_at is null group by s.name`) as any[];
  }
  return [];
}
