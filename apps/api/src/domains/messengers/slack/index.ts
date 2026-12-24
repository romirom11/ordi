/**
 * Slack as a messenger (plan 2026-12-24-006, U5): direct messages with the
 * app that is connected in Settings → Integrations, through Slack's Web API
 * (docs.slack.dev). What comes in is in read.ts and inbound.ts.
 */
import { SLACK_ASSISTANT_SCOPES } from '@ordi/shared';
import { isTokenDead, slackCall, slackFile, type SlackFailure } from '../../../lib/slack-api';
import { runtimeConfig } from '../../../lib/runtime-config';
import type { Button, MessengerAdapter, OutboundText } from '../adapter';
import { lacks, noteScopes, slackConnection, slackToken } from './install';
import { botIdOf, readSlack, teamAndApp } from './read';
import { MESSAGE_LIMIT, composeSlack, renderSlack } from './render';

const TOKEN_REFUSED = 'Slack no longer accepts the app\'s token. Reconnect Slack in Settings → Integrations.';
const reached = (f: SlackFailure): string => (f.kind === 'refused' && f.retryAfter === null ? `Slack refused it: ${f.error}` : 'Slack could not be reached. Try again in a minute.');
const lacking = (scopes: string[]): string => `The Slack app has not been given ${scopes.join(', ')}. Update its settings at Slack and connect it again.`;

/** Presses are never kept for later at Slack: one that did not reach ordi was shown to the person as failed. */
const NO_BACKLOG = { waiting: 0, failedAt: null };

/* ── Blocks ── */

const SECTION_MAX = 3000;

/** The text as sections, each within what Slack takes, cut between lines. */
function sections(text: string, type: 'mrkdwn' | 'plain_text'): object[] {
  const parts: string[] = [];
  for (const line of text.split('\n').flatMap((l) => l.match(new RegExp(`[\\s\\S]{1,${SECTION_MAX}}`, 'g')) ?? [''])) {
    const last = parts.at(-1);
    if (last !== undefined && last.length + 1 + line.length <= SECTION_MAX) parts[parts.length - 1] = `${last}\n${line}`;
    else parts.push(line);
  }
  // `verbatim`: Slack looks for no addresses, channels or names by itself.
  return parts.filter((p) => p.trim()).map((p) => ({ type: 'section', text: type === 'mrkdwn' ? { type, text: p, verbatim: true } : { type, text: p, emoji: false } }));
}

const rows = (buttons: Button[][]): object[] => buttons.map((row) => ({
  type: 'actions', elements: row.map((b, i) => ({ type: 'button', action_id: `press_${i}`, value: b.id, text: { type: 'plain_text', text: b.text.length > 75 ? `${b.text.slice(0, 74)}…` : b.text, emoji: false } })),
}));

/** One message sent or changed. With buttons it is made of blocks; refused for them, so not done, the same words without markup. */
async function post(token: string, method: 'chat.postMessage' | 'chat.update', text: OutboundText, buttons: Button[][], rest: Record<string, unknown>) {
  const call = (blocks: object[], words: string) => slackCall<{ ts?: string }>(token, method, {
    ...rest, blocks, link_names: false, parse: 'none', ...(method === 'chat.postMessage' ? { unfurl_links: false, unfurl_media: false } : {}),
    // Read out by screen readers and shown in notifications; too long for one, Slack makes it from the blocks.
    ...(words.length <= MESSAGE_LIMIT || !blocks.length ? { text: words } : {}),
  });
  const res = await call(buttons.length ? [...sections(text.html, 'mrkdwn'), ...rows(buttons)] : [], text.html);
  return buttons.length && !res.ok && res.kind === 'refused' && res.error.startsWith('invalid_blocks')
    ? call([...sections(text.plain, 'plain_text'), ...rows(buttons)], text.plain.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')) : res;
}

/** What Slack answers when there is no such thread to answer in. */
const NO_THREAD = new Set(['thread_not_found', 'invalid_thread_ts', 'cannot_reply_to_message', 'message_not_found', 'restricted_action_non_threadable_channel']);
const CLOSED = new Set(['channel_not_found', 'is_archived', 'messages_tab_disabled', 'cannot_dm_bot', 'user_disabled', 'not_in_channel']);
/** Said of the app or the network and not of the message: it may still be changed. */
const NOT_THE_MESSAGE = new Set(['missing_scope', 'no_permission', 'org_login_required', 'accesslimited', 'team_added_to_org', 'update_failed']);

export const slack: MessengerAdapter = {
  provider: 'slack',
  modes: ['webhook'],
  webhookPath: '/api/v1/integrations/slack/events',
  threads: true,
  commands: {
    en: { new: '“new”', stop: '“stop”', help: '“help”', suggestionsOn: '“suggestions on”', suggestionsOff: '“suggestions off”' },
    uk: { new: '«нова»', stop: '«стоп»', help: '«допомога»', suggestionsOn: '«увімкни підказки»', suggestionsOff: '«вимкни підказки»' },
  },

  async installed() {
    const row = await slackConnection();
    if (!row) return { ok: false, error: 'No Slack app is connected. Connect it in Settings → Integrations first.' };
    // Without it nothing that comes from Slack can be believed, so nothing would be answered.
    if (!(await runtimeConfig()).slack?.signingSecret) return { ok: false, error: 'ordi does not have the signing secret of the Slack app. Enter it in Settings → Integrations → Slack.' };
    return { ok: true, token: slackToken(row) };
  },

  async identify(token) {
    const res = await slackCall<{ team_id?: string; team?: string; user?: string }>(token, 'auth.test');
    if (!res.ok) return { ok: false, error: isTokenDead(res) ? TOKEN_REFUSED : reached(res) };
    const row = await slackConnection();
    if (!row || row.teamId !== res.result.team_id) return { ok: false, error: TOKEN_REFUSED };
    if (res.scopes) await noteScopes(row, res.scopes);
    const missing = lacks(res.scopes ?? row.scope.split(','), SLACK_ASSISTANT_SCOPES);
    if (missing.length) return { ok: false, error: lacking(missing) };
    if (!row.appId) return { ok: false, error: 'ordi does not know which Slack app this is yet. Connect Slack again in Settings → Integrations.' };
    return { ok: true, bot: { id: botIdOf(row.teamId, row.appId), name: res.result.team ?? row.teamName, username: res.result.user || 'ordi' } };
  },

  // Slack has no way to hand a code over with the link: the person sends it.
  openUrl(bot) {
    const { team, app } = teamAndApp(bot.id);
    return `https://slack.com/app_redirect?${new URLSearchParams({ app, team }).toString()}`;
  },

  // Where Slack sends to is part of the app's own settings, and nothing of it is changed from here.
  usePolling: async () => ({ ok: true }),
  useWebhook: async () => ({ ok: true }),

  async checkWebhook(token) {
    const res = await slackCall(token, 'auth.test');
    if (!res.ok) return isTokenDead(res) ? { ok: false, backlog: NO_BACKLOG, kind: 'token', error: TOKEN_REFUSED } : { ok: false, backlog: NO_BACKLOG, kind: 'unreachable', error: res.error };
    const row = await slackConnection();
    if (row && res.scopes) await noteScopes(row, res.scopes);
    const missing = res.scopes ? lacks(res.scopes, SLACK_ASSISTANT_SCOPES) : [];
    return missing.length ? { ok: false, backlog: NO_BACKLOG, kind: 'refused', error: lacking(missing) } : { ok: true, backlog: NO_BACKLOG };
  },

  poll: async () => ({ ok: false, kind: 'unreachable', error: 'Slack sends its messages itself', afterSeconds: null }),

  read: readSlack,
  fetchFile: slackFile,
  render: renderSlack,
  compose: composeSlack,

  async send(token, chatId, text, buttons, thread) {
    let res = await post(token, 'chat.postMessage', text, buttons ?? [], { channel: chatId, ...(thread ? { thread_ts: thread } : {}) });
    if (thread && !res.ok && res.kind === 'refused' && NO_THREAD.has(res.error)) res = await post(token, 'chat.postMessage', text, buttons ?? [], { channel: chatId });
    if (res.ok) return { ok: true, messageId: res.result.ts ?? null };
    if (res.kind === 'not_connected') return { ok: false, kind: 'retry', afterSeconds: null, error: res.error };
    if (res.kind === 'unknown') return { ok: false, kind: 'unknown', error: res.error };
    if (res.retryAfter !== null) return { ok: false, kind: 'retry', afterSeconds: res.retryAfter, error: res.error };
    return { ok: false, kind: 'refused', gone: CLOSED.has(res.error), error: res.error };
  },

  async edit(token, chatId, messageId, text, buttons) {
    const res = await post(token, 'chat.update', text, buttons, { channel: chatId, ts: messageId });
    if (res.ok) return { ok: true };
    if (res.kind === 'refused' && res.retryAfter === null && !isTokenDead(res) && !NOT_THE_MESSAGE.has(res.error)) return { ok: false, kind: 'gone', error: res.error };
    return { ok: false, kind: 'again', afterSeconds: res.kind === 'refused' ? res.retryAfter : null, error: res.error };
  },

  /** Slack changes a message only as a whole: what it shows is read, and put back without its buttons. */
  async dropButtons(token, chatId, messageId) {
    const found = await slackCall<{ messages?: Array<{ ts?: string; text?: string; blocks?: Array<{ type?: string }> }> }>(token, 'conversations.replies', { channel: chatId, ts: messageId, oldest: messageId, latest: messageId, inclusive: true, limit: 1 }, { timeoutMs: 5_000, form: true });
    const message = found.ok ? found.result.messages?.find((m) => m.ts === messageId) : undefined;
    if (!message?.blocks?.some((b) => b.type === 'actions')) return;
    await slackCall(token, 'chat.update', { channel: chatId, ts: messageId, text: message.text ?? '', blocks: message.blocks.filter((b) => b.type !== 'actions') }, { timeoutMs: 5_000 });
  },

  /** The press was answered when it came in. A line stays on the screen until the person looks away, so only what nothing else says is said. */
  async answerPress(token, pressId, text, opts) {
    const [channel, user, thread] = pressId.split('|');
    if (text && !opts?.passing) await slackCall(token, 'chat.postEphemeral', { channel, user, text, ...(thread ? { thread_ts: thread } : {}) }, { timeoutMs: 5_000 });
  },

  /** Slack's sign belongs to a thread and opens it for the person: outside of one there is none. It goes by itself with the answer. */
  async typing(token, chatId, { thread, locale }) {
    if (thread) await slackCall(token, 'assistant.threads.setStatus', { channel_id: chatId, thread_ts: thread, status: locale === 'uk' ? 'працює над цим…' : 'is working on it…' }, { timeoutMs: 5_000 });
  },
};
