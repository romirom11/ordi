/**
 * A stand-in for the Telegram Bot API: a local server that keeps updates and
 * offsets as Telegram does, records what it is sent, and fails on request.
 * The tests point env.telegramApiUrl at it, so nothing reaches Telegram.
 */
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export const BOT_TOKEN = `700100200:${'AAEfakeBotToken_'.repeat(3)}`;
export const OTHER_BOT_TOKEN = `700100999:${'AAEotherBotToken'.repeat(3)}`;

export interface BotCall { method: string; body: Record<string, any>; token: string }
const PIECE = 64 * 1024;
type Answer = { status: number; body: unknown } | 'drop';

export const refusal = (code: number, description: string, parameters?: object): Answer => ({ status: code, body: { ok: false, error_code: code, description, ...(parameters ? { parameters } : {}) } });

/** A message the bot sent, as the chat shows it now. */
export interface ShownMessage { id: number; chatId: string; text: string; buttons: Array<{ text: string; callback_data: string }> }

export interface TelegramAccount { id: number; name: string; username?: string; language?: string }

const buttonsOf = (body: Record<string, any>): ShownMessage['buttons'] => (body.reply_markup?.inline_keyboard ?? []).flat();

export class TelegramStandIn {
  url = '';
  calls: BotCall[] = [];
  /** What the next calls of a method answer, in order. */
  answers = new Map<string, Answer[]>();
  webhook: { url: string; secret: string } | null = null;
  webhookInfo: Record<string, unknown> = {};
  /** What the bot's messages show now, by the id Telegram gave them. */
  shown = new Map<number, ShownMessage>();
  /** What people sent, by its file id: served at its path. `size` is what getFile says of it. */
  files = new Map<string, { path: string; bytes: Uint8Array; size?: number; redirect?: string }>();
  /** The paths of files that were asked for, without the token. */
  fetched: string[] = [];
  /** How much of files was handed over. */
  served = 0;
  /** While set, no file is served before it resolves. */
  holdFiles: Promise<void> | null = null;
  private updates: Array<{ update_id: number } & Record<string, any>> = [];
  private nextUpdate = 5000;
  private nextMessage = 100;
  private server: Server;
  private open = new Set<ServerResponse>();

  constructor() {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const [, by = '', path] = /^\/file\/bot([^/]+)\/(.+)$/.exec(req.url ?? '') ?? [];
        if (path) { void this.serveFile(by, path, res); return; }
        const [, token = '', method = ''] = /^\/bot([^/]+)\/(\w+)$/.exec(req.url ?? '') ?? [];
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, any>;
        void this.answer(token, method, body, res);
      });
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => { this.server.listen(0, '127.0.0.1', resolve); });
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    for (const res of this.open) res.destroy();
    this.server.closeAllConnections();
    await new Promise((resolve) => { this.server.close(resolve); });
  }

  reset(): void {
    this.calls = [];
    this.answers.clear();
    this.updates = [];
    this.webhook = null;
    this.webhookInfo = {};
    this.shown.clear();
    this.files.clear();
    this.fetched = [];
    this.served = 0;
    this.holdFiles = null;
  }

  private async serveFile(token: string, path: string, res: ServerResponse): Promise<void> {
    this.fetched.push(path);
    await this.holdFiles;
    const file = [...this.files.values()].find((f) => f.path === path);
    if (!file || ![BOT_TOKEN, OTHER_BOT_TOKEN].includes(token)) { res.writeHead(404); res.end(); return; }
    if (file.redirect) { res.writeHead(302, { location: file.redirect }); res.end(); return; }
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    // Piece by piece, no faster than it is read: what nobody reads is not handed over.
    const closed = new Promise<void>((resolve) => { res.once('close', resolve); });
    for (let at = 0; at < file.bytes.length && !res.destroyed; at += PIECE) {
      const piece = file.bytes.subarray(at, at + PIECE);
      this.served += piece.length;
      if (!res.write(piece)) await Promise.race([closed, new Promise<void>((resolve) => { res.once('drain', resolve); })]);
    }
    res.end();
  }

  next(method: string, ...answers: Answer[]): void { this.answers.set(method, [...(this.answers.get(method) ?? []), ...answers]); }

  sent(chatId?: number): string[] {
    return this.calls.filter((c) => c.method === 'sendMessage' && (chatId === undefined || String(c.body.chat_id) === String(chatId))).map((c) => c.body.text as string);
  }

  /** An update as Telegram would make it of this message. */
  update(from: TelegramAccount, message: Record<string, any> | string): { update_id: number; message: Record<string, any> } {
    const user = { id: from.id, is_bot: false, first_name: from.name, username: from.username, language_code: from.language ?? 'en' };
    return {
      update_id: this.nextUpdate++,
      message: { message_id: this.nextMessage++, from: user, chat: { id: from.id, type: 'private', first_name: from.name }, date: 1_700_000_000, ...(typeof message === 'string' ? { text: message } : message) },
    };
  }

  /** The account writes to the bot. */
  write(from: TelegramAccount, message: Record<string, any> | string) {
    const update = this.update(from, message);
    this.updates.push(update);
    return update;
  }

  /** The messages with buttons under them now. */
  asking(): ShownMessage[] { return [...this.shown.values()].filter((m) => m.buttons.length); }

  /** The account presses a button: the one that reads so under the message, or any id under any message. */
  press(from: TelegramAccount, button: string | { data: string }, message: Pick<ShownMessage, 'id'> & Partial<ShownMessage> = this.asking().at(-1)!): { update_id: number } {
    const data = typeof button === 'string' ? message.buttons!.find((b) => b.text.startsWith(button))!.callback_data : button.data;
    const user = { id: from.id, is_bot: false, first_name: from.name, username: from.username, language_code: from.language ?? 'en' };
    const update = { update_id: this.nextUpdate++, callback_query: { id: `press-${this.nextUpdate}`, from: user, chat_instance: '1', data, message: { message_id: message.id, date: 0, chat: { id: from.id, type: 'private' } } } };
    this.updates.push(update);
    return update;
  }

  /** What the bot sent last to the chat, by the id Telegram gave it. */
  lastSentId = 0;

  private async answer(token: string, method: string, body: Record<string, any>, res: ServerResponse): Promise<void> {
    this.calls.push({ method, body, token });
    const say = (status: number, value: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    const ok = (result: unknown) => say(200, { ok: true, result });
    const planned = this.answers.get(method)?.shift();
    if (planned === 'drop') { res.destroy(); return; }
    if (planned) { say(planned.status, planned.body); return; }
    if (![BOT_TOKEN, OTHER_BOT_TOKEN].includes(token)) { say(401, { ok: false, error_code: 401, description: 'Unauthorized' }); return; }
    switch (method) {
      case 'getMe':
        ok(token === BOT_TOKEN ? { id: 700100200, is_bot: true, first_name: 'Work helper', username: 'work_helper_bot' } : { id: 700100999, is_bot: true, first_name: 'Another', username: 'another_bot' });
        return;
      case 'deleteWebhook': this.webhook = null; ok(true); return;
      case 'setWebhook': this.webhook = { url: body.url, secret: body.secret_token }; ok(true); return;
      case 'getWebhookInfo': ok({ url: this.webhook?.url ?? '', pending_update_count: 0, ...this.webhookInfo }); return;
      case 'getUpdates': {
        if (this.webhook) { say(409, { ok: false, error_code: 409, description: 'Conflict: can\'t use getUpdates method while webhook is active' }); return; }
        // Asking from an offset confirms everything before it.
        this.updates = this.updates.filter((u) => u.update_id >= Number(body.offset ?? 0));
        ok(this.updates);
        return;
      }
      case 'getFile': {
        const file = this.files.get(String(body.file_id));
        if (!file) { say(400, { ok: false, error_code: 400, description: 'Bad Request: invalid file_id' }); return; }
        ok({ file_id: body.file_id, file_unique_id: 'u', file_path: file.path, ...(file.size === undefined ? {} : { file_size: file.size }) });
        return;
      }
      case 'sendMessage':
        this.lastSentId = this.nextMessage++;
        this.shown.set(this.lastSentId, { id: this.lastSentId, chatId: String(body.chat_id), text: body.text, buttons: buttonsOf(body) });
        ok({ message_id: this.lastSentId, chat: { id: body.chat_id, type: 'private' }, text: body.text });
        return;
      case 'editMessageText':
      case 'editMessageReplyMarkup': {
        const message = this.shown.get(Number(body.message_id));
        // Each chat counts its own messages.
        if (message?.chatId !== String(body.chat_id)) { say(400, { ok: false, error_code: 400, description: 'Bad Request: message to edit not found' }); return; }
        if (method === 'editMessageText') message.text = body.text;
        message.buttons = buttonsOf(body);
        ok({ message_id: message.id });
        return;
      }
      default: ok(true);
    }
  }
}
