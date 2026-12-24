/**
 * What Slack sends, read for the messenger layer (plan 2026-12-24-006, U5):
 * a direct message (docs.slack.dev/reference/events/message.im) and a press of
 * a button (docs.slack.dev/reference/interaction-payloads/block_actions-payload).
 *
 * Only a person of the connected workspace, in their own direct message with
 * the app, is read. Everything else is nothing: another workspace or app, a
 * channel or a group, a bot, this one too, an edit, a deletion.
 */
import type { Inbound, InboundMessage, InboundPress, Recording } from '../adapter';

/** The bot of the layer is one app in one workspace: "T123/A456". */
export const botIdOf = (teamId: string, appId: string): string => `${teamId}/${appId}`;
export const teamAndApp = (botId: string): { team: string; app: string } => { const [team = '', app = ''] = botId.split('/'); return { team, app }; };

interface RichElement {
  type: string; text?: string; url?: string; user_id?: string; usergroup_id?: string; channel_id?: string; name?: string; unicode?: string; range?: string; fallback?: string; value?: string;
  style?: unknown; indent?: number; offset?: number; border?: number; elements?: RichElement[];
}
interface Attachment { is_share?: boolean; is_msg_unfurl?: boolean; text?: string; fallback?: string; author_name?: string; author_subname?: string }
/** `subtype` tells a clip recorded in Slack from a file; `user` made it, and stays its owner when somebody else shares it on. */
interface SlackFile { id?: string; user?: string; mimetype?: string; subtype?: string; duration_ms?: number; size?: number }
interface MessageEvent {
  type: string; subtype?: string; channel_type?: string; channel?: string; user?: string; text?: string; ts?: string; thread_ts?: string; hidden?: boolean;
  bot_id?: string; app_id?: string; bot_profile?: unknown;
  team?: string; user_team?: string; source_team?: string;
  blocks?: RichElement[]; attachments?: Attachment[]; files?: SlackFile[];
}
export interface EventCallback {
  type: string; team_id?: string; enterprise_id?: string; context_enterprise_id?: string | null; api_app_id?: string; event_id?: string; is_ext_shared_channel?: boolean; event?: MessageEvent;
}
export interface BlockActions {
  type: string; team?: { id?: string } | null; api_app_id?: string; trigger_id?: string;
  user?: { id?: string; username?: string; name?: string; team_id?: string }; channel?: { id?: string };
  container?: { type?: string; channel_id?: string; message_ts?: string; thread_ts?: string };
  message?: { ts?: string; thread_ts?: string };
  actions?: Array<{ type?: string; value?: string; action_ts?: string }>;
}

/* ── Text ── */

const unescape = (text: string): string => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const withAddress = (label: string | undefined, url: string): string => (!label || url.replace(/^(https?:\/\/|mailto:)/, '').replace(/\/$/, '') === label.replace(/^https?:\/\//, '').replace(/\/$/, '') ? url.replace(/^mailto:/, '') : `${label} (${url})`);

/** Slack's mrkdwn as the plain text it stands for. */
function plain(mrkdwn: string): string {
  return unescape(mrkdwn.replace(/<([^<>|]*)(?:\|([^<>]*))?>/g, (_whole, target: string, label?: string) => {
    if (target.startsWith('@') || target.startsWith('#')) return label ? `${target[0]}${label.replace(/^[@#]/, '')}` : target;
    if (target.startsWith('!')) return label ?? `@${target.slice(1).split('^')[0]}`;
    return withAddress(label, target);
  }));
}

function emoji(e: RichElement): string {
  try {
    return e.unicode ? String.fromCodePoint(...e.unicode.split('-').map((hex) => parseInt(hex, 16))) : `:${e.name}:`;
  } catch { return `:${e.name}:`; }
}

const inline = (elements: RichElement[] = []): string => elements.map((e) => {
  switch (e.type) {
    case 'text': return e.text ?? '';
    case 'link': return withAddress(e.text, e.url ?? '');
    case 'user': return `@${e.user_id}`;
    case 'usergroup': return `@${e.usergroup_id}`;
    case 'channel': return `#${e.channel_id}`;
    case 'emoji': return emoji(e);
    case 'broadcast': return `@${e.range}`;
    case 'date': return e.fallback ?? '';
    default: return e.value ?? '';
  }
}).join('');

const tidy = (parts: string[]): string => parts.map((p) => p.replace(/\n+$/, '')).join('\n').replace(/\n{3,}/g, '\n\n').trim();

/** What the person wrote, apart from what they set as a quote: that is somebody else's text. */
function wordsAndQuotes(event: MessageEvent): { own: string; quoted: string } {
  const own: string[] = [];
  const quoted: string[] = [];
  const rich = (event.blocks ?? []).filter((b) => b.type === 'rich_text');
  for (const e of rich.flatMap((b) => b.elements ?? [])) {
    // Inside a quote a list and a block of code stand apart, with the quote's border.
    const to = e.type === 'rich_text_quote' || e.border ? quoted : own;
    if (e.type === 'rich_text_list') {
      to.push((e.elements ?? []).map((item, i) => `${'  '.repeat(e.indent ?? 0)}${e.style === 'ordered' ? `${(e.offset ?? 0) + i + 1}.` : '-'} ${inline(item.elements)}`).join('\n'));
    } else if (e.type === 'rich_text_preformatted') to.push(`\`\`\`\n${inline(e.elements)}\n\`\`\``);
    else to.push(inline(e.elements));
  }
  if (!rich.length) {
    let rest = false;
    for (const line of (event.text ?? '').split('\n')) {
      const quote = /^\s*&gt;(&gt;&gt;)?\s?(.*)$/.exec(line);
      if (quote?.[1]) rest = true;
      if (quote || rest) quoted.push(plain(quote ? quote[2]! : line));
      else own.push(plain(line));
    }
  }
  return { own: tidy(own), quoted: tidy(quoted) };
}

/* ── A message ── */

/** The one recording of a message; several of them, or one among other files, are files. Only a clip its sender recorded speaks for them. */
function recordingOf(files: SlackFile[], sender: string): Recording | null {
  const [f] = files;
  const clip = f?.subtype === 'slack_audio' || f?.subtype === 'slack_video';
  if (files.length !== 1 || !f?.id || !(clip || f.mimetype?.startsWith('audio/'))) return null;
  return { file: f.id, mime: f.mimetype ?? '', seconds: Math.round((f.duration_ms ?? 0) / 1000), bytes: f.size ?? null, spoken: clip && f.user === sender };
}

/** A command is a whole message of a few words: Slack keeps "/new" for its own commands. */
const COMMANDS: Array<[RegExp, string]> = [
  [/^\/?(new|new conversation|нова|нова розмова)[.!]?$/i, '/new'], [/^\/?(stop|стоп|зупини|зупинись)[.!]?$/i, '/stop'], [/^\/?(help|допомога)[.!?]?$/i, '/help'],
  [/^\/?(suggestions[ _]on|turn (on suggestions|suggestions on)|(увімкни|ввімкни|увімкнути) підказки|підказки увімкни)[.!]?$/i, '/suggestions_on'],
  [/^\/?(suggestions[ _]off|turn (off suggestions|suggestions off)|(вимкни|вимкнути) підказки|підказки вимкни)[.!]?$/i, '/suggestions_off'],
];

/** What a message may be besides a plain one: with a file, or shown in the chat too from its thread. */
const SUBTYPES = new Set([undefined, 'file_share', 'thread_broadcast']);

/** Whether anything of this is of a workspace that is not ours. An enterprise's own id may stand for its workspace. */
const foreign = (team: string, enterprise: string | null | undefined, teams: Array<string | undefined>): boolean => teams.some((t) => !!t && t !== team && t !== enterprise);

function readMessage(payload: EventCallback, bot: { team: string; app: string }): InboundMessage | null {
  const event = payload.event;
  if (payload.team_id !== bot.team || payload.api_app_id !== bot.app || !payload.event_id) return null;
  if (event?.type !== 'message' || event.channel_type !== 'im' || !SUBTYPES.has(event.subtype) || event.hidden) return null;
  if (!event.user || event.user === 'USLACKBOT' || event.bot_id || event.app_id || event.bot_profile) return null;
  if (payload.is_ext_shared_channel || foreign(bot.team, payload.enterprise_id ?? payload.context_enterprise_id, [event.team, event.user_team, event.source_team])) return null;
  if (!event.channel || !event.ts || !/^\d+\.\d+$/.test(event.ts)) return null;

  const { own, quoted } = wordsAndQuotes(event);
  const passedOn = [
    ...(quoted ? [{ text: quoted, from: null }] : []),
    ...(event.attachments ?? []).filter((a) => a.is_share || a.is_msg_unfurl).map((a) => ({ text: plain(a.text || a.fallback || '').trim(), from: a.author_name || a.author_subname || null })),
  ].filter((q) => q.text);
  const other = passedOn.length ? {
    text: passedOn.map((q) => (passedOn.length > 1 && q.from ? `${q.from}:\n${q.text}` : q.text)).join('\n\n'),
    from: passedOn.length === 1 ? passedOn[0]!.from : null,
  } : null;
  const files = event.files ?? [];
  const recording = recordingOf(files, event.user);
  const thread = event.thread_ts && event.thread_ts !== event.ts ? event.thread_ts : null;
  const command = other || files.length ? undefined : COMMANDS.find(([words]) => words.test(own))?.[1];
  return {
    updateId: payload.event_id, place: event.ts, chatId: event.channel, thread, messageId: event.ts, replyTo: thread,
    // Who they are Slack tells only to an app that may read the whole directory: the id is what is sure.
    user: { id: event.user, name: event.user, username: null, language: null },
    kind: recording ? 'voice' : files.length ? 'file' : 'text',
    ...(recording ? { recording } : {}),
    text: command ?? (own || other?.text || ''),
    forwardedFrom: !own && other ? { name: other.from } : null,
    quoted: own ? other : null,
  };
}

/* ── A press ── */

function readPress(payload: BlockActions, bot: { team: string; app: string }): InboundPress | null {
  const { user, container } = payload;
  const action = payload.actions?.[0];
  const chatId = payload.channel?.id ?? container?.channel_id;
  const messageId = payload.message?.ts ?? container?.message_ts;
  if (payload.team?.id !== bot.team || payload.api_app_id !== bot.app || !user?.id || (user.team_id && user.team_id !== bot.team)) return null;
  if (action?.type !== 'button' || !action.value || !payload.trigger_id || !chatId || !messageId) return null;
  const root = payload.message?.thread_ts ?? container?.thread_ts;
  const name = user.username ?? user.name ?? null;
  return {
    updateId: `press:${payload.trigger_id}`, place: /^\d+\.\d+$/.test(action.action_ts ?? '') ? action.action_ts! : String(Date.now() / 1000), kind: 'press', chatId, button: action.value, messageId,
    user: { id: user.id, name: name ?? user.id, username: null, language: null },
    pressId: [chatId, user.id, root && root !== messageId ? root : ''].join('|'),
  };
}

export function readSlack(update: unknown, bot: { id: string }): Inbound | null {
  const payload = update as { type?: string } | null;
  const to = teamAndApp(bot.id);
  if (!to.team || !to.app) return null;
  if (payload?.type === 'event_callback') return readMessage(payload as EventCallback, to);
  if (payload?.type === 'block_actions') return readPress(payload as BlockActions, to);
  return null;
}
