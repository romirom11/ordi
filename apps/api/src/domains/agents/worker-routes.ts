/**
 * The run backend over HTTP, for a worker process that has no database.
 *
 * Not a user API: the caller is infrastructure, so the credential is one
 * shared secret (AGENT_WORKER_SECRET) rather than a user's token, and every
 * route maps onto the same function the in-process worker calls directly.
 * With no secret configured the whole router answers 503: a worker outside
 * the API process is then simply not a thing this install does.
 *
 * What travels here is what a run needs and nothing else - which does
 * include the decrypted model credential and the repository token for the
 * one run being prepared. The worker has to hold those to do its job; the
 * point of the split is that it holds nothing beyond them.
 */
import { timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../../context';
import { env } from '../../env';
import * as service from './run-service';
import { SUPPORTED_RUN_SUBJECTS, type ParkInput, type RunReport } from './run-backend';
import { RUNTIME_FAILURES, type RuntimeFailure } from './runtime/types';

function secretMatches(given: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(env.agentWorkerSecret);
  return a.length === b.length && timingSafeEqual(a, b);
}

const workerInfo = z.object({
  workerId: z.string().min(1), concurrency: z.number().int().min(1), running: z.number().int().min(0),
  runtimeAvailable: z.boolean(), version: z.string(),
});
const claimInput = z.object({
  workerId: z.string().min(1), limit: z.number().int().min(1).max(50),
  // What the worker can run. A worker from before ORD-45 sends nothing and runs tasks only.
  // One newer than this API may name a subject it does not know: left out, the rest is claimed.
  subjects: z.array(z.string().max(40)).max(20).default(['task'])
    .transform((v) => SUPPORTED_RUN_SUBJECTS.filter((s) => v.includes(s))),
});
/** Seconds; held below the proxies' and the worker's own request timeouts – a longer ask waits the cap. */
const claimWait = z.coerce.number().int().min(0).transform((s) => Math.min(s, service.MAX_CLAIM_WAIT_SECONDS));
const startInput = z.object({
  branch: z.string().nullable(), reused: z.boolean(), repoFullName: z.string().nullable(), pullRequestTemplate: z.string().nullable(),
  // A follow-up's; a worker image from before it does not send it, and start refuses the run.
  headSha: z.string().regex(/^[0-9a-f]{40,64}$/).nullable().optional(),
});
const progressInput = z.object({
  sessionId: z.string().nullable().optional(), branch: z.string().nullable().optional(),
  // Optional: a worker image from before pull request events does not send it.
  headSha: z.string().regex(/^[0-9a-f]{40,64}$/).nullable().optional(),
});
const eventInput = z.object({ type: z.string().min(1), payload: z.record(z.unknown()) });
const parkInput = z.object({ retryAt: z.string().datetime(), reason: z.string(), sessionId: z.string().nullable(), branch: z.string().nullable(), usage: z.record(z.unknown()).optional() });
const failInput = z.object({ error: z.string() });
/** A rotated credential: a Codex auth.json is a few kilobytes. */
const credentialInput = z.object({ secret: z.string().min(2).max(64 * 1024) });
/** The report is the runtime's own shape; the fields the platform reads are checked, the rest passes. */
const reportInput = z.object({
  outcome: z.object({
    status: z.enum(['succeeded', 'failed', 'rate_limited', 'needs_input']),
    // Optional: a worker image from before ORD-60 does not send it.
    failure: z.enum(RUNTIME_FAILURES as [RuntimeFailure, ...RuntimeFailure[]]).nullable().optional(),
    sessionId: z.string().nullable(), message: z.string(), error: z.string().nullable(), retryAt: z.number().nullable(),
    report: z.record(z.unknown()).nullable(), usage: z.record(z.unknown()),
  }).passthrough(),
  usedCredentialId: z.string().nullable(),
  aborted: z.enum(['timeout', 'cancelled']).nullable(),
  publish: z.object({ pushed: z.boolean(), prUrl: z.string().nullable(), commits: z.number().nullable(), error: z.string().nullable() }).nullable(),
  branch: z.string().nullable(),
  // An assistant conversation's title; a worker from before ORD-47 sends none.
  title: z.string().max(200).nullable().optional(),
});

const prunableInput = z.object({
  dirs: z.array(z.object({ taskId: z.string().min(1).max(64), agentUserId: z.string().min(1).max(64) })).max(500),
  olderThan: z.string().datetime(),
});

export function agentWorkerRoutes() {
  const app = new Hono<AppEnv>();

  app.use('*', async (c, next) => {
    if (!env.agentWorkerSecret) return c.json({ error: 'agent_worker_disabled', error_description: 'AGENT_WORKER_SECRET is not set' }, 503);
    const auth = c.req.header('authorization') ?? '';
    if (!auth.startsWith('Bearer ') || !secretMatches(auth.slice(7).trim())) return c.json({ error: 'unauthorized' }, 401);
    await next();
  });

  app.post('/heartbeat', async (c) => {
    await service.heartbeat(workerInfo.parse(await c.req.json()));
    return c.json({ ok: true });
  });

  // `?wait=N` is a long poll (plan 2026-11-28-001, R16): with nothing due the
  // answer waits up to N seconds for a run to be queued, so a standalone
  // worker picks a conversation turn up at once without polling hard.
  app.post('/claim', async (c) => {
    const { workerId, limit, subjects } = claimInput.parse(await c.req.json());
    const wait = claimWait.parse(c.req.query('wait') ?? 0);
    // A worker that hung up while the claim waited gets nothing claimed for it.
    return c.json({ data: await service.claim(workerId, limit, { waitSeconds: wait, signal: c.req.raw.signal, subjects }) });
  });

  app.post('/runs/:id/prepare', async (c) => c.json(await service.prepare(c.req.param('id'))));

  app.post('/runs/:id/start', async (c) => {
    const started = await service.start(c.req.param('id'), startInput.parse(await c.req.json()));
    return c.json({ started });
  });

  app.post('/runs/:id/progress', async (c) => {
    await service.localRunBackend.progress(c.req.param('id'), progressInput.parse(await c.req.json()));
    return c.json({ ok: true });
  });

  app.post('/runs/:id/touch', async (c) => {
    await service.localRunBackend.touch(c.req.param('id'));
    return c.json({ ok: true });
  });

  app.post('/dirs/prunable', async (c) => {
    const { dirs, olderThan } = prunableInput.parse(await c.req.json());
    return c.json({ prunable: await service.localRunBackend.prunableAgentDirs(dirs, olderThan) });
  });

  app.post('/runs/:id/events', async (c) => {
    const { type, payload } = eventInput.parse(await c.req.json());
    await service.localRunBackend.event(c.req.param('id'), type as Parameters<typeof service.localRunBackend.event>[1], payload);
    return c.json({ ok: true });
  });

  app.get('/runs/:id/control', async (c) => c.json({ cancel: await service.localRunBackend.cancelRequested(c.req.param('id')) }));

  app.get('/runs/:id/repository', async (c) => c.json({ repo: await service.repository(c.req.param('id')) }));

  app.post('/runs/:id/park', async (c) => {
    await service.park(c.req.param('id'), parkInput.parse(await c.req.json()) as ParkInput);
    return c.json({ ok: true });
  });

  app.post('/runs/:id/finish', async (c) => {
    await service.finish(c.req.param('id'), reportInput.parse(await c.req.json()) as unknown as RunReport);
    return c.json({ ok: true });
  });

  app.post('/runs/:id/credentials/:credentialId', async (c) => {
    const { secret } = credentialInput.parse(await c.req.json());
    await service.localRunBackend.saveCredential(c.req.param('id'), c.req.param('credentialId'), secret);
    return c.json({ ok: true });
  });

  app.post('/runs/:id/fail', async (c) => {
    await service.fail(c.req.param('id'), failInput.parse(await c.req.json()).error);
    return c.json({ ok: true });
  });

  return app;
}
