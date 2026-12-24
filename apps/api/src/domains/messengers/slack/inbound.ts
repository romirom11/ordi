/**
 * What Slack calls: a message to the app, and a press of one of its buttons
 * (plan 2026-12-24-006, U5). Slack waits three seconds, so it is stored and
 * answered at once, and the worker does the rest; what could not be stored is
 * refused, and Slack sends a message again. /ordi has its own address
 * (public/routes.ts) and has nothing to do with this.
 */
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { getDb } from '@ordi/db';
import type { AppEnv } from '../../../context';
import { isSignedBySlack } from '../../../lib/slack-signature';
import { storeUpdates } from '../inbox';
import { adapterOf, liveConnection, wakeMessengers } from '../store';
import { isFromApp, noteSeen, slackConnection } from './install';
import type { BlockActions, EventCallback } from './read';

/** An update is a few kilobytes; nothing here reads more. */
const limit = bodyLimit({ maxSize: 256 * 1024, onError: (c) => c.json({ ok: false }, 413) });

/** For the assistant, if it is on in Slack and this is something it reads. */
async function store(update: unknown): Promise<void> {
  const connection = await liveConnection('slack');
  const inbound = connection && adapterOf('slack').read(update, { id: connection.botId });
  if (!inbound) return;
  await storeUpdates(getDb().db, connection, [inbound]);
  wakeMessengers();
}

/** That a part of the app's settings works is known by what comes, whether the assistant is on or not. */
async function saw(payload: { team?: string; app?: string }, seen: 'messagesSeenAt' | 'pressesSeenAt'): Promise<void> {
  const row = await slackConnection();
  if (row && isFromApp(row, payload)) await noteSeen(row, payload.app, seen);
}

const parsed = (text: string): unknown => { try { return JSON.parse(text); } catch { return null; } };

export function slackInboundRoutes() {
  const app = new Hono<AppEnv>();

  app.post('/events', limit, async (c) => {
    const raw = await c.req.text();
    const payload = parsed(raw) as (EventCallback & { challenge?: unknown }) | null;
    // Asked while the app is being created, before Slack has told anybody its signing secret. The answer is the question.
    if (payload?.type === 'url_verification' && typeof payload.challenge === 'string') return c.json({ challenge: payload.challenge.slice(0, 1000) });
    if (!await isSignedBySlack(c, raw)) return c.json({ error: 'bad signature' }, 401);
    if (payload?.type === 'event_callback') {
      await store(payload);
      if (payload.event?.type === 'message' && payload.event.channel_type === 'im') await saw({ team: payload.team_id, app: payload.api_app_id }, 'messagesSeenAt');
    }
    return c.json({ ok: true });
  });

  app.post('/interactivity', limit, async (c) => {
    const raw = await c.req.text();
    if (!await isSignedBySlack(c, raw)) return c.json({ error: 'bad signature' }, 401);
    const payload = parsed(new URLSearchParams(raw).get('payload') ?? '') as BlockActions | null;
    if (payload?.type === 'block_actions') {
      await store(payload);
      await saw({ team: payload.team?.id, app: payload.api_app_id }, 'pressesSeenAt');
    }
    // Anything in the answer would be shown as a message.
    return c.body(null, 200);
  });

  return app;
}
