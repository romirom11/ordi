/**
 * ordi's suggestions in a messenger (plan 2026-12-24-006, R19), for a person
 * who switched them on. The engine gives out the day's places by the person's
 * limit, hours and switches; each place given today and not seen yet becomes
 * one message, once. Yesterday's are never sent late: they compete for today's
 * places like everywhere else.
 *
 * Whether it may still be sent is asked as it is sent (suggestion-message.ts),
 * and once more at every press: access, the fact, and what the button stood
 * for. A decision goes the app's own way, and the message then shows how the
 * suggestion stands, wherever that was decided (`followSuggestions`).
 * No model is asked for any of this.
 */
import { getDb, schema, eq, and, isNotNull, isNull, sql } from '@ordi/db';
import { ulid } from 'ulid';
import { MESSENGER_NAMES, type MessengerProvider, type SuggestionSnooze } from '@ordi/shared';
import { env } from '../../env';
import { ApiException } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { runInRequest } from '../../core/request-client';
import { loadSettings } from '../assistant/settings';
import { byWeight, openDay, placeKey } from '../suggestions/engine';
import { acceptSuggestion, dismissSuggestion, markSeen, snoozeSuggestion } from '../suggestions/service';
import { mySettings, workspaceRules } from '../suggestions/settings';
import { show } from './edit';
import { heldBack } from './outbox';
import { inSeconds, setMessage, type ButtonRow, type MessageRow } from './shown';
import { errorKind, type ConnectionRow } from './store';
import { clock, drawElsewhere, drawEnding, drawSuggestion, loadOffer, newsOf, reachOf, runsHere, SNOOZES, standing, type Offer, type SuggestionMessageView, type SuggestionNote } from './suggestion-message';
import { botLocale, say, type BotLocale } from './words';

const { messengerLinks, messengerMessages, suggestions, users } = schema;

/** A press taken this long ago and still without a decision lost its process. */
const LOST_SECONDS = 60;
/** How long one worker has to change a message before another may. */
const EDIT_SECONDS = 60;
/** An accepted one with no outcome after this long: nobody knows (suggestions/service.ts). */
const OUTCOME_LOST_MINUTES = 15;

/* ── Sending ── */

/** Writes a message for each of today's places whose person wants them here and has not seen it. Answers whether there was any. */
export async function offerSuggestions(connection: ConnectionRow): Promise<boolean> {
  const { db } = getDb();
  const rows = await db.select({ suggestion: suggestions, linkId: messengerLinks.id, chatId: messengerLinks.chatId, timezone: users.timezone, settings: users.suggestionSettings })
    .from(messengerLinks).innerJoin(users, eq(users.id, messengerLinks.userId)).innerJoin(suggestions, eq(suggestions.userId, users.id))
    .where(and(
      eq(messengerLinks.provider, connection.provider), eq(messengerLinks.botId, connection.botId), eq(messengerLinks.suggestions, true), eq(users.isActive, true),
      eq(suggestions.status, 'open'), isNull(suggestions.seenAt), isNotNull(suggestions.shownOn),
      // Once a day to a person, whichever messenger brought it, linked still or not. What did not reach them in the other comes to this one.
      sql`not exists (select 1 from suggestion_deliveries d where d.user_id = ${users.id} and d.suggestion_id = ${suggestions.id} and d.day = ${suggestions.shownOn})`,
      sql`not exists (select 1 from messenger_messages m left join messenger_links l on l.id = m.link_id
        where m.suggestion_id = ${suggestions.id} and m.key = 'suggestion:' || ${suggestions.id} || ':' || ${suggestions.shownOn}
          and ((m.provider = ${messengerLinks.provider} and m.chat_id = ${messengerLinks.chatId}) or (l.user_id = ${users.id} and m.status in ('pending', 'sending'))))`,
    ));
  if (!rows.length) return false;
  const [ws, now] = [await workspaceRules(), clock.now()];
  const today = rows.filter((r) => r.suggestion.shownOn === openDay(r, ws, now)).sort((a, b) => byWeight(a.suggestion, b.suggestion));
  if (!today.length) return false;
  await db.insert(messengerMessages).values(today.map(({ suggestion: s, linkId, chatId }, part) => ({
    id: ulid(), provider: connection.provider, botId: connection.botId, chatId, linkId, key: placeKey(s.id, s.shownOn!), kind: 'suggestion', suggestionId: s.id, view: 'question', part,
  }))).onConflictDoNothing({ target: [messengerMessages.provider, messengerMessages.chatId, messengerMessages.key] });
  return true;
}

const hour = (h: number): string => `${String(h).padStart(2, '0')}:00`;

/** What switching them on in the chat answers: how many, when, and what will not come. */
export async function suggestionsOnText(userId: string, locale: BotLocale, words: Record<string, string>, before: MessengerProvider[]): Promise<string> {
  const [mine, ws, { messengerAmounts }] = await Promise.all([mySettings(userId), workspaceRules(), loadSettings()]);
  if (!mine.enabled || !ws.enabled) return say(locale, 'suggestionsNowhere', { link: `${env.appUrl.replace(/\/+$/, '')}/profile` });
  const on = say(locale, 'suggestionsOn', { ...words, limit: String(mine.dailyLimit), from: hour(mine.fromHour), to: hour(mine.toHour) });
  return [
    on, ...(before.length ? [say(locale, 'suggestionsMoved', { other: before.map((p) => MESSENGER_NAMES[p]).join(', ') })] : []),
    ...(messengerAmounts ? [] : [say(locale, 'suggestionsNoAmounts')]),
  ].join('\n\n');
}

/* ── What the message shows ── */

/** The views that say a press waits for its answer. */
const PRESSED: readonly string[] = ['deciding', 'running', 'late', 'redo'] satisfies SuggestionMessageView[];
const ENDED: readonly string[] = ['snoozed', 'dismissed'] satisfies SuggestionMessageView[];

/** How the suggestion stands, as `standing` says it. */
const STANDING = sql`case
  when s.status = 'accepted' then case when s.outcome = 'done' then 'done'
    when s.outcome = 'unknown' or s.decided_at < now() - make_interval(mins => ${OUTCOME_LOST_MINUTES}) then 'unknown' else 'running' end
  else s.status end`;

/** A later message about the same one. */
const NEWER = sql`select 1 from messenger_messages n where n.suggestion_id = m.suggestion_id and n.link_id = m.link_id and n.status = 'sent' and n.created_at > m.created_at`;

/** Brings the messages up to what became of their suggestions. */
export async function followSuggestions(connection: ConnectionRow): Promise<void> {
  const { db } = getDb();
  for (;;) {
    const due = await db.execute(sql`
      update messenger_messages set next_attempt_at = ${inSeconds(EDIT_SECONDS)} where id in (
        select m.id from messenger_messages m
        join suggestions s on s.id = m.suggestion_id
        where m.status = 'sent' and m.provider = ${connection.provider} and m.bot_id = ${connection.botId}
          and m.external_message_id is not null and m.next_attempt_at <= now()
          and m.view not in ('done', 'resolved', 'replaced', 'elsewhere')
          -- An ending stays, unless it was taken back in ordi. One put off until now comes with a message of its own instead.
          and (m.view not in ('snoozed', 'dismissed') or (s.status = 'open' and s.snoozed_until is null and not exists (${NEWER})))
          and (m.view in ('redo', 'late', 'snoozed', 'dismissed')
            -- The second question lapses with its buttons; what became of the suggestion is looked at before that, all the time.
            or (m.view = 'confirm' and not exists (select 1 from messenger_buttons b where b.message_id = m.id and b.used_at is null and b.expires_at > now()))
            or (${STANDING} <> 'open' and m.view <> ${STANDING})
            or (${STANDING} = 'open' and (m.view = 'running' or (m.view = 'deciding' and m.updated_at < now() - make_interval(secs => ${LOST_SECONDS}))))
            -- It was tried in ordi and did not work: the message says why, as it does after a press here.
            or (${STANDING} = 'open' and m.view = 'question' and s.error is not null and s.updated_at > m.updated_at)
            or exists (${NEWER}))
        order by m.next_attempt_at limit 10 for update of m skip locked)
      returning id`) as unknown as { id: string }[];
    if (!due.length) return;
    await Promise.all(due.map(({ id }) => follow(connection, id).catch((e: unknown) => {
      logger.error({ ...errorKind(e), messageId: id }, 'messenger suggestion not updated');
    })));
  }
}

async function follow(connection: ConnectionRow, messageId: string): Promise<void> {
  const { db } = getDb();
  const [message] = await db.select().from(messengerMessages).where(eq(messengerMessages.id, messageId));
  if (!message) return;
  const o = await heldBack(connection, message) ? null : await loadOffer(message);
  // Its person may read nothing of it there now. Asked again later: access may come back.
  if (!o) { await setMessage(messageId, { nextAttemptAt: inSeconds(600) }); return; }
  const now = standing(o.own.view);
  // Decided in ordi, and the message was deleted here: nobody waits for a word about it, unless they pressed it.
  if (now !== 'open') return show(connection, message, drawEnding(o, now), { quiet: !PRESSED.includes(message.view!) });
  const [newer] = await db.select({ id: messengerMessages.id }).from(messengerMessages).where(and(
    eq(messengerMessages.suggestionId, message.suggestionId!), eq(messengerMessages.linkId, message.linkId!), eq(messengerMessages.status, 'sent'), sql`${messengerMessages.createdAt} > (select created_at from messenger_messages where id = ${messageId})`,
  )).limit(1);
  if (newer) return show(connection, message, drawEnding(o, 'replaced'));
  const note: SuggestionNote | null = message.view === 'deciding' ? 'interrupted' : message.view === 'confirm' ? 'lapsed' : message.view === 'late' ? 'late' : null;
  return show(connection, message, await drawSuggestion(o, { note }), { quiet: ENDED.includes(message.view!) });
}

/* ── A press ── */

/** Carries out a press that approvals.ts took: its button is used up, whatever happens here. */
export async function pressSuggestion(connection: ConnectionRow, message: MessageRow, button: ButtonRow): Promise<void> {
  // Asked again here: the press may have waited, and what it starts cannot always be taken back.
  if (await heldBack(connection, message)) return setMessage(message.id, { view: 'redo', nextAttemptAt: sql`now()` }).then(() => {});
  const o = await loadOffer(message);
  if (!o) return show(connection, message, drawElsewhere(message, await localeOf(message)));
  const again = async (note: SuggestionNote | null = null, from: Offer | null = null): Promise<void> => {
    const fresh = from ?? await loadOffer(message);
    if (!fresh) return show(connection, message, drawElsewhere(message, o.locale));
    const now = standing(fresh.own.view);
    return show(connection, message, now === 'open' ? await drawSuggestion(fresh, { note }) : drawEnding(fresh, now));
  };
  if (o.own.view.status !== 'open') return again(null, o);
  const id = message.suggestionId!;
  // They have read it, whatever they do next.
  await markSeen(o.actor, [id], clock.now());
  if (button.action === 'back') return again(null, o);
  if (button.action !== 'run' && button.action !== 'confirm') {
    // It has become news: putting off or away what the person has not read would silence it.
    if (button.fingerprint !== newsOf(o)) return again('changed', o);
    if (button.action === 'later') return show(connection, message, await drawSuggestion(o, { later: true }));
    const until = SNOOZES.find((s) => s === button.action);
    await asPerson(connection, o, () => (until ? snoozeSuggestion(o.actor, id, until satisfies SuggestionSnooze, clock.now()) : dismissSuggestion(o.actor, id, clock.now())));
    return again();
  }
  const action = o.own.view.actions.find((a) => a.id === button.suggestionAction && runsHere(a));
  const reach = action && await reachOf(o, action, button.fingerprint);
  if (!action || !reach || reach.fingerprint !== button.fingerprint) return again('changed', o);
  if (reach.outgoing && button.action !== 'confirm') return show(connection, message, await drawSuggestion(o, { sure: { action, reach } }));
  let changed = false;
  try {
    await asPerson(connection, o, () => acceptSuggestion(o.actor, id, { action: action.id, rev: action.rev! }, clock.now(), { strict: true }));
  } catch (e) {
    // Decided or changed in the moment between: what it is now is shown instead.
    if (!(e instanceof ApiException)) throw e;
    changed = e.code === 'version_conflict';
  }
  return again(changed ? 'changed' : null);
}

/** The app's own path, with the messenger's name beside the person's in the activity log. */
const asPerson = <T>(connection: ConnectionRow, o: Offer, fn: () => Promise<T>): Promise<T> =>
  runInRequest({ client: { actorId: o.actor.userId, label: MESSENGER_NAMES[connection.provider as MessengerProvider] ?? connection.provider }, originRunId: null }, fn);

async function localeOf(message: MessageRow): Promise<BotLocale> {
  const [row] = await getDb().db.select({ locale: users.locale }).from(messengerLinks).innerJoin(users, eq(users.id, messengerLinks.userId)).where(eq(messengerLinks.id, message.linkId!));
  return botLocale(row?.locale);
}
