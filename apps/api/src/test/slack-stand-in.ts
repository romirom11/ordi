/**
 * A stand-in for Slack: a local server that answers the Web API as Slack does
 * and records what it is sent, and the calls Slack makes to ordi, signed. The
 * tests point env.slackApiUrl at it, so nothing reaches Slack.
 */
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { hmacSha256 } from '../lib/crypto';

export const TEAM = 'T0ORDI';
export const APP = 'A0ORDI';
export const SIGNING_SECRET = 'slack-signing-secret';
export const BOT_TOKEN = ['xoxb', '100', 'fakeSlackBotToken'].join('-');

export interface SlackCall { method: string; body: Record<string, any>; token: string }
type Answer = { status?: number; body: object; headers?: Record<string, string> } | 'drop';
export const refused = (error: string): Answer => ({ body: { ok: false, error } });

/** A message the app sent, as the chat shows it now. */
export interface ShownMessage { ts: string; channel: string; thread: string | null; text: string; blocks: any[]; buttons: Array<{ text: string; value: string }> }
/** `im`: the person's direct message with the app. */
export interface SlackAccount { id: string; im: string; name: string }

const buttonsOf = (blocks: any[]): ShownMessage['buttons'] => blocks.filter((b) => b.type === 'actions').flatMap((b) => b.elements.map((e: any) => ({ text: e.text.text, value: e.value })));

export class SlackStandIn {
  url = '';
  calls: SlackCall[] = [];
  answers = new Map<string, Answer[]>();
  tokens = new Set([BOT_TOKEN]);
  scopes: string[] = [];
  team = TEAM;
  app = APP;
  /** What the next approval of the app gives out. */
  grant: { token: string; scope: string[] } = { token: BOT_TOKEN, scope: [] };
  shown = new Map<string, ShownMessage>();
  /** By file id: what files.info says and what is behind its address. */
  files = new Map<string, { bytes: Uint8Array; info?: Record<string, unknown> }>();
  /** Every request for a file: its path and whether it carried a token. */
  fetched: Array<{ path: string; token: boolean }> = [];
  /** Answers requests that are no part of Slack: how the e2e suite plays the person. */
  control: ((path: string, body: string) => Promise<unknown> | null) | null = null;
  private n = 0;
  private server: Server;

  constructor() {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
        const path = (req.url ?? '').split('?')[0]!;
        const control = this.control?.(path, Buffer.concat(chunks).toString('utf8'));
        if (control) { void control.then((result) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ result })); }, (e: Error) => { res.writeHead(500); res.end(e.message); }); return; }
        if (path.startsWith('/files/')) { this.serveFile(path, token, res); return; }
        const raw = Buffer.concat(chunks).toString('utf8');
        const body = /json/.test(req.headers['content-type'] ?? '') ? JSON.parse(raw || '{}') : Object.fromEntries(new URLSearchParams(raw));
        this.answer(path.replace('/api/', ''), body, token, res);
      });
    });
  }

  async start(port = 0): Promise<void> {
    await new Promise<void>((resolve) => { this.server.listen(port, '127.0.0.1', resolve); });
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((resolve) => { this.server.close(resolve); });
  }

  reset(): void {
    this.calls = [];
    this.answers.clear();
    this.tokens = new Set([BOT_TOKEN]);
    this.grant = { token: BOT_TOKEN, scope: [] };
    this.team = TEAM;
    this.app = APP;
    this.shown.clear();
    this.files.clear();
    this.fetched = [];
  }

  next(method: string, ...answers: Answer[]): void { this.answers.set(method, [...(this.answers.get(method) ?? []), ...answers]); }
  of(method: string): Record<string, any>[] { return this.calls.filter((c) => c.method === method).map((c) => c.body); }
  /** The words the app sent, with where in the chat. */
  sent(channel?: string): string[] { return this.of('chat.postMessage').filter((b) => !channel || b.channel === channel).map((b) => b.text as string); }
  asking(): ShownMessage[] { return [...this.shown.values()].filter((m) => m.buttons.length); }
  last(): ShownMessage { return [...this.shown.values()].at(-1)!; }

  private serveFile(path: string, token: string, res: ServerResponse): void {
    this.fetched.push({ path, token: !!token });
    const file = this.files.get(path.split('/')[2]!);
    // As Slack does without the right to it: a page to sign in on, and no error.
    if (!file || !this.tokens.has(token) || !this.scopes.includes('files:read')) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end('<html>Sign in</html>'); return; }
    res.writeHead(200, { 'content-type': 'audio/mp4' });
    res.end(file.bytes);
  }

  private answer(method: string, body: Record<string, any>, token: string, res: ServerResponse): void {
    this.calls.push({ method, body, token });
    const say = (value: object, status = 200, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', 'x-oauth-scopes': this.scopes.join(','), ...headers }); res.end(JSON.stringify(value)); };
    const planned = this.answers.get(method)?.shift();
    if (planned === 'drop') { res.destroy(); return; }
    if (planned) { say(planned.body, planned.status, planned.headers); return; }
    if (method === 'oauth.v2.access') {
      this.tokens.add(this.grant.token);
      this.scopes = this.grant.scope;
      say({ ok: true, access_token: this.grant.token, scope: this.grant.scope.join(','), app_id: this.app, team: { id: this.team, name: 'Studio' } });
      return;
    }
    if (method === 'apps.manifest.create') { say({ ok: true, app_id: this.app, credentials: { client_id: 'cid', client_secret: 'cs', signing_secret: SIGNING_SECRET } }); return; }
    if (!this.tokens.has(token)) { say({ ok: false, error: 'invalid_auth' }); return; }
    const needs: Record<string, string> = { 'files.info': 'files:read', 'conversations.replies': 'im:history' };
    if (needs[method] && !this.scopes.includes(needs[method]!)) { say({ ok: false, error: 'missing_scope', needed: needs[method] }); return; }
    switch (method) {
      case 'auth.test': say({ ok: true, team_id: this.team, team: 'Studio', user: 'ordi', user_id: 'U0BOT', bot_id: 'B0BOT' }); return;
      case 'chat.postMessage': {
        const ts = this.ts();
        this.shown.set(ts, { ts, channel: body.channel, thread: body.thread_ts ?? null, text: body.text ?? '', blocks: body.blocks ?? [], buttons: buttonsOf(body.blocks ?? []) });
        say({ ok: true, ts, channel: body.channel });
        return;
      }
      case 'chat.update': {
        const message = this.shown.get(body.ts);
        if (message?.channel !== body.channel) { say({ ok: false, error: 'message_not_found' }); return; }
        Object.assign(message!, { text: body.text ?? '', blocks: body.blocks ?? [], buttons: buttonsOf(body.blocks ?? []) });
        say({ ok: true, ts: body.ts });
        return;
      }
      case 'conversations.replies': { const m = this.shown.get(body.ts); say(m ? { ok: true, messages: [m] } : { ok: false, error: 'thread_not_found' }); return; }
      case 'files.info': {
        const file = this.files.get(body.file);
        say(file ? { ok: true, file: { id: body.file, size: file.bytes.length, url_private_download: `${this.url}/files/${body.file}/clip.mp4`, ...file.info } } : { ok: false, error: 'file_not_found' });
        return;
      }
      default: say({ ok: true });
    }
  }

  /** A time as Slack names messages by, later than the one before. */
  ts(): string { this.n += 1; return `${1_700_000_000 + this.n}.000100`; }

  /* ── What Slack calls ── */

  headers(raw: string, contentType: string, opts: { secret?: string; at?: number } = {}): Record<string, string> {
    const at = String(opts.at ?? Math.floor(Date.now() / 1000));
    return { 'content-type': contentType, 'x-slack-request-timestamp': at, 'x-slack-signature': `v0=${hmacSha256(opts.secret ?? SIGNING_SECRET, `v0:${at}:${raw}`)}` };
  }

  /** A direct message as Slack tells of it. `event` and `outer` change what it says. */
  message(from: SlackAccount, text: string, event: Record<string, unknown> = {}, outer: Record<string, unknown> = {}): { type: string; event: Record<string, any>; event_id: string } & Record<string, any> {
    const ts = this.ts();
    return {
      type: 'event_callback', team_id: TEAM, api_app_id: APP, event_id: `Ev${ts}`, event_time: 1, is_ext_shared_channel: false,
      event: {
        type: 'message', channel_type: 'im', channel: from.im, user: from.id, team: TEAM, ts, client_msg_id: ts, text: text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
        blocks: [{ type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text }] }] }], ...event,
      },
      ...outer,
    };
  }

  /** A press of the button that starts with these words, or of any value, under a message. */
  press(from: SlackAccount, button: string | { value: string }, message = this.asking().at(-1)!, outer: Record<string, unknown> = {}): Record<string, any> {
    const value = typeof button === 'string' ? message.buttons.find((b) => b.text.startsWith(button))!.value : button.value;
    const at = this.ts();
    return {
      type: 'block_actions', team: { id: TEAM, domain: 'studio' }, api_app_id: APP, trigger_id: `tr.${at}`, user: { id: from.id, username: from.name, name: from.name, team_id: TEAM },
      channel: { id: message.channel, name: 'directmessage' }, container: { type: 'message', message_ts: message.ts, channel_id: message.channel },
      message: { ts: message.ts, ...(message.thread ? { thread_ts: message.thread } : {}) }, actions: [{ type: 'button', action_id: 'press_0', block_id: 'b', value, action_ts: at }], ...outer,
    };
  }
}
