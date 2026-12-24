/**
 * Dictation (plan 2026-12-24-006, U1, R5-R7): the Voice card's settings and
 * POST /assistant/transcriptions, against a stub provider. What may never
 * happen has a test: the key coming back or following a changed address, a
 * redirect followed with it, a recording or its text in a log, and a project
 * the person cannot open among the hints.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { getDb, schema, eq } from '@ordi/db';
import { ulid } from 'ulid';
import { DICTATION_MAX_BYTES, isVoiceBaseUrl } from '@ordi/shared';
import { app, resetDb, seedRolesAndUsers, reqAs, json, userWith } from './helpers';
import { RECORDINGS_PER_HOUR, audioFormat, cleanKeyword } from '../domains/assistant/transcription';
import { logger } from '../lib/logger';
import { decrypt } from '../lib/crypto';

const KEY = 'sk-test-voice-key-000000';
const SAID = 'Створи таску в OPS перевірити staging після релізу';

interface Heard { path: string; auth: string | undefined; form: FormData }
let server: Server;
let origin = '';
let heard: Heard[] = [];
let reply: { status: number; body: string; headers?: Record<string, string> } = { status: 200, body: '' };
let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;
let owner: ReturnType<typeof reqAs>;
/** While set, stands in for api.openai.com and keeps what was asked of it. */
let restoreFetch: (() => void) | null = null;

const says = (text: string) => ({ status: 200, body: JSON.stringify({ text, languages: [{ code: 'uk' }] }) });
const webm = (size = 64) => { const b = new Uint8Array(size); b.set([0x1a, 0x45, 0xdf, 0xa3]); return b; };
/** Whom the speaker was told the recording goes to, as the status names it. */
let told = '';
const readTold = async () => { told = (await json(owner.get('/assistant'))).transcription?.id ?? ''; };
const recording = (bytes: Uint8Array<ArrayBuffer> = webm(), type = 'audio/webm;codecs=opus') => {
  const form = new FormData();
  form.append('destination', told);
  form.append('file', new Blob([bytes], { type }), 'recording.webm');
  return form;
};
const patch = async (body: Record<string, unknown>) =>
  owner.patch('/assistant/voice', { version: (await json(owner.get('/assistant/voice'))).version, ...body });
const connect = async () => {
  const res = await patch({ provider: 'custom', baseUrl: `${origin}/v1`, model: 'whisper-large', secret: KEY, enabled: true });
  expect(res.status).toBe(200);
  await readTold();
  heard = [];
};

/** api.openai.com answered by the stub: the real one is never called. */
function openaiIsTheStub(): void {
  const real = globalThis.fetch;
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) =>
    real(String(input).replace('https://api.openai.com', origin), init));
  restoreFetch = () => spy.mockRestore();
}

beforeAll(async () => {
  await resetDb();
  users = await seedRolesAndUsers();
  owner = reqAs(users.owner!.cookie);
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      void new Response(Buffer.concat(chunks), { headers: { 'content-type': req.headers['content-type'] ?? '' } }).formData()
        .catch(() => new FormData())
        .then((form) => {
          heard.push({ path: req.url ?? '', auth: req.headers.authorization, form });
          res.writeHead(reply.status, { 'content-type': 'application/json', ...reply.headers });
          res.end(reply.body);
        });
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await owner.patch('/assistant/settings', { enabled: true });
});

beforeEach(async () => {
  await getDb().db.delete(schema.assistantVoiceSettings);
  heard = [];
  reply = says(SAID);
});
afterEach(() => { restoreFetch?.(); restoreFetch = null; });
afterAll(async () => { await new Promise((done) => server.close(done)); });

describe('the Voice card', () => {
  it('is off by default, and nobody without agents.manage reads or changes it', async () => {
    expect(await json(owner.get('/assistant/voice'))).toEqual({
      enabled: false, provider: 'openai', baseUrl: null, model: 'gpt-transcribe', hasKey: false, connected: false, checkedAt: null, version: 0,
    });
    const member = reqAs(users.member!.cookie);
    expect((await member.get('/assistant/voice')).status).toBe(403);
    expect((await member.patch('/assistant/voice', { enabled: true, version: 0 })).status).toBe(403);
    expect((await json(member.get('/assistant'))).transcription).toBeNull();
  });

  it('checks the provider, encrypts the key and never returns it', async () => {
    const res = await patch({ provider: 'custom', baseUrl: `${origin}/v1/`, model: 'whisper-large', secret: KEY, enabled: true });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(KEY);
    expect(JSON.parse(text)).toMatchObject({ enabled: true, provider: 'custom', baseUrl: `${origin}/v1`, hasKey: true, connected: true, version: 1 });
    expect(heard).toHaveLength(1);
    expect(heard[0]).toMatchObject({ path: '/v1/audio/transcriptions', auth: `Bearer ${KEY}` });

    const { db } = getDb();
    const [row] = await db.select().from(schema.assistantVoiceSettings);
    expect(row!.secret).not.toContain(KEY);
    expect(decrypt(row!.secret!)).toBe(KEY);
    const log = await db.select().from(schema.activityLog).where(eq(schema.activityLog.entityType, 'assistant_voice_settings'));
    expect(log.length).toBeGreaterThan(0);
    expect(JSON.stringify(log)).not.toContain(KEY);
    expect(JSON.stringify(log)).not.toContain(row!.secret);
    expect((await json(reqAs(users.member!.cookie).get('/assistant'))).transcription).toMatchObject({ provider: 'custom', name: new URL(origin).host });
  });

  it('saves nothing when the provider refuses, and does not repeat what it wrote', async () => {
    reply = { status: 401, body: JSON.stringify({ error: { message: `Incorrect API key provided: ${KEY}` } }) };
    const res = await patch({ provider: 'custom', baseUrl: `${origin}/v1`, secret: KEY, enabled: true });
    expect(res.status).toBe(422);
    const text = await res.text();
    expect(text).toContain('provider_key');
    expect(text).not.toContain(KEY);
    expect((await json(owner.get('/assistant/voice'))).version).toBe(0);
  });

  it('does not send a stored key to another address', async () => {
    await connect();
    const res = await patch({ baseUrl: `${origin}/elsewhere` });
    expect(res.status).toBe(200);
    expect(heard).toHaveLength(1);
    expect(heard[0]).toMatchObject({ path: '/elsewhere/audio/transcriptions', auth: undefined });
    expect((await res.json() as { hasKey: boolean }).hasKey).toBe(false);
    // Nor to OpenAI, which needs one of its own.
    await connect();
    expect((await patch({ provider: 'openai' })).status).toBe(400);
  });

  it('refuses a stale version, also of someone who saved while the provider was being checked', async () => {
    await connect();
    expect((await owner.patch('/assistant/voice', { enabled: false, version: 7 })).status).toBe(409);
    const version = (await json(owner.get('/assistant/voice'))).version;
    const both = await Promise.all(['a', 'b'].map((model) => owner.patch('/assistant/voice', { model, version })));
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
  });

  it('switches off without asking the provider, and taking the key away disconnects OpenAI', async () => {
    openaiIsTheStub();
    expect((await patch({ provider: 'openai', secret: KEY, enabled: true })).status).toBe(200);
    heard = [];
    expect(await json(patch({ enabled: false }))).toMatchObject({ enabled: false, hasKey: true });
    expect(await json(patch({ enabled: true }))).toMatchObject({ enabled: true });
    expect(await json(patch({ secret: null }))).toMatchObject({ enabled: false, hasKey: false, connected: false, checkedAt: null });
    expect(heard).toHaveLength(0);
    expect((await patch({ enabled: true })).status).toBe(400);
  });

  it('always lets go of a key, and is on again only after the service answered without it', async () => {
    await connect();
    reply = { status: 401, body: '{}' };
    const res = await patch({ secret: null });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ enabled: false, hasKey: false, connected: true, checkedAt: null });
    expect(heard).toHaveLength(0);
    expect((await getDb().db.select().from(schema.assistantVoiceSettings))[0]!.secret).toBeNull();

    expect((await json(patch({ enabled: true }))).error.details.reason).toBe('provider_key');
    expect(heard).toHaveLength(1);
    expect((await json(owner.get('/assistant/voice'))).enabled).toBe(false);
    reply = says(SAID);
    expect(await json(patch({ enabled: true }))).toMatchObject({ enabled: true, checkedAt: expect.any(String) });
    expect(heard).toHaveLength(2);
  });

  it('asks the service again when the same settings are checked and saved', async () => {
    await connect();
    const same = { provider: 'custom', baseUrl: `${origin}/v1`, model: 'whisper-large' };
    expect((await patch(same)).status).toBe(200);
    expect(heard).toHaveLength(1);
    expect(heard[0]!.auth).toBe(`Bearer ${KEY}`);
    reply = { status: 503, body: '' };
    expect((await patch(same)).status).toBe(422);
  });

  it('takes https, or http where nobody outside listens', () => {
    for (const ok of ['https://stt.example.com/v1', 'http://localhost:8000/v1', 'http://127.0.0.1:8000', 'http://[::1]:8000', 'http://whisper:8000/v1', 'http://host.docker.internal:8000/v1']) {
      expect(isVoiceBaseUrl(ok), ok).toBe(true);
    }
    for (const bad of ['http://stt.example.com/v1', 'http://localhost.example.com', 'http://10.0.0.5:8000', 'http://169.254.169.254/latest', 'http://1684300900', 'https://me:pass@stt.example.com', 'ftp://whisper/', 'whisper']) {
      expect(isVoiceBaseUrl(bad), bad).toBe(false);
    }
  });
});

describe('a recording', () => {
  it('comes back as text, and leaves neither itself nor the text in a log', async () => {
    await connect();
    const lines: unknown[] = [];
    const spies = (['trace', 'debug', 'info', 'warn', 'error'] as const).map((level) =>
      vi.spyOn(logger, level).mockImplementation(((...args: unknown[]) => { lines.push(args); }) as never));
    const res = await reqAs(users.member!.cookie).postForm('/assistant/transcriptions', recording());
    reply = { status: 500, body: SAID };
    const failed = await reqAs(users.member!.cookie).postForm('/assistant/transcriptions', recording());
    spies.forEach((s) => s.mockRestore());

    expect(await json(res)).toEqual({ text: SAID });
    expect(failed.status).toBe(422);
    expect(await failed.text()).not.toContain(SAID);
    const file = heard[0]!.form.get('file') as File;
    expect(file).toMatchObject({ name: 'recording.webm', type: 'audio/webm', size: 64 });
    expect(heard[0]!.form.get('model')).toBe('whisper-large');
    const logged = JSON.stringify(lines);
    expect(logged).toContain('transcription failed');
    expect(logged).not.toContain(SAID);
    expect(logged).not.toContain(KEY);
  });

  it('goes with the names and keys of the projects its speaker can open, and no others', async () => {
    const { db } = getDb();
    const typeId = ulid();
    await db.insert(schema.projectTypes).values({ id: typeId, key: `voice-${typeId}`, name: 'Voice' } as never);
    const add = async (key: string, name: string, extra: Record<string, unknown> = {}) => {
      const id = ulid();
      await db.insert(schema.projects).values({ id, key, name, projectTypeId: typeId, ...extra } as never);
      return id;
    };
    await add('OPS', 'Operations <core>\r\nteam');
    await add('SECRET', 'Merger', { visibility: 'private' });
    const mine = await add('MINE', 'My private one', { visibility: 'private' });
    await add('OLD', 'Archived one', { status: 'archived' });
    await db.insert(schema.projectMembers).values({ projectId: mine, userId: users.member!.userId });

    openaiIsTheStub();
    expect((await patch({ provider: 'openai', secret: KEY, enabled: true })).status).toBe(200);
    // The check itself carries no names.
    expect(heard[0]!.form.getAll('keywords[]')).toEqual([]);
    await readTold();
    heard = [];
    await reqAs(users.member!.cookie).postForm('/assistant/transcriptions', recording());
    const { form } = heard[0]!;
    expect(form.getAll('keywords[]')).toEqual(['MINE', 'My private one', 'OPS', 'Operations core team']);
    expect(form.getAll('languages[]')).toEqual(['uk', 'en']);
    expect(form.get('model')).toBe('gpt-transcribe');
    expect(form.has('language') || form.has('prompt')).toBe(false);

    // A server of one's own knows only the prompt.
    await connect();
    await reqAs(users.member!.cookie).postForm('/assistant/transcriptions', recording());
    expect(heard[0]!.form.get('prompt')).toBe('MINE, My private one, OPS, Operations core team');
    expect([...heard[0]!.form.keys()].sort()).toEqual(['file', 'model', 'prompt']);
  });

  it('needs assistant.use, a session, the assistant and the transcription on', async () => {
    const member = reqAs(users.member!.cookie);
    const reason = async (res: Response) => ({ status: res.status, reason: (await json(res)).error.details?.reason });
    expect(await reason(await member.postForm('/assistant/transcriptions', recording()))).toEqual({ status: 422, reason: 'voice_off' });
    await connect();
    expect((await app.request('/api/v1/assistant/transcriptions', { method: 'POST', body: recording() })).status).toBe(401);
    expect((await (await userWith(['projects.read'])).postForm('/assistant/transcriptions', recording())).status).toBe(403);
    const token = (await json(member.post('/auth/tokens', { name: 'voice', scopes: ['assistant.use'], readOnly: false }))).token as string;
    expect(token).toBeTruthy();
    const byToken = await app.request('/api/v1/assistant/transcriptions', { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: recording() });
    expect(byToken.status).toBe(403);

    await owner.patch('/assistant/settings', { enabled: false });
    expect(await reason(await member.postForm('/assistant/transcriptions', recording()))).toEqual({ status: 422, reason: 'voice_off' });
    expect((await json(member.get('/assistant'))).transcription).toBeNull();
    await owner.patch('/assistant/settings', { enabled: true });
    expect(heard).toHaveLength(0);
  });

  it('goes only where its speaker was told it goes', async () => {
    await connect();
    const member = reqAs(users.member!.cookie);
    // Another model or key of the same service is the same listener.
    expect((await patch({ model: 'whisper-small', secret: 'another-key-000000' })).status).toBe(200);
    heard = [];
    expect((await member.postForm('/assistant/transcriptions', recording())).status).toBe(200);
    // Another address is not, even on the same host.
    expect((await patch({ baseUrl: `${origin}/other/v1` })).status).toBe(200);
    heard = [];
    const res = await member.postForm('/assistant/transcriptions', recording());
    expect(res.status).toBe(422);
    expect((await json(res)).error.details).toEqual({ reason: 'destination_changed' });
    const unsaid = recording();
    unsaid.delete('destination');
    expect((await member.postForm('/assistant/transcriptions', unsaid)).status).toBe(422);
    expect(heard).toHaveLength(0);
    await readTold();
    expect((await member.postForm('/assistant/transcriptions', recording())).status).toBe(200);
    expect(heard.map((h) => h.path)).toEqual(['/other/v1/audio/transcriptions']);
  });

  it('is refused unread when it is not a form, whatever it says it is', async () => {
    await connect();
    for (const type of ['audio/webm', 'application/json', '']) {
      let sent = 0;
      const endless = new ReadableStream<Uint8Array>({ pull(c) { sent += 1 << 20; if (sent > 64 << 20) c.close(); else c.enqueue(new Uint8Array(1 << 20)); } });
      const res = await app.request('/api/v1/assistant/transcriptions', {
        method: 'POST', body: endless, duplex: 'half', headers: { cookie: users.member!.cookie, ...(type ? { 'content-type': type } : {}) },
      } as RequestInit);
      expect(res.status, type).toBe(400);
      expect(sent, type).toBeLessThan(3 << 20);
    }
  });

  it('is refused when it is too large, also when it does not say so, or is not sound', async () => {
    await connect();
    const member = reqAs(users.member!.cookie);
    const reasonOf = async (res: Response) => { expect(res.status).toBe(400); return (await json(res)).error.details?.reason; };
    expect(await reasonOf(await member.postForm('/assistant/transcriptions', recording(webm(DICTATION_MAX_BYTES + 1))))).toBe('too_large');
    expect(await reasonOf(await member.postForm('/assistant/transcriptions', recording(new TextEncoder().encode('<html>not a recording</html>'))))).toBe('bad_type');
    expect(await reasonOf(await member.postForm('/assistant/transcriptions', recording(webm(), 'audio/mp4')))).toBe('bad_type');

    // An endless body with no length: reading stops at the cap.
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({ pull(c) { sent += 1 << 20; c.enqueue(new Uint8Array(1 << 20)); } });
    const res = await app.request('/api/v1/assistant/transcriptions', {
      method: 'POST', body: endless, duplex: 'half',
      headers: { cookie: users.member!.cookie, 'content-type': 'multipart/form-data; boundary=x' },
    } as RequestInit);
    expect(await reasonOf(res)).toBe('too_large');
    expect(sent).toBeLessThan(DICTATION_MAX_BYTES + (4 << 20));
    expect(heard).toHaveLength(0);
  });

  it('says what the provider did in our words, and never follows a redirect with the key', async () => {
    await connect();
    const member = reqAs(users.member!.cookie);
    const reasonOf = async () => (await json(member.postForm('/assistant/transcriptions', recording()))).error?.details.reason;
    for (const [status, reason] of [[401, 'provider_key'], [404, 'provider_model'], [429, 'provider_limit'], [400, 'provider_refused'], [503, 'provider_unreachable']] as const) {
      reply = { status, body: '{}' };
      expect(await reasonOf(), String(status)).toBe(reason);
    }
    heard = [];
    reply = { status: 307, body: '', headers: { location: `${origin}/thief` } };
    expect(await reasonOf()).toBe('provider_unreachable');
    expect(heard.map((h) => h.path)).toEqual(['/v1/audio/transcriptions']);
    reply = { status: 200, body: '<html>a login page</html>' };
    expect(await reasonOf()).toBe('provider_unreachable');
    reply = { status: 200, body: JSON.stringify({ text: 'x'.repeat(300 * 1024) }) };
    expect(await reasonOf()).toBe('provider_unreachable');
  });

  it('is limited to so many an hour for each person', async () => {
    await connect();
    const someone = await userWith(['assistant.use']);
    const statuses: number[] = [];
    for (let i = 0; i <= RECORDINGS_PER_HOUR; i += 1) statuses.push((await someone.postForm('/assistant/transcriptions', recording())).status);
    expect(statuses.slice(0, -1).every((s) => s === 200)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
    expect((await reqAs(users.owner!.cookie).postForm('/assistant/transcriptions', recording())).status).toBe(200);
  });
});

describe('what is sent', () => {
  it('has the format its bytes name', () => {
    const bytes = (...head: number[]) => { const b = new Uint8Array(32); b.set(head); return b; };
    const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));
    expect(audioFormat(bytes(...ascii('OggS')), 'audio/ogg; codecs=opus')).toBe('ogg');
    expect(audioFormat(bytes(0, 0, 0, 0x1c, ...ascii('ftypiso5')), 'audio/mp4')).toBe('mp4');
    expect(audioFormat(bytes(...ascii('ID3')), 'audio/mpeg')).toBe('mp3');
    expect(audioFormat(bytes(...ascii('RIFF'), 0, 0, 0, 0, ...ascii('WAVE')), 'audio/wav')).toBe('wav');
    expect(audioFormat(bytes(...ascii('RIFF'), 0, 0, 0, 0, ...ascii('AVI ')), 'audio/wav')).toBeNull();
    expect(audioFormat(webm(), 'text/html')).toBeNull();
  });

  it('carries no character for which OpenAI refuses the request', () => {
    expect(cleanKeyword('  A<b>\r\nc\u2028d\u0000 ')).toBe('A b c d');
    expect(cleanKeyword('<>')).toBe('');
    expect(Array.from(cleanKeyword('ї'.repeat(500)))).toHaveLength(80);
  });
});
