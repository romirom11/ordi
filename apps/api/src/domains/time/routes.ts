import { Hono } from 'hono';
import type { MiddlewareHandler } from 'hono';
import {
  timeEntryInputSchema, timeEntryUpdateSchema, timerStartSchema,
  projectRateInputSchema, applyRatesSchema, timeReportQuerySchema, type Permission,
} from '@ordi/shared';
import type { AppEnv, Actor } from '../../context';
import { requireAuth, currentActor } from '../../core/auth';
import { guard, hasPerm, isMutatingMethod, isWritePermission } from '../../core/rbac';
import { accessibleProjectIds, assertProject } from '../../core/access';
import { err } from '../../lib/errors';
import { page } from '../../lib/http';
import * as svc from './service';
import * as rates from './rates';

/** Passes when the actor holds ANY of the given permissions (PRD §4.5). */
function guardAny(...perms: Permission[]): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const actor = currentActor(c);
    const held = perms.filter((p) => actor.access.permissions.has(p));
    if (held.length === 0) throw err.forbidden(`Missing permission ${perms.join(' or ')}`, perms[0]);
    if (actor.readOnly && (isMutatingMethod(c.req.method) || held.every(isWritePermission))) throw err.forbidden('Read-only token', held[0]);
    await next();
  };
}

/** Passes when the actor holds `perm` OR is an admin of the requested project. */
function guardProjectAdminOr(perm: Permission): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const actor = currentActor(c);
    if (actor.access.permissions.has(perm)) { await next(); return; }
    const projectId = c.req.query('projectId');
    if (!projectId) throw err.validation('projectId required');
    await assertProject(actor, projectId, 'admin'); // 404 if not a project admin
    await next();
  };
}

export function timeRoutes() {
  const app = new Hono<AppEnv>();
  app.use('*', requireAuth);

  // ── Entries ──
  app.get('/time/entries', guardAny('time.track', 'time.read_all'), async (c) => {
    const actor = currentActor(c);
    const limit = Math.min(Math.max(Number(c.req.query('limit')) || 50, 1), 500);
    const rows = await svc.listEntries(actor, {
      from: c.req.query('from'), to: c.req.query('to'), projectId: c.req.query('projectId'),
      userId: c.req.query('userId'), taskId: c.req.query('taskId'), companyId: c.req.query('companyId'), limit,
    }, hasPerm(actor, 'time.read_all'));
    const res = page(rows, limit, (r) => ({ startedAt: r.startedAt }));
    return c.json({ ...res, data: res.data.map((r) => svc.withoutCost(actor, r)) });
  });

  app.get('/time/entries/:id', guardAny('time.track', 'time.read_all'), async (c) => {
    const actor = currentActor(c);
    return c.json(svc.withoutCost(actor, await svc.getEntryDetail(actor, c.req.param('id'), hasPerm(actor, 'time.read_all'))));
  });

  app.get('/time/tasks/:taskId', guardAny('time.track', 'time.read_all'), async (c) => {
    const actor = currentActor(c);
    const res = await svc.taskTime(actor, c.req.param('taskId'), hasPerm(actor, 'time.read_all'));
    return c.json({ ...res, entries: res.entries.map((e) => svc.withoutCost(actor, e)) });
  });

  app.post('/time/entries', guard('time.track'), async (c) => {
    const body = timeEntryInputSchema.parse(await c.req.json());
    const id = await svc.createEntry(currentActor(c), body);
    return c.json({ id }, 201);
  });

  app.patch('/time/entries/:id', guardAny('time.track', 'time.manage'), async (c) => {
    const body = timeEntryUpdateSchema.parse(await c.req.json());
    const actor = currentActor(c);
    const entry = await svc.updateEntry(actor, c.req.param('id'), body, hasPerm(actor, 'time.manage'), hasPerm(actor, 'time.read_all'));
    return c.json(svc.withoutCost(actor, await svc.shownRawEntry(actor, entry, hasPerm(actor, 'time.read_all'))));
  });

  app.delete('/time/entries/:id', guardAny('time.track', 'time.manage'), async (c) => {
    const actor = currentActor(c);
    await svc.deleteEntry(actor, c.req.param('id'), hasPerm(actor, 'time.manage'));
    return c.json({ ok: true });
  });

  // ── Timer ──
  app.post('/time/timer/start', guard('time.track'), async (c) => {
    const body = timerStartSchema.parse(await c.req.json());
    return c.json(await svc.startTimer(currentActor(c), body));
  });

  app.post('/time/timer/stop', guard('time.track'), async (c) =>
    c.json(await svc.stopTimer(currentActor(c))));

  app.get('/time/timer', guard('time.track'), async (c) =>
    c.json(await svc.getTimer(currentActor(c))));

  // ── Rates ──
  app.get('/time/rates', guardProjectAdminOr('time.read_all'), async (c) => {
    const projectId = c.req.query('projectId');
    if (!projectId) throw err.validation('projectId required');
    const [data, unrated] = await Promise.all([svc.listRates(projectId), rates.unratedHours(projectId)]);
    return c.json({ data, unrated });
  });

  // Client projects nobody has priced yet, among those the caller can open.
  app.get('/time/rates/missing', guardAny('time.read_all', 'time.manage', 'finance.settings'), async (c) =>
    c.json({ data: await rates.projectsWithoutRate(currentActor(c)) }));

  // An explicit step of its own: a new rate never reaches logged hours by itself.
  app.post('/time/rates/apply', guardAny('time.manage', 'finance.settings'), async (c) => {
    const { projectId } = applyRatesSchema.parse(await c.req.json());
    await assertProject(currentActor(c), projectId, 'admin');
    return c.json(await rates.applyRates(currentActor(c), projectId));
  });

  app.post('/time/rates', guardAny('time.manage', 'finance.settings'), async (c) => {
    const body = projectRateInputSchema.parse(await c.req.json());
    // A project admin with the permission (PRD §10.2): the permission alone
    // does not open a project to change.
    await assertProject(currentActor(c), body.projectId, 'admin');
    const id = await svc.upsertRate(currentActor(c), body);
    return c.json({ id }, 201);
  });

  app.delete('/time/rates/:id', guardAny('time.manage', 'finance.settings'), async (c) => {
    await svc.deleteRate(currentActor(c), c.req.param('id'));
    return c.json({ ok: true });
  });

  // ── Reports ──
  app.get('/time/reports', guard('time.read_all'), async (c) => {
    const q = timeReportQuerySchema.parse({
      from: c.req.query('from'), to: c.req.query('to'),
      groupBy: c.req.query('groupBy') ?? undefined, billable: c.req.query('billable') ?? undefined,
      projectId: c.req.query('projectId') ?? undefined,
      userId: c.req.query('userId') ?? undefined,
      taskId: c.req.query('taskId') ?? undefined,
      companyId: c.req.query('companyId') ?? undefined,
    });
    return c.json({ data: await svc.report(q) });
  });

  app.get('/time/unbilled', guardAny('time.read_all', 'finance.read'), async (c) => {
    const actor = currentActor(c);
    // finance.read alone does not open a private project, so it does not name one either.
    const projectIds = hasPerm(actor, 'time.read_all') ? null : await accessibleProjectIds(actor);
    return c.json({ data: await svc.unbilled({ companyId: c.req.query('companyId'), from: c.req.query('from'), to: c.req.query('to'), projectIds }) });
  });

  app.get('/time/my-week', guard('time.track'), async (c) => {
    const weekStart = c.req.query('weekStart');
    if (!weekStart || !/^\d{4}-\d{2}-\d{2}$/.test(weekStart)) throw err.validation('weekStart (YYYY-MM-DD) required');
    const actor = currentActor(c);
    const week = await svc.myWeek(actor, weekStart, { from: c.req.query('from'), to: c.req.query('to') });
    return c.json({ ...week, days: week.days.map((d) => ({ ...d, entries: d.entries.map((e) => svc.withoutCost(actor, e)) })) });
  });

  return app;
}
