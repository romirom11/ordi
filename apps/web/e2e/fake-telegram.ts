/**
 * A stand-in for the Telegram Bot API (TELEGRAM_API_URL in the e2e stack), so
 * the suite publishes to nobody's channel and writes to nobody. One bot that administers the
 * channel @e2e_news. What a text says decides its answer: "no answer" drops
 * the connection after the request arrived, "refused" is turned down.
 *
 * A second bot, @e2e_assistant_bot, talks to people (messengers.spec.ts):
 * POST /e2e/write says something to it as a person would, GET /e2e/sent
 * tells what it answered, POST /e2e/press presses a button by its text.
 */
import { createServer } from 'node:http';

/** The token of the bot people talk to; any other is the channel's. */
export const ASSISTANT_BOT_TOKEN = `7002003000:${'AAE2eAssistantBot'.repeat(2)}`;

export function startFakeTelegram(url: string): void {
  let messageId = 1;
  const chat = { id: -1001000000001, type: 'channel', title: 'E2E News', username: 'e2e_news' };
  /** A refused text is taken the second time: what was wrong was put right. */
  const refused = new Set<string>();
  const person = { id: 501, is_bot: false, first_name: 'Olena', username: 'olena_e2e', language_code: 'en' };
  const updates: Array<{ update_id: number; message?: Record<string, unknown>; callback_query?: Record<string, unknown> }> = [];
  const sent: string[] = [];
  /** The buttons under each message now: an edit replaces them, or takes them away. */
  type Buttons = Array<{ text: string; callback_data?: string }>;
  const buttons = new Map<number, Buttons>();
  /** A long poll that waits for something to be written. */
  let wake = () => {};
  /** The bot people talk to; answers false when the call is not its. */
  const assistantBot = (url: string, body: string, answer: (status: number, value: unknown) => void): boolean => {
    const ok = (result: unknown) => { answer(200, { ok: true, result }); return true; };
    if (url === '/e2e/sent') return ok(sent);
    if (url === '/e2e/write') {
      const id = messageId++;
      updates.push({ update_id: id, message: { message_id: id, from: person, chat: { id: person.id, type: 'private' }, date: 0, ...JSON.parse(body) as object } });
      wake();
      return ok(true);
    }
    if (url === '/e2e/press') {
      const { text } = JSON.parse(body) as { text: string };
      const [on, button] = [...buttons].flatMap(([m, row]) => row.filter((b) => b.text === text).map((b) => [m, b] as const)).at(-1) ?? [];
      if (!on) return ok(false);
      const id = messageId++;
      updates.push({ update_id: id, callback_query: { id: String(id), from: person, message: { message_id: on, chat: { id: person.id, type: 'private' }, date: 0 }, data: button!.callback_data } });
      wake();
      return ok(true);
    }
    if (!url.startsWith(`/bot${ASSISTANT_BOT_TOKEN}/`)) return false;
    const call = body ? JSON.parse(body) as { offset?: number; text?: string; message_id?: number; reply_markup?: { inline_keyboard?: Buttons[] } } : {};
    switch (url.split('/').pop()) {
      case 'getMe': return ok({ id: 7002003000, is_bot: true, first_name: 'Work assistant', username: 'e2e_assistant_bot' });
      case 'getUpdates': {
        const waiting = () => updates.filter((u) => u.update_id >= (call.offset ?? 0));
        if (waiting().length) return ok(waiting());
        const timer = setTimeout(() => wake(), 1000);
        wake = () => { clearTimeout(timer); wake = () => {}; ok(waiting()); };
        return true;
      }
      case 'sendMessage':
      case 'editMessageText': {
        const id = call.message_id ?? messageId++;
        sent.push(call.text ?? '');
        buttons.set(id, (call.reply_markup?.inline_keyboard ?? []).flat());
        return ok({ message_id: id, chat: { id: person.id, type: 'private' } });
      }
      default: return ok(true);
    }
  };
  createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const answer = (status: number, value: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
      const no = (code: number, description: string) => answer(code, { ok: false, error_code: code, description });
      if (assistantBot(req.url ?? '', body, answer)) return;
      switch (req.url?.split('/').pop()) {
        case 'getMe': return answer(200, { ok: true, result: { id: 7, is_bot: true, username: 'e2e_news_bot' } });
        case 'getChat': return body.includes('@e2e_news') || body.includes(String(chat.id)) ? answer(200, { ok: true, result: chat }) : no(400, 'Bad Request: chat not found');
        case 'getChatMember': return answer(200, { ok: true, result: { status: 'administrator', can_post_messages: true } });
        default:
          if (body.includes('no answer')) return req.socket.destroy();
          if (body.includes('refused') && !refused.has(body)) { refused.add(body); return no(403, 'Forbidden: bot is not a member of the channel chat'); }
          return answer(200, { ok: true, result: { message_id: messageId++, chat } });
      }
    });
  }).listen(Number(new URL(url).port), '127.0.0.1');
}
