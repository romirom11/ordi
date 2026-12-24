/**
 * Dictation into the composer (plan 2026-12-24-006, U1), the part without a
 * browser in it: which way to recognise speech, what state it is in, and
 * where the text goes. capture.ts listens, useDictation.ts joins the two.
 */
import type { TranscriptionReason } from '@ordi/shared';

/** server: the workspace's transcription. browser: the browser's own recognition. */
export type DictationMode = 'server' | 'browser';
export type DictationLang = 'uk' | 'en';

/** What this browser has and what the workspace connected. */
export interface DictationMeans {
  /** The workspace has transcription. */
  transcription: boolean;
  /** The microphone can be recorded in a type the API takes. */
  recorder: boolean;
  /** The browser has speech recognition. */
  recognition: boolean;
  /** Inside the desktop app, whose web view has the recognition's name but was never seen to recognise. */
  desktop: boolean;
}

/** The better way first (KD2); null means no button. */
export function dictationMode(means: DictationMeans): DictationMode | null {
  if (means.transcription && means.recorder) return 'server';
  if (means.recognition && !means.desktop) return 'browser';
  return null;
}

/** In the order of preference; each is one the API takes. */
const RECORDER_TYPES = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm', 'audio/ogg;codecs=opus'];

export function recorderType(supports: (type: string) => boolean): string | null {
  return RECORDER_TYPES.find(supports) ?? null;
}

/** Whose servers a browser's recognition may use; null when it does not say. */
export function recognitionVendor(userAgent: string): 'Apple' | 'Google' | 'Microsoft' | null {
  // Every browser on an iPhone or iPad is WebKit underneath.
  if (/iPhone|iPad|CriOS|FxiOS|EdgiOS/.test(userAgent)) return 'Apple';
  if (/\bEdgA?\//.test(userAgent)) return 'Microsoft';
  if (/\bOPR\/|YaBrowser|Vivaldi|SamsungBrowser/.test(userAgent)) return null;
  if (/Chrome\//.test(userAgent)) return 'Google';
  return /\bSafari\//.test(userAgent) ? 'Apple' : null;
}

/** Puts what was said at `at`, a space away from the words around it; `caret` is right after it. */
export function insertSpoken(text: string, at: number, spoken: string): { text: string; caret: number } {
  const said = spoken.trim();
  const place = Math.max(0, Math.min(at, text.length));
  if (!said) return { text, caret: place };
  const before = text.slice(0, place);
  const after = text.slice(place);
  const head = before && !/[\s([{«“"'/]$/.test(before) ? `${before} ${said}` : before + said;
  return { text: after && !/^[\s.,;:!?)\]}»”]/.test(after) ? `${head} ${after}` : head + after, caret: head.length };
}

/** 7 → "0:07". */
export function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/* ── What can go wrong ── */

export type DictationError =
  | 'denied' | 'no_microphone' | 'microphone_busy' | 'silence' | 'recognition_off' | 'recognition_unreachable' | 'language' | 'failed'
  | TranscriptionReason;

/** The names getUserMedia rejects with. */
export function microphoneError(name: string): DictationError {
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'denied';
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'no_microphone';
  if (name === 'NotReadableError' || name === 'AbortError') return 'microphone_busy';
  return 'failed';
}

/** The codes of a SpeechRecognitionErrorEvent. */
export function recognitionError(code: string): DictationError {
  switch (code) {
    case 'not-allowed': return 'denied';
    // Safari's answer while Siri and Dictation are both off.
    case 'service-not-allowed': return 'recognition_off';
    case 'audio-capture': return 'no_microphone';
    case 'network': return 'recognition_unreachable';
    case 'language-not-supported': return 'language';
    case 'no-speech': return 'silence';
    default: return 'failed';
  }
}

/** Worth sending the same recording once more. */
const REPEATABLE: readonly DictationError[] = ['failed', 'provider_unreachable', 'provider_timeout', 'provider_limit'];
export const canRepeat = (error: DictationError) => REPEATABLE.includes(error);

/* ── Its states ── */

export type DictationState =
  /** `landed`: the last one became text, which is said aloud. */
  | { phase: 'idle'; error: DictationError | null; repeat: boolean; landed?: boolean }
  /** Before the first recording: where the sound goes. `recorded`: it is made, and now goes elsewhere than was said. */
  | { phase: 'notice'; recorded?: boolean }
  /** The browser asks for the microphone. */
  | { phase: 'asking' }
  /** `heard`: what the browser's recognition has so far. */
  | { phase: 'listening'; since: number; heard: string }
  | { phase: 'transcribing' };

export type DictationEvent =
  | { type: 'notice' | 'ask' | 'stop' | 'done' | 'cancel' | 'dismiss' | 'repeat' | 'moved' }
  | { type: 'listen'; at: number }
  | { type: 'heard'; text: string }
  | { type: 'fail'; error: DictationError; repeat?: boolean };

export const IDLE: DictationState = { phase: 'idle', error: null, repeat: false };

/** An event that does not belong to the state changes nothing: a late answer cannot revive a cancelled recording. */
export function dictationReducer(state: DictationState, event: DictationEvent): DictationState {
  switch (event.type) {
    case 'notice': return state.phase === 'idle' ? { phase: 'notice' } : state;
    case 'ask': return state.phase === 'idle' || state.phase === 'notice' ? { phase: 'asking' } : state;
    case 'listen': return state.phase === 'asking' ? { phase: 'listening', since: event.at, heard: '' } : state;
    case 'heard': return state.phase === 'listening' ? { ...state, heard: event.text } : state;
    case 'stop': return state.phase === 'listening' ? { phase: 'transcribing' } : state;
    case 'moved': return state.phase === 'transcribing' ? { phase: 'notice', recorded: true } : state;
    case 'repeat': return (state.phase === 'idle' && state.repeat) || (state.phase === 'notice' && state.recorded) ? { phase: 'transcribing' } : state;
    case 'fail': return state.phase === 'idle' ? state : { phase: 'idle', error: event.error, repeat: !!event.repeat };
    case 'done': return state.phase === 'transcribing' ? { phase: 'idle', error: null, repeat: false, landed: true } : state;
    case 'cancel': return state.phase === 'idle' ? state : IDLE;
    case 'dismiss': return state.phase === 'idle' ? IDLE : state;
  }
}

/** The microphone is on, or about to be. */
export const holdsMicrophone = (state: DictationState) => state.phase === 'asking' || state.phase === 'listening';
