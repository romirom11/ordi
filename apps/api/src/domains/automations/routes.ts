/**
 * Automations' routes (plan 2026-11-28-001, U6). A personal automation runs
 * with its owner's whole role, so it is made and managed only from a
 * signed-in session – never with an API or OAuth token, which may be
 * narrower than the role. A personal one needs assistant.use and is its
 * owner's alone; a team one needs agents.manage (service.ts).
 */
import { Hono } from 'hono';
import { automationDryRunSchema, automationInputSchema, automationMatchingEventsSchema, automationPatchSchema } from '@ordi/shared';
import type { AppEnv } from '../../context';
import { requireAuth, requireSession, currentActor } from '../../core/auth';
import { guardAny } from '../../core/rbac';
import { registerAutomationHooks } from '../agents/automation-hooks';
import * as service from './service';
import * as dryRuns from './dry-run';

registerAutomationHooks(service.automationRunHooks);

export function automationsRoutes() {
  const app = new Hono<AppEnv>();
  app.use('*', requireAuth);
  const access = guardAny('assistant.use', 'agents.manage');

  app.get('/', access, requireSession, async (c) => c.json({ data: await service.listAutomations(currentActor(c)) }));

  app.post('/', access, requireSession, async (c) => {
    const input = automationInputSchema.parse(await c.req.json());
    return c.json(await service.createAutomation(currentActor(c), input), 201);
  });

  // Trying one out, saved or not (dry-run.ts). Before /:id, which would take these paths.
  app.post('/dry-runs', access, requireSession, async (c) => c.json(await dryRuns.startDryRun(currentActor(c), automationDryRunSchema.parse(await c.req.json())), 201));
  app.get('/dry-runs/:runId', access, requireSession, async (c) => c.json(await dryRuns.getDryRun(currentActor(c), c.req.param('runId'))));
  app.post('/dry-runs/:runId/stop', access, requireSession, async (c) => c.json(await dryRuns.stopDryRun(currentActor(c), c.req.param('runId'))));
  app.post('/matching-events', access, requireSession, async (c) =>
    c.json({ data: await dryRuns.listMatchingEvents(currentActor(c), automationMatchingEventsSchema.parse(await c.req.json())) }));
  app.get('/:id/dry-run', access, requireSession, async (c) => c.json({ data: await dryRuns.latestDryRun(currentActor(c), c.req.param('id')) }));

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
