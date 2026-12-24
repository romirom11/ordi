/**
 * The Slack app being connected, connected again and let go (Settings →
 * Integrations), and what that means for the assistant in Slack: it works
 * through the same app with a copy of the same token, so neither outlives the
 * other. Everything happens in one transaction.
 */
import { getDb, schema, eq, ne } from '@ordi/db';
import { ulid } from 'ulid';
import type { Actor } from '../../../context';
import { encrypt } from '../../../lib/crypto';
import { writeActivity } from '../../../core/activity';
import type { SlackConnectionResult } from '../../integrations/oauth';
import { letGo } from '../connections';
import { liveConnection, wakeMessengers } from '../store';
import { slackConnection } from './install';
import { botIdOf } from './read';

const { slackConnections, messengerConnections } = schema;

/**
 * The app was approved at Slack. The same app again (a new scope, a new
 * token) keeps its row, and with it what was seen to work, the assistant and
 * everybody's links. Another app or workspace is another bot: the assistant
 * is switched off until somebody switches it on there.
 */
export async function connectSlackApp(userId: string, conn: SlackConnectionResult): Promise<void> {
  await getDb().db.transaction(async (tx) => {
    const before = await slackConnection(tx);
    // An app connected before ordi kept its id is told by its workspace.
    const same = !!before && before.teamId === conn.teamId && (!before.appId || !conn.appId || before.appId === conn.appId);
    const values = { teamId: conn.teamId, teamName: conn.teamName, botToken: encrypt(conn.botToken), scope: conn.scope, appId: conn.appId ?? (same ? before.appId : null), createdBy: userId };
    const id = same ? before.id : ulid();
    await tx.delete(slackConnections).where(ne(slackConnections.id, id));
    if (same) await tx.update(slackConnections).set(values).where(eq(slackConnections.id, id));
    else await tx.insert(slackConnections).values({ id, ...values });
    await writeActivity(tx, {
      entityType: 'slack_connection', entityId: id, action: same ? 'updated' : 'created',
      after: { teamId: conn.teamId, teamName: conn.teamName, scope: conn.scope }, actorId: userId, actorType: 'user',
    });

    const assistant = await liveConnection('slack', tx);
    if (!assistant) return;
    if (values.appId && assistant.botId === botIdOf(conn.teamId, values.appId)) {
      await tx.update(messengerConnections).set({ token: encrypt(conn.botToken), health: 'ok', lastError: null, lastErrorAt: null }).where(eq(messengerConnections.id, assistant.id));
    } else await letGo(tx, { userId, actorType: 'user' }, assistant);
  });
  wakeMessengers();
}

/** Notifications, /ordi's answers and the assistant stop together. */
export async function disconnectSlackApp(actor: Pick<Actor, 'userId' | 'actorType'>): Promise<void> {
  await getDb().db.transaction(async (tx) => {
    await tx.delete(slackConnections);
    await writeActivity(tx, { entityType: 'slack_connection', entityId: 'workspace', action: 'deleted', actorId: actor.userId, actorType: actor.actorType });
    const assistant = await liveConnection('slack', tx);
    if (assistant) await letGo(tx, actor, assistant);
  });
  wakeMessengers();
}
