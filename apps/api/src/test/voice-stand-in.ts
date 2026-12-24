/** A stand-in for a transcription service that speaks OpenAI's API, connected as the workspace's own server. */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { reqAs } from './helpers';
import { json } from './helpers';

export const VOICE_KEY = 'sk-test-voice-key-000000';

export class VoiceStandIn {
  url = '';
  /** What it was sent: the recording's bytes and type, and the hints. */
  heard: Array<{ bytes: Buffer; type: string; name: string; prompt: string | null }> = [];
  /** What it answers next: a text, or a status. Afterwards, `says`. */
  next: Array<string | number> = [];
  says = 'Create a task in OPS: check staging';
  /** While set, no answer leaves before it resolves. */
  hold: Promise<void> | null = null;
  private server: Server;

  constructor() {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => { void this.answer(Buffer.concat(chunks), req.headers['content-type'] ?? '').then(({ status, body }) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(body); }); });
    });
  }

  private async answer(body: Buffer, type: string): Promise<{ status: number; body: string }> {
    const form = await new Response(new Uint8Array(body), { headers: { 'content-type': type } }).formData();
    const file = form.get('file') as File;
    this.heard.push({ bytes: Buffer.from(await file.arrayBuffer()), type: file.type, name: file.name, prompt: form.get('prompt') as string | null });
    const said = this.next.shift() ?? this.says;
    await this.hold;
    return typeof said === 'number' ? { status: said, body: JSON.stringify({ error: { message: `No: ${VOICE_KEY}` } }) } : { status: 200, body: JSON.stringify({ text: said }) };
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => { this.server.listen(0, '127.0.0.1', resolve); });
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/v1`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((resolve) => { this.server.close(resolve); });
  }

  /** Connects it as an admin does, or another address of it. */
  async connect(admin: ReturnType<typeof reqAs>, baseUrl = this.url): Promise<void> {
    const { version } = await json(admin.get('/assistant/voice'));
    const res = await admin.patch('/assistant/voice', { provider: 'custom', baseUrl, model: 'whisper-large', secret: VOICE_KEY, enabled: true, version });
    if (res.status !== 200) throw new Error(await res.text());
    this.heard = [];
  }
}
