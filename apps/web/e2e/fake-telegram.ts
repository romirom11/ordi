/**
 * A stand-in for the Telegram Bot API (TELEGRAM_API_URL in the e2e stack), so
 * the suite publishes to nobody's channel. One bot that administers the
 * channel @e2e_news. What a text says decides its answer: "no answer" drops
 * the connection after the request arrived, "refused" is turned down.
 */
import { createServer } from 'node:http';

export function startFakeTelegram(url: string): void {
  let messageId = 1;
  const chat = { id: -1001000000001, type: 'channel', title: 'E2E News', username: 'e2e_news' };
  /** A refused text is taken the second time: what was wrong was put right. */
  const refused = new Set<string>();
  createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const answer = (status: number, value: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
      const no = (code: number, description: string) => answer(code, { ok: false, error_code: code, description });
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
