/**
 * Content planning routes (plan 2026-11-30-001), unit U1: networks, brands,
 * accounts, rubrics. Brand access is decided by the brand's project
 * (access.ts), the way task routes decide by theirs, so these routes carry
 * no guard() of their own; networks are workspace settings.
 */
import { Hono } from 'hono';
import {
  contentAccountInputSchema, contentAccountPatchSchema, contentBrandInputSchema, contentBrandPatchSchema,
  contentNetworkInputSchema, contentNetworkPatchSchema, contentRubricInputSchema, contentRubricPatchSchema,
} from '@ordi/shared';
import type { AppEnv } from '../../context';
import { requireAuth, currentActor } from '../../core/auth';
import { guard, rejectReadOnlyWrites } from '../../core/rbac';
import * as svc from './service';

export function contentRoutes() {
  const app = new Hono<AppEnv>();
  app.use('*', requireAuth);
  app.use('*', rejectReadOnlyWrites());

  // ── Networks (workspace settings) ──
  app.get('/content/networks', async (c) =>
    c.json({ data: await svc.listNetworks(c.req.query('archived') === '1') }));
  app.post('/content/networks', guard('settings.manage'), async (c) =>
    c.json(await svc.createNetwork(currentActor(c), contentNetworkInputSchema.parse(await c.req.json())), 201));
  app.patch('/content/networks/:id', guard('settings.manage'), async (c) =>
    c.json(await svc.updateNetwork(currentActor(c), c.req.param('id'), contentNetworkPatchSchema.parse(await c.req.json()))));

  // ── Brands ──
  app.get('/content/brands', async (c) =>
    c.json({ data: await svc.listBrands(currentActor(c), { projectId: c.req.query('projectId') || undefined }) }));
  app.post('/content/brands', async (c) =>
    c.json(await svc.createBrand(currentActor(c), contentBrandInputSchema.parse(await c.req.json())), 201));
  app.get('/content/brands/:id', async (c) => c.json(await svc.getBrand(currentActor(c), c.req.param('id'))));
  app.patch('/content/brands/:id', async (c) =>
    c.json(await svc.updateBrand(currentActor(c), c.req.param('id'), contentBrandPatchSchema.parse(await c.req.json()))));
  app.delete('/content/brands/:id', async (c) => {
    await svc.deleteBrand(currentActor(c), c.req.param('id'));
    return c.json({ ok: true });
  });
  app.get('/content/brands/:id/activity', async (c) =>
    c.json({ data: await svc.brandActivity(currentActor(c), c.req.param('id')) }));

  // ── Accounts ──
  app.post('/content/brands/:id/accounts', async (c) =>
    c.json(await svc.createAccount(currentActor(c), c.req.param('id'), contentAccountInputSchema.parse(await c.req.json())), 201));
  app.patch('/content/accounts/:id', async (c) =>
    c.json(await svc.updateAccount(currentActor(c), c.req.param('id'), contentAccountPatchSchema.parse(await c.req.json()))));

  // ── Rubrics ──
  app.post('/content/brands/:id/rubrics', async (c) =>
    c.json(await svc.createRubric(currentActor(c), c.req.param('id'), contentRubricInputSchema.parse(await c.req.json())), 201));
  app.patch('/content/rubrics/:id', async (c) =>
    c.json(await svc.updateRubric(currentActor(c), c.req.param('id'), contentRubricPatchSchema.parse(await c.req.json()))));

  return app;
}
