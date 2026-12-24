/**
 * The Slack app connected in Settings → Integrations (slack_connections), as
 * the assistant reads it (plan 2026-12-24-006, R21): its token, what it may do
 * and what of its settings has been seen to work. The app posts notifications
 * and takes /ordi whether or not the assistant uses it.
 */
import { getDb, schema, eq, and, desc, isNull, lt, or } from '@ordi/db';
import { SLACK_ASSISTANT_SCOPES, SLACK_VOICE_SCOPE, type SlackAppView } from '@ordi/shared';
import { decrypt } from '../../../lib/crypto';
import { runtimeConfig } from '../../../lib/runtime-config';

const { slackConnections } = schema;
type Reader = Pick<ReturnType<typeof getDb>['db'], 'select'>;
export type SlackConnectionRow = typeof slackConnections.$inferSelect;

export async function slackConnection(reader: Reader = getDb().db): Promise<SlackConnectionRow | null> {
  const [row] = await reader.select().from(slackConnections).orderBy(desc(slackConnections.createdAt)).limit(1);
  return row ?? null;
}

export const slackToken = (row: SlackConnectionRow): string => decrypt(row.botToken as string);

const scopesOf = (row: SlackConnectionRow): string[] => row.scope.split(/[\s,]+/).filter(Boolean);
export const lacks = (scopes: readonly string[], needed: readonly string[]): string[] => needed.filter((s) => !scopes.includes(s));

/** Whether the app has the assistant's part: it was made with it, or was given its scope since. */
export async function appHasAssistant(): Promise<boolean> {
  const row = await slackConnection();
  return !!(await runtimeConfig()).slack?.assistant || (!!row && !lacks(scopesOf(row), SLACK_ASSISTANT_SCOPES).length);
}

export async function slackAppView(): Promise<SlackAppView | null> {
  const row = await slackConnection();
  if (!row) return null;
  return {
    teamName: row.teamName, missingScopes: lacks(scopesOf(row), [...SLACK_ASSISTANT_SCOPES, SLACK_VOICE_SCOPE]),
    signed: !!(await runtimeConfig()).slack?.signingSecret,
    messagesSeenAt: row.messagesSeenAt?.toISOString() ?? null, pressesSeenAt: row.pressesSeenAt?.toISOString() ?? null,
    settingsUrl: `https://api.slack.com/apps${row.appId ? `/${encodeURIComponent(row.appId)}/app-manifest` : ''}`,
  };
}

/** What Slack says the token holds now: an app reinstalled at Slack itself, not from ordi, is told to nobody. */
export async function noteScopes(row: SlackConnectionRow, scopes: string[]): Promise<void> {
  if (scopes.join() !== scopesOf(row).join()) await getDb().db.update(slackConnections).set({ scope: scopes.join(',') }).where(eq(slackConnections.id, row.id));
}

/** Whether what came is of the connected app, as far as it is known which that is. */
export const isFromApp = (row: SlackConnectionRow, from: { team?: string; app?: string }): boolean => from.team === row.teamId && !!from.app && (!row.appId || row.appId === from.app);

/** Something signed came from the app: which app it is, and that this part of its settings works. Written once an hour at most. */
export async function noteSeen(row: SlackConnectionRow, appId: string | undefined, seen: 'messagesSeenAt' | 'pressesSeenAt'): Promise<void> {
  const column = slackConnections[seen];
  await getDb().db.update(slackConnections).set({ [seen]: new Date(), ...(row.appId || !appId ? {} : { appId }) })
    .where(and(eq(slackConnections.id, row.id), or(isNull(column), lt(column, new Date(Date.now() - 3_600_000)), ...(row.appId ? [] : [isNull(slackConnections.appId)]))));
}
