/**
 * Automations' routes (plan 2026-11-28-001, U6), for the page and for the MCP
 * tools (packages/mcp/src/automations.ts) alike. A personal one needs
 * assistant.use and is its owner's alone; a team one needs agents.manage. An
 * automation runs with the whole access of whoever it runs as, so what a
 * token may do here beyond that depends on whether it holds that access
 * itself, and on whether anybody is behind it: access.ts says who may do what.
 */
import { Hono } from 'hono';
import { automationDryRunSchema, automationInputSchema, automationMatchingEventsSchema, automationPatchSchema } from '@ordi/shared';
import type { AppEnv } from '../../context';
import { requireAuth, currentActor } from '../../core/auth';
import { guardAny } from '../../core/rbac';
import { registerAutomationHooks } from '../agents/automation-hooks';
import * as service from './service';
import * as dryRuns from './dry-run';

registerAutomationHooks(service.automationRunHooks);

export function automationsRoutes() {
  const app = new Hono<AppEnv>();
  app.use('*', requireAuth);
  const access = guardAny('assistant.use', 'agents.manage');

  app.get('/', access, async (c) => c.json({ data: await service.listAutomations(currentActor(c)) }));

  app.post('/', access, async (c) => {
    const input = automationInputSchema.parse(await c.req.json());
    return c.json(await service.createAutomation(currentActor(c), input), 201);
  });

  app.get('/options', access, async (c) => c.json(await service.automationOptions(currentActor(c))));

  // Trying one out, saved or not (dry-run.ts). Before /:id, which would take these paths.
  app.post('/dry-runs', access, async (c) => c.json(await dryRuns.startDryRun(currentActor(c), automationDryRunSchema.parse(await c.req.json())), 201));
  app.get('/dry-runs/:runId', access, async (c) => c.json(await dryRuns.getDryRun(currentActor(c), c.req.param('runId'))));
  app.post('/dry-runs/:runId/stop', access, async (c) => c.json(await dryRuns.stopDryRun(currentActor(c), c.req.param('runId'))));
  app.post('/matching-events', access, async (c) =>
    c.json({ data: await dryRuns.listMatchingEvents(currentActor(c), automationMatchingEventsSchema.parse(await c.req.json())) }));
  app.get('/:id/dry-run', access, async (c) => c.json({ data: await dryRuns.latestDryRun(currentActor(c), c.req.param('id')) }));

  app.get('/:id', access, async (c) => c.json(await service.getAutomation(currentActor(c), c.req.param('id'))));

  app.patch('/:id', access, async (c) => {
    const input = automationPatchSchema.parse(await c.req.json());
    return c.json(await service.updateAutomation(currentActor(c), c.req.param('id'), input));
  });

  app.delete('/:id', access, async (c) => {
    await service.deleteAutomation(currentActor(c), c.req.param('id'), c.req.query('rev') || undefined);
    return c.body(null, 204);
  });

  app.post('/:id/run', access, async (c) => c.json(await service.runNow(currentActor(c), c.req.param('id')), 201));

  app.get('/:id/runs', access, async (c) => c.json({ data: await service.listAutomationRuns(currentActor(c), c.req.param('id')) }));

  app.get('/:id/runs/:runId', access, async (c) => c.json(await service.getAutomationRun(currentActor(c), c.req.param('id'), c.req.param('runId'))));

  app.get('/:id/runs/:runId/events', access, async (c) => {
    const after = Number(c.req.query('after') ?? 0) || 0;
    return c.json({ data: await service.getAutomationRunEvents(currentActor(c), c.req.param('id'), c.req.param('runId'), after) });
  });

  return app;
}
