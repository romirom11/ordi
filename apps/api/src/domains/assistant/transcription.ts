/**
 * Speech to text through the workspace's provider (plan 2026-12-24-006, U1,
 * KTD2, KTD3). `transcribe` takes the bytes, their type and the person, so
 * that whatever hears someone – the composer now, a messenger later – goes
 * through the same limits and the same hints.
 *
 * The recording is held in memory, sent and dropped. Neither it, nor its
 * text, nor the key is logged or put in an error, and what a provider answers
 * to a refused request is not repeated either: OpenAI quotes the key in it.
 */
import { createHash } from 'node:crypto';
import { getDb, schema, and, desc, eq, inArray } from '@ordi/db';
import { DICTATION_MAX_BYTES, type TranscriptionReason, type VoiceProvider } from '@ordi/shared';
import type { Actor } from '../../context';
import { ApiException } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { checkRate } from '../../lib/rate-limit';
import { accessibleProjectIds } from '../../core/access';
import { loadSettings } from './settings';
import { loadVoiceConnection } from './voice-settings';

export interface VoiceConnection {
  provider: VoiceProvider;
  baseUrl: string | null;
  model: string;
  secret: string | null;
}

/**
 * Names where a recording goes, for the speaker who agreed to it: the service
 * and its address, not the model or the key. A hash, as the whole address is
 * only for those who manage agents.
 */
export function destinationId(conn: Pick<VoiceConnection, 'provider' | 'baseUrl'>): string {
  return createHash('sha256').update(`${conn.provider}\n${conn.baseUrl ?? ''}`).digest('hex').slice(0, 16);
}

const OPENAI_BASE_URL = 'https://api.openai.com/v1';
const PROVIDER_TIMEOUT_MS = 60_000;
/** Three minutes of speech is a few kilobytes: more is not a transcript. */
const MAX_ANSWER_BYTES = 256 * 1024;
/** Per person, whatever the recording comes from; counted per API process, like the other rates. */
export const RECORDINGS_PER_HOUR = 60;
const HOUR_MS = 3600_000;

const MESSAGES: Record<TranscriptionReason, string> = {
  voice_off: 'Transcription is not connected in this workspace. Someone who manages agents connects it in Settings → Agents → Voice.',
  destination_changed: 'The workspace now sends recordings to another service than the one you were told about',
  too_large: 'The recording is larger than 10 MB',
  bad_type: 'This is not a recording ordi can send: WebM, OGG, MP4, MP3, WAV or FLAC',
  hourly_limit: `You have made ${RECORDINGS_PER_HOUR} recordings within an hour. Try again later.`,
  provider_key: 'The transcription provider refused the key',
  provider_limit: 'The transcription provider has no quota left for this key, or takes no more requests right now',
  provider_model: 'The transcription provider has no such address or model',
  provider_refused: 'The transcription provider did not accept the request',
  provider_unreachable: 'The transcription provider did not answer as expected',
  provider_timeout: 'The transcription provider took too long',
};

export function voiceError(reason: TranscriptionReason): ApiException {
  const code = reason === 'hourly_limit' ? 'rate_limited' : reason === 'too_large' || reason === 'bad_type' ? 'validation_error' : 'domain_rule';
  return new ApiException(code, MESSAGES[reason], { reason });
}

/* ── What was recorded ── */

type AudioFormat = 'webm' | 'ogg' | 'mp4' | 'mp3' | 'wav' | 'flac';

const MIME_OF: Record<AudioFormat, string> = {
  webm: 'audio/webm', ogg: 'audio/ogg', mp4: 'audio/mp4', mp3: 'audio/mpeg', wav: 'audio/wav', flac: 'audio/flac',
};

/** What a sender calls each format. A browser may label a sound-only container as video. */
const FORMAT_OF_MIME: Record<string, AudioFormat> = {
  'audio/webm': 'webm', 'video/webm': 'webm',
  'audio/ogg': 'ogg', 'application/ogg': 'ogg', 'audio/opus': 'ogg',
  'audio/mp4': 'mp4', 'video/mp4': 'mp4', 'audio/x-m4a': 'mp4', 'audio/m4a': 'mp4', 'audio/aac': 'mp4',
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/mpga': 'mp3',
  'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav',
  'audio/flac': 'flac', 'audio/x-flac': 'flac',
};

/** Whether a sender's type is one a provider is sent at all. */
export const isRecordingType = (mime: string): boolean => formatOfMime(mime) !== undefined;
const formatOfMime = (mime: string): AudioFormat | undefined => FORMAT_OF_MIME[mime.split(';')[0]!.trim().toLowerCase()];

/** The format the bytes themselves name. */
function formatOfBytes(b: Uint8Array): AudioFormat | null {
  const ascii = (from: number, to: number) => String.fromCharCode(...b.subarray(from, to));
  if (b.length < 12) return null;
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'webm';
  if (ascii(0, 4) === 'OggS') return 'ogg';
  if (ascii(4, 8) === 'ftyp') return 'mp4';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return 'wav';
  if (ascii(0, 4) === 'fLaC') return 'flac';
  if (ascii(0, 3) === 'ID3' || (b[0] === 0xff && (b[1]! & 0xe0) === 0xe0)) return 'mp3';
  return null;
}

/** The format of a recording: known, and the one its sender says it is. */
export function audioFormat(bytes: Uint8Array, mime: string): AudioFormat | null {
  const said = formatOfMime(mime);
  return said && said === formatOfBytes(bytes) ? said : null;
}

/* ── What to expect in it ── */

const MAX_HINT_PROJECTS = 50;
const MAX_KEYWORD_CHARS = 80;
/** Whisper reads the last 224 tokens of a prompt; Cyrillic takes about two characters each. */
const MAX_PROMPT_CHARS = 450;
/** The languages ordi speaks, which people mix in one sentence. */
const LANGUAGES = ['uk', 'en'];

/** One line, without the characters for which OpenAI refuses the whole request. */
export function cleanKeyword(value: string): string {
  // eslint-disable-next-line no-control-regex
  const line = value.replace(/[<>\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
  return Array.from(line).slice(0, MAX_KEYWORD_CHARS).join('').trim();
}

/** The names and keys of the projects the person can open: their own first, then the latest changed. */
async function projectKeywords(actor: Actor): Promise<string[]> {
  const ids = await accessibleProjectIds(actor);
  if (!ids.length) return [];
  const { projects } = schema;
  const memberIds = [...actor.access.projectMemberships.keys()];
  const rows = await getDb().db.select({ key: projects.key, name: projects.name }).from(projects)
    .where(and(inArray(projects.id, ids), eq(projects.status, 'active')))
    .orderBy(...(memberIds.length ? [desc(inArray(projects.id, memberIds))] : []), desc(projects.updatedAt)).limit(MAX_HINT_PROJECTS);
  return [...new Set(rows.flatMap((p) => [cleanKeyword(p.key), cleanKeyword(p.name)]).filter(Boolean))];
}

/** Whole words only: the first ones that fit. */
function promptOf(keywords: string[]): string {
  let prompt = '';
  for (const word of keywords) {
    const next = prompt ? `${prompt}, ${word}` : word;
    if (next.length > MAX_PROMPT_CHARS) break;
    prompt = next;
  }
  return prompt;
}

/* ── The provider ── */

async function readCapped(res: Response, max: number): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of (res.body ?? []) as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > max) throw new Error('answer too long');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function reasonOfStatus(status: number): TranscriptionReason {
  if (status === 401 || status === 403) return 'provider_key';
  if (status === 404) return 'provider_model';
  if (status === 402 || status === 429) return 'provider_limit';
  if (status >= 400 && status < 500) return 'provider_refused';
  // A redirect too: following it would hand the key and the recording to another address.
  return 'provider_unreachable';
}

/** One recording, sent as it is. Throws a `voiceError` that says what went wrong, never what the provider wrote. */
export async function askProvider(conn: VoiceConnection, bytes: Uint8Array, format: AudioFormat, keywords: string[]): Promise<string> {
  const form = new FormData();
  form.append('file', new Blob([bytes as Uint8Array<ArrayBuffer>], { type: MIME_OF[format] }), `recording.${format}`);
  form.append('model', conn.model);
  if (conn.provider === 'openai' && conn.model.startsWith('gpt-transcribe')) {
    for (const word of keywords) form.append('keywords[]', word);
    for (const language of LANGUAGES) form.append('languages[]', language);
  } else {
    const prompt = promptOf(keywords);
    if (prompt) form.append('prompt', prompt);
  }

  const failed = (reason: TranscriptionReason, status?: number) => {
    logger.warn({ provider: conn.provider, reason, status, bytes: bytes.byteLength }, 'transcription failed');
    return voiceError(reason);
  };
  let status: number | undefined;
  let answer: string;
  try {
    const res = await fetch(`${conn.provider === 'openai' ? OPENAI_BASE_URL : conn.baseUrl}/audio/transcriptions`, {
      method: 'POST',
      headers: conn.secret ? { authorization: `Bearer ${conn.secret}` } : {},
      body: form,
      redirect: 'manual',
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    });
    status = res.status;
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      throw failed(reasonOfStatus(status), status);
    }
    answer = await readCapped(res, MAX_ANSWER_BYTES);
  } catch (e) {
    if (e instanceof ApiException) throw e;
    // The error itself stays here: undici's may carry the request.
    throw failed(e instanceof Error && e.name === 'TimeoutError' ? 'provider_timeout' : 'provider_unreachable', status);
  }
  let text: unknown;
  try { text = (JSON.parse(answer) as { text?: unknown } | null)?.text; } catch { /* not the API it should speak */ }
  if (typeof text !== 'string') throw failed('provider_unreachable', status);
  return text.trim();
}

/** A second of a quiet tone: what a check of the settings sends. */
function checkTone(): Uint8Array {
  const rate = 16_000;
  const wav = Buffer.alloc(44 + rate * 2);
  wav.write('RIFF', 0, 'latin1');
  wav.writeUInt32LE(36 + rate * 2, 4);
  wav.write('WAVEfmt ', 8, 'latin1');
  wav.writeUInt32LE(16, 16); // length of the format block
  wav.writeUInt16LE(1, 20); // PCM
  wav.writeUInt16LE(1, 22); // mono
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36, 'latin1');
  wav.writeUInt32LE(rate * 2, 40);
  for (let i = 0; i < rate; i += 1) wav.writeInt16LE(Math.round(800 * Math.sin((2 * Math.PI * 440 * i) / rate)), 44 + i * 2);
  return wav;
}

/** The address, the key and the model work: the provider transcribes a tone with them. */
export async function checkConnection(conn: VoiceConnection): Promise<void> {
  await askProvider(conn, checkTone(), 'wav', []);
}

/**
 * What was said in a recording of this person. An empty text means nothing
 * was heard. `destination` is where they were told it goes (`destinationId`):
 * if the workspace changed that since, it goes nowhere. `confirm` throws when
 * it is not to be sent after all. Both are asked last: nothing is waited for
 * between the answer and the sending.
 */
export async function transcribe(input: { actor: Actor; bytes: Uint8Array; mime: string; destination: string; confirm?: () => Promise<void> }): Promise<{ text: string }> {
  const { actor, bytes, mime, destination } = input;
  const keywords = await projectKeywords(actor);
  const [settings, conn] = await Promise.all([loadSettings(), loadVoiceConnection(), input.confirm?.()]);
  if (!settings.enabled || !conn) throw voiceError('voice_off');
  if (destination !== destinationId(conn)) throw voiceError('destination_changed');
  if (bytes.byteLength > DICTATION_MAX_BYTES) throw voiceError('too_large');
  const format = audioFormat(bytes, mime);
  if (!format) throw voiceError('bad_type');
  try { checkRate(`transcription:${actor.userId}`, RECORDINGS_PER_HOUR, HOUR_MS); } catch { throw voiceError('hourly_limit'); }
  return { text: await askProvider(conn, bytes, format, keywords) };
}
