/**
 * Automations' routes (plan 2026-11-28-001, U6). A personal automation runs
 * with its owner's whole role, so it is made and managed only from a
 * signed-in session – never with an API or OAuth token, which may be
 * narrower than the role. A personal one needs assistant.use and is its
 * owner's alone; a team one needs agents.manage (service.ts).
 */
import { Hono, type MiddlewareHandler } from 'hono';
import { automationInputSchema, automationPatchSchema, type Permission } from '@ordi/shared';
import type { AppEnv } from '../../context';
import { requireAuth, requireSession, currentActor } from '../../core/auth';
import { isMutatingMethod, isWritePermission } from '../../core/rbac';
import { err } from '../../lib/errors';
import { registerAutomationHooks } from '../agents/automation-hooks';
import * as service from './service';

registerAutomationHooks(service.automationRunHooks);

/** Passes when the actor holds ANY of the given permissions; the service decides which automations each one reaches. */
function guardAny(...perms: Permission[]): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const actor = currentActor(c);
    const held = perms.filter((p) => actor.access.permissions.has(p));
    if (held.length === 0) throw err.forbidden(`Missing permission ${perms.join(' or ')}`, perms[0]);
    if (actor.readOnly && (isMutatingMethod(c.req.method) || held.every(isWritePermission))) throw err.forbidden('Read-only token', held[0]);
    await next();
  };
}

export function automationsRoutes() {
  const app = new Hono<AppEnv>();
  app.use('*', requireAuth);
  const access = guardAny('assistant.use', 'agents.manage');

  app.get('/', access, requireSession, async (c) => c.json({ data: await service.listAutomations(currentActor(c)) }));

  app.post('/', access, requireSession, async (c) => {
    const input = automationInputSchema.parse(await c.req.json());
    return c.json(await service.createAutomation(currentActor(c), input), 201);
  });

  app.get('/:id', access, requireSession, async (c) => c.json(await service.getAutomation(currentActor(c), c.req.param('id'))));

  app.patch('/:id', access, requireSession, async (c) => {
    const input = automationPatchSchema.parse(await c.req.json());
    return c.json(await service.updateAutomation(currentActor(c), c.req.param('id'), input));
  });

  app.delete('/:id', access, requireSession, async (c) => {
    await service.deleteAutomation(currentActor(c), c.req.param('id'));
    return c.body(null, 204);
  });

  app.post('/:id/run', access, requireSession, async (c) => c.json(await service.runNow(currentActor(c), c.req.param('id')), 201));

  app.get('/:id/runs', access, requireSession, async (c) => c.json({ data: await service.listAutomationRuns(currentActor(c), c.req.param('id')) }));

  app.get('/:id/runs/:runId', access, requireSession, async (c) => c.json(await service.getAutomationRun(currentActor(c), c.req.param('id'), c.req.param('runId'))));

  app.get('/:id/runs/:runId/events', access, requireSession, async (c) => {
    const after = Number(c.req.query('after') ?? 0) || 0;
    return c.json({ data: await service.getAutomationRunEvents(currentActor(c), c.req.param('id'), c.req.param('runId'), after) });
  });

  return app;
}
