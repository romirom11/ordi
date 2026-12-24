/**
 * Pull requests and their reviews by an agent (plan 2026-12-24-001, U2). A
 * private project's are its members' alone; a review of a project the reader
 * cannot open is not shown on a repository they share.
 */
import { Hono } from 'hono';
import { codeReviewSettingsSchema, pullRequestListQuerySchema, requestReviewByRefSchema, requestReviewSchema, reviewListQuerySchema } from '@ordi/shared';
import type { AppEnv } from '../../context';
import { currentActor, requireAuth } from '../../core/auth';
import { rejectReadOnlyWrites } from '../../core/rbac';
import { registerReviewHooks } from '../agents/review-hooks';
import { prepareBuild, reportBuild, settleBuild, startBuild } from './builds';
import { endFollowUp, prepareFollowUp, startFollowUp } from './follow-ups';
import * as manage from './manage';
import { prepareReview, reportReview, settleReview, startReview } from './service';

registerReviewHooks({
  prepare: (run) => (run.buildId ? prepareBuild(run) : prepareReview(run)),
  start: (run, blockId) => (run.buildId ? startBuild(run, blockId) : startReview(run, blockId)),
  report: (run, outcome, secrets) => (run.buildId ? reportBuild(run, outcome, secrets) : reportReview(run, outcome, secrets)),
  finished: async (run) => {
    if (run.buildId) await settleBuild(run.buildId);
    else if (run.reviewId) await settleReview(run.reviewId);
  },
  retry: manage.retryReviewRun,
  prepareFollowUp,
  startFollowUp,
  endFollowUp,
  retryFollowUp: manage.retryFollowUpRun,
});

export function reviewsRoutes() {
  const app = new Hono<AppEnv>();
  const signedIn = [requireAuth, rejectReadOnlyWrites()] as const;

  app.get('/projects/:id/code-review', ...signedIn, async (c) => c.json(await manage.getSettings(currentActor(c), c.req.param('id'))));
  app.put('/projects/:id/code-review', ...signedIn, async (c) => {
    const input = codeReviewSettingsSchema.parse(await c.req.json());
    return c.json(await manage.updateSettings(currentActor(c), c.req.param('id'), input));
  });

  app.get('/projects/:id/pull-requests', ...signedIn, async (c) =>
    c.json(await manage.listProjectPullRequests(currentActor(c), c.req.param('id'), pullRequestListQuerySchema.parse(c.req.query()))));
  app.get('/projects/:id/pull-request-reviews', ...signedIn, async (c) =>
    c.json(await manage.listProjectReviews(currentActor(c), c.req.param('id'), reviewListQuerySchema.parse(c.req.query()))));
  // By its page or its number: also one ordi has not heard of yet.
  app.post('/projects/:id/pull-requests/review', ...signedIn, async (c) => {
    const input = requestReviewByRefSchema.parse(await c.req.json());
    return c.json(await manage.requestReviewByRef(currentActor(c), c.req.param('id'), input), 201);
  });

  app.get('/projects/:id/pull-request-builds', ...signedIn, async (c) =>
    c.json(await manage.listProjectBuilds(currentActor(c), c.req.param('id'), reviewListQuerySchema.parse(c.req.query()))));

  app.get('/tasks/:id/pull-requests', ...signedIn, async (c) => c.json(await manage.listTaskPullRequests(currentActor(c), c.req.param('id'))));

  app.get('/pull-request-reviews/:id', ...signedIn, async (c) => c.json(await manage.getReview(currentActor(c), c.req.param('id'))));
  app.get('/pull-request-builds/:id', ...signedIn, async (c) => c.json(await manage.getBuild(currentActor(c), c.req.param('id'))));
  // Back to the agent that wrote the pull request (R30).
  app.post('/pull-request-reviews/:id/send-to-author', ...signedIn, async (c) => c.json(await manage.sendReviewToAuthor(currentActor(c), c.req.param('id'))));
  app.post('/pull-requests/:id/review', ...signedIn, async (c) => {
    const { projectId } = requestReviewSchema.parse(await c.req.json().catch(() => ({})));
    return c.json(await manage.requestReview(currentActor(c), c.req.param('id'), projectId), 201);
  });

  return app;
}
