/** /suggestions (plan 2026-12-24-003): the person's own, in the token's scopes. No permission of its own: each card asks for what it names. */
import { Hono, type Context } from 'hono';
import {
  suggestionAcceptSchema, suggestionEditSchema, suggestionSeenSchema, suggestionSettingsPatchSchema, suggestionSnoozeSchema, suggestionWorkspaceSettingsPatchSchema,
} from '@ordi/shared';
import type { AppEnv } from '../../context';
import { requireAuth, currentActor } from '../../core/auth';
import { guard, rejectReadOnlyWrites } from '../../core/rbac';
import { err } from '../../lib/errors';
import * as svc from './service';

/** A body that is not JSON is the caller's mistake, never an empty one. */
const body = (c: Context<AppEnv>): Promise<unknown> => c.req.json().catch(() => { throw err.validation('The body is not JSON'); });

export function suggestionsRoutes() {
  const app = new Hono<AppEnv>();
  app.use('*', requireAuth);
  app.use('*', rejectReadOnlyWrites());
  app.use('*', async (c, next) => { svc.assertPerson(currentActor(c)); await next(); });

  app.get('/', async (c) => c.json(await svc.listSuggestions(currentActor(c))));
  app.post('/seen', async (c) => {
    await svc.markSeen(currentActor(c), suggestionSeenSchema.parse(await body(c)).ids);
    return c.json({ ok: true });
  });

  app.get('/kinds', async (c) => {
    const actor = currentActor(c);
    const all = c.req.query('scope') === 'workspace';
    if (all && !actor.access.permissions.has('settings.manage')) throw err.forbidden('Missing permission settings.manage', 'settings.manage');
    return c.json({ data: await svc.listKinds(actor, all) });
  });
  app.get('/settings', async (c) => c.json(await svc.suggestionSettings(currentActor(c))));
  app.patch('/settings', async (c) =>
    c.json(await svc.updateMySettings(currentActor(c), suggestionSettingsPatchSchema.parse(await body(c)))));
  app.patch('/settings/workspace', guard('settings.manage'), async (c) =>
    c.json(await svc.updateWorkspaceSettings(currentActor(c), suggestionWorkspaceSettingsPatchSchema.parse(await body(c)))));

  app.get('/:id', async (c) => c.json(await svc.getSuggestion(currentActor(c), c.req.param('id'))));
  app.patch('/:id', async (c) =>
    c.json(await svc.editSuggestion(currentActor(c), c.req.param('id'), suggestionEditSchema.parse(await body(c)))));
  app.post('/:id/accept', async (c) =>
    c.json(await svc.acceptSuggestion(currentActor(c), c.req.param('id'), suggestionAcceptSchema.parse(await body(c)))));
  app.post('/:id/snooze', async (c) =>
    c.json(await svc.snoozeSuggestion(currentActor(c), c.req.param('id'), suggestionSnoozeSchema.parse(await body(c)).until)));
  app.post('/:id/dismiss', async (c) => c.json(await svc.dismissSuggestion(currentActor(c), c.req.param('id'))));
  app.post('/:id/reopen', async (c) => c.json(await svc.reopenSuggestion(currentActor(c), c.req.param('id'))));
  return app;
}
