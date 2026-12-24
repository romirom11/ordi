/**
 * /skills (plan 2026-12-24-003, R23). Reading takes `assistant.use`, or
 * `agents.manage` to look after the shared ones; what each caller reaches is
 * the service's (skills.ts). A token works here as over MCP. A draft reads a
 * conversation, so it takes a signed-in session, as conversations do.
 */
import { Hono } from 'hono';
import { z } from 'zod';
import { skillConfirmSchema, skillDraftInputSchema, skillInputSchema, skillPatchSchema } from '@ordi/shared';
import type { AppEnv } from '../../context';
import { requireAuth, requireSession, currentActor } from '../../core/auth';
import { guard, guardAny } from '../../core/rbac';
import * as skills from './skills';

export function skillsRoutes() {
  const app = new Hono<AppEnv>();
  app.use('*', requireAuth);
  const access = guardAny('assistant.use', 'agents.manage');

  app.get('/', access, async (c) => c.json({ data: await skills.listSkills(currentActor(c)) }));
  app.post('/', guard('assistant.use'), async (c) =>
    c.json(await skills.createSkill(currentActor(c), skillInputSchema.parse(await c.req.json())), 201));

  app.post('/drafts', guard('assistant.use'), requireSession, async (c) =>
    c.json(await skills.draftSkill(currentActor(c), skillDraftInputSchema.parse(await c.req.json()).conversationId), 201));
  app.get('/drafts/:id', guard('assistant.use'), requireSession, async (c) => c.json(await skills.skillDraft(currentActor(c), c.req.param('id'))));
  app.post('/drafts/:id/stop', guard('assistant.use'), requireSession, async (c) => c.json(await skills.stopSkillDraft(currentActor(c), c.req.param('id'))));

  app.get('/:id', access, async (c) => c.json(await skills.getSkill(currentActor(c), c.req.param('id'))));
  app.patch('/:id', guard('assistant.use'), async (c) =>
    c.json(await skills.updateSkill(currentActor(c), c.req.param('id'), skillPatchSchema.parse(await c.req.json()))));
  // Only the person says they have read one: never a token, which the assistant itself holds.
  app.post('/:id/confirm', guard('assistant.use'), requireSession, async (c) =>
    c.json(await skills.confirmSkill(currentActor(c), c.req.param('id'), skillConfirmSchema.parse(await c.req.json()).version)));
  app.delete('/:id', access, async (c) => {
    await skills.deleteSkill(currentActor(c), c.req.param('id'), z.coerce.number().int().optional().parse(c.req.query('version')));
    return c.body(null, 204);
  });
  return app;
}
