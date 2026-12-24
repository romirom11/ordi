/**
 * The ordi assistant's routes (plan 2026-11-28-001, U5). Conversations need
 * `assistant.use` and are their owner's alone, read and written only from a
 * signed-in session: a turn's token carries the person's whole role, so a
 * narrower API or OAuth token must neither start one nor read what it did. The
 * Assistant card's settings and usage need `agents.manage`.
 */
import { Hono } from 'hono';
import { assistantConversationPatchSchema, assistantMessageInputSchema, assistantReadInputSchema, assistantSearchInputSchema, assistantSettingsInputSchema } from '@ordi/shared';
import type { AppEnv } from '../../context';
import { requireAuth, requireSession, currentActor } from '../../core/auth';
import { guard } from '../../core/rbac';
import { registerAssistantHooks } from '../agents/assistant-hooks';
import * as service from './service';
import * as settings from './settings';

registerAssistantHooks(service.assistantRunHooks);

export function assistantRoutes() {
  const app = new Hono<AppEnv>();
  app.use('*', requireAuth);

  // What the panel needs before the first message: is it on, is there a
  // credential, and the caller's own use of the monthly limit.
  app.get('/', guard('assistant.use'), async (c) => {
    const actor = currentActor(c);
    const [config, usage, refusal] = await Promise.all([settings.loadSettings(), settings.monthUsage(actor.userId), settings.turnRefusal(actor.userId)]);
    return c.json({
      enabled: config.enabled, refusal,
      usage, limits: { monthlyTurnLimit: config.monthlyTurnLimit, monthlyCostLimitUsd: config.monthlyCostLimitUsd },
    });
  });

  app.get('/conversations', guard('assistant.use'), requireSession, async (c) =>
    c.json({ data: await service.listConversations(currentActor(c), { archived: c.req.query('archived') === '1' }) }));

  app.get('/conversations/search', guard('assistant.use'), requireSession, async (c) => {
    const { q } = assistantSearchInputSchema.parse(c.req.query());
    return c.json({ data: await service.searchConversations(currentActor(c), q) });
  });

  app.post('/conversations', guard('assistant.use'), requireSession, async (c) => {
    const input = assistantMessageInputSchema.parse(await c.req.json());
    return c.json(await service.createConversation(currentActor(c), input), 201);
  });

  app.get('/conversations/:id', guard('assistant.use'), requireSession, async (c) =>
    c.json(await service.getConversation(currentActor(c), c.req.param('id'))));

  app.patch('/conversations/:id', guard('assistant.use'), requireSession, async (c) => {
    const input = assistantConversationPatchSchema.parse(await c.req.json());
    return c.json(await service.updateConversation(currentActor(c), c.req.param('id'), input));
  });

  app.post('/conversations/:id/messages', guard('assistant.use'), requireSession, async (c) => {
    const input = assistantMessageInputSchema.parse(await c.req.json());
    return c.json(await service.sendMessage(currentActor(c), c.req.param('id'), input), 201);
  });

  app.post('/conversations/:id/stop', guard('assistant.use'), requireSession, async (c) =>
    c.json(await service.stopConversation(currentActor(c), c.req.param('id'))));

  app.post('/conversations/:id/read', guard('assistant.use'), requireSession, async (c) => {
    const { upTo } = assistantReadInputSchema.parse(await c.req.json());
    return c.json(await service.markConversationRead(currentActor(c), c.req.param('id'), upTo));
  });

  app.get('/conversations/:id/runs/:runId/events', guard('assistant.use'), requireSession, async (c) => {
    const after = Number(c.req.query('after') ?? 0) || 0;
    return c.json({ data: await service.getTurnEvents(currentActor(c), c.req.param('id'), c.req.param('runId'), after) });
  });

  app.get('/settings', guard('agents.manage'), async (c) => {
    const [config, usage, credentialKind] = await Promise.all([settings.loadSettings(), settings.usageByPerson(), settings.assistantCredentialKind()]);
    return c.json({ settings: config, usage, credentialKind });
  });

  app.patch('/settings', guard('agents.manage'), requireSession, async (c) => {
    const input = assistantSettingsInputSchema.parse(await c.req.json());
    return c.json(await settings.updateSettings(currentActor(c), input));
  });

  return app;
}
