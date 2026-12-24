/** The scope of a project, its client requests and their comparison (plan 2026-12-24-005, U3). A quote's scope travels with the quote. */
import { Hono, type Context } from 'hono';
import {
  CLIENT_REQUEST_STATUSES, SCOPE_VERDICTS, clientRequestInputSchema, projectScopePatchSchema, requestDecisionSchema, taskClientRequestSchema,
} from '@ordi/shared';
import { z } from 'zod';
import type { AppEnv } from '../../context';
import { currentActor, requireAuth, requireSession } from '../../core/auth';
import { guard, rejectReadOnlyWrites } from '../../core/rbac';
import { idPage, pageById } from '../../lib/http';
import { resolveTaskId } from '../projects/task-ref';
import { projectChangeOrders } from '../finance/change-draft';
import { compareRequest, scopeCheckBrief } from './comparison';
import { createRequest, decideRequest, getRequest, listRequests, setTaskRequest } from './requests';
import { projectScope, updateProjectScope } from './scope';

const listQuery = z.object({
  taskId: z.string().optional(), status: z.enum(CLIENT_REQUEST_STATUSES).optional(), verdict: z.enum([...SCOPE_VERDICTS, 'none']).optional(),
  inQueue: z.literal('true').optional(), toDecide: z.literal('true').optional(),
});

export function scopeRoutes() {
  const app = new Hono<AppEnv>();
  const signedIn = [requireAuth, rejectReadOnlyWrites()] as const;
  const id = (c: Context<AppEnv>): string => c.req.param('id')!;

  app.get('/projects/:id/scope', ...signedIn, async (c) => c.json(await projectScope(currentActor(c), id(c))));
  app.patch('/projects/:id/scope', ...signedIn, async (c) =>
    c.json(await updateProjectScope(currentActor(c), id(c), projectScopePatchSchema.parse(await c.req.json()))));

  app.get('/projects/:id/client-requests', ...signedIn, async (c) => {
    const actor = currentActor(c);
    const { taskId, inQueue, toDecide, ...query } = listQuery.parse(c.req.query());
    const filter = { ...query, inQueue: !!inQueue, toDecide: !!toDecide, taskId: taskId && await resolveTaskId(actor, taskId) };
    // Beside its task or its intake request each one is looked up: all of them, as those lists are whole too.
    if (taskId || inQueue) return c.json({ data: await listRequests(actor, id(c), filter), nextCursor: null });
    const page = idPage(c, 50, 200);
    return c.json(pageById(await listRequests(actor, id(c), filter, page), page.limit));
  });
  app.post('/projects/:id/client-requests', ...signedIn, async (c) =>
    c.json(await createRequest(currentActor(c), id(c), clientRequestInputSchema.parse(await c.req.json())), 201));
  app.get('/projects/:id/change-orders', ...signedIn, async (c) => c.json(await projectChangeOrders(currentActor(c), id(c))));
  app.post('/tasks/:id/client-request', ...signedIn, async (c) =>
    c.json(await setTaskRequest(currentActor(c), await resolveTaskId(currentActor(c), id(c)), taskClientRequestSchema.parse(await c.req.json()).marked)));

  app.get('/client-requests/:id', ...signedIn, async (c) => c.json(await getRequest(currentActor(c), id(c))));
  app.patch('/client-requests/:id', ...signedIn, async (c) =>
    c.json(await decideRequest(currentActor(c), id(c), requestDecisionSchema.parse(await c.req.json()))));
  app.get('/client-requests/:id/comparison', ...signedIn, async (c) => c.json(await scopeCheckBrief(currentActor(c), id(c))));
  // It spends a turn of the person's: not for a token, whoever's it is.
  app.post('/client-requests/:id/compare', ...signedIn, guard('assistant.use'), requireSession, async (c) => c.json(await compareRequest(currentActor(c), id(c))));
  return app;
}
