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
type Answer = { status: number; body: unknown } | 'drop';

export const refusal = (code: number, description: string, parameters?: object): Answer => ({ status: code, body: { ok: false, error_code: code, description, ...(parameters ? { parameters } : {}) } });

export interface TelegramAccount { id: number; name: string; username?: string; language?: string }

export class TelegramStandIn {
  url = '';
  calls: BotCall[] = [];
  /** What the next calls of a method answer, in order. */
  answers = new Map<string, Answer[]>();
  webhook: { url: string; secret: string } | null = null;
  webhookInfo: Record<string, unknown> = {};
  private updates: Array<{ update_id: number; message: Record<string, any> }> = [];
  private nextUpdate = 5000;
  private nextMessage = 100;
  private server: Server;
  private open = new Set<ServerResponse>();

  constructor() {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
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
      case 'sendMessage':
        this.lastSentId = this.nextMessage++;
        ok({ message_id: this.lastSentId, chat: { id: body.chat_id, type: 'private' }, text: body.text });
        return;
      default: ok(true);
    }
  }
}
