/**
 * Listening (plan 2026-12-24-006, U1): the microphone recorded for the
 * workspace's transcription, or given to the browser's own recognition.
 * Whatever ends a capture – stop, cancel, an error, the device unplugged –
 * releases the microphone.
 */
import { DICTATION_MAX_BYTES } from '@ordi/shared';
import { microphoneError, recognitionError, recorderType, type DictationError, type DictationLang } from './dictation';

/** What the recognition API looks like; TypeScript has no types for it. */
interface Recognition extends EventTarget {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  start: (track?: MediaStreamTrack) => void;
  stop: () => void;
  abort: () => void;
}
type RecognitionResults = ArrayLike<ArrayLike<{ transcript: string }>>;

const recognitionClass = (): (new () => Recognition) | undefined => {
  const w = window as unknown as Record<string, (new () => Recognition) | undefined>;
  return w.SpeechRecognition ?? w.webkitSpeechRecognition;
};

const recordedType = (): string | null =>
  (typeof MediaRecorder === 'undefined' || !navigator.mediaDevices ? null : recorderType((type) => MediaRecorder.isTypeSupported(type)));

export const canRecord = () => recordedType() !== null;
/** Without https the browser gives a page neither. */
export const canRecognise = () => window.isSecureContext && !!recognitionClass();

export class CaptureError extends Error {
  constructor(readonly reason: DictationError) { super(reason); }
}

export interface Capture<T> {
  /** Ends it and answers with what there is. */
  stop: () => Promise<T>;
  cancel: () => void;
}

interface Listeners {
  /** 0 to 1, as the voice goes. */
  onLevel: (level: number) => void;
  /** It ended by itself: the device went away, or the browser stopped listening. */
  onEnd: () => void;
}

interface Microphone { stream: MediaStream; release: () => void }

async function openMicrophone(onLevel: (level: number) => void, signal: AbortSignal): Promise<Microphone> {
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch (e) {
    throw new CaptureError(microphoneError((e as Error)?.name ?? ''));
  }
  const stopTracks = () => { for (const track of stream.getTracks()) track.stop(); };
  // Called off while the person was being asked.
  if (signal.aborted) { stopTracks(); throw new CaptureError('failed'); }
  let stopMeter = () => {};
  try { stopMeter = meter(stream, onLevel); } catch { /* no Web Audio: the clock still shows that it listens */ }
  return { stream, release: () => { stopMeter(); stopTracks(); } };
}

function meter(stream: MediaStream, onLevel: (level: number) => void): () => void {
  const audio = new AudioContext();
  // Safari starts it asleep when the press is a question ago.
  void audio.resume().catch(() => {});
  const analyser = audio.createAnalyser();
  analyser.fftSize = 1024;
  audio.createMediaStreamSource(stream).connect(analyser);
  const wave = new Float32Array(analyser.fftSize);
  let frame = 0;
  const draw = () => {
    analyser.getFloatTimeDomainData(wave);
    let sum = 0;
    for (const x of wave) sum += x * x;
    // Speech is quiet by the numbers: about 0.02 to 0.2.
    onLevel(Math.min(1, Math.sqrt(sum / wave.length) * 6));
    frame = requestAnimationFrame(draw);
  };
  draw();
  return () => { cancelAnimationFrame(frame); void audio.close().catch(() => {}); };
}

/** Records the microphone: one sound file at the end, only ever in this page's memory. */
export async function record({ onLevel, onEnd }: Listeners, signal: AbortSignal): Promise<Capture<Blob>> {
  const type = recordedType();
  if (!type) throw new CaptureError('failed');
  const mic = await openMicrophone(onLevel, signal);
  const parts: Blob[] = [];
  let ended = false;
  let whole: (blob: Blob) => void = () => {};
  const finished = new Promise<Blob>((resolve) => { whole = resolve; });
  try {
    const recorder = new MediaRecorder(mic.stream, { mimeType: type, audioBitsPerSecond: 64_000 });
    recorder.ondataavailable = (e) => { if (e.data.size) parts.push(e.data); };
    recorder.onstop = () => {
      mic.release();
      whole(new Blob(parts, { type: type.split(';')[0]! }));
      if (!ended) { ended = true; onEnd(); }
    };
    recorder.onerror = () => { if (recorder.state !== 'inactive') recorder.stop(); };
    recorder.start();
    const finish = () => {
      ended = true;
      if (recorder.state !== 'inactive') recorder.stop();
    };
    return {
      stop: async () => {
        finish();
        const blob = await finished;
        if (blob.size > DICTATION_MAX_BYTES) throw new CaptureError('too_large');
        if (!blob.size) throw new CaptureError('silence');
        return blob;
      },
      cancel: () => { finish(); mic.release(); },
    };
  } catch {
    mic.release();
    throw new CaptureError('failed');
  }
}

const LANGUAGE_TAG: Record<DictationLang, string> = { uk: 'uk-UA', en: 'en-US' };
/** How long a stopped recognition may think about the last words. */
const LAST_WORDS_MS = 4000;

/**
 * Chrome and Edge on a computer take the microphone as a track, so its level
 * can be shown and the page itself releases it. Elsewhere the recognition
 * opens its own, and a second one beside it can silence the first.
 */
function takesTrack(): boolean {
  const data = (navigator as { userAgentData?: { mobile?: boolean } }).userAgentData;
  return !!data && !data.mobile && !!navigator.mediaDevices;
}

/** The browser's own recognition, in one language at a time. */
export async function recognise(
  { lang, onLevel, onHeard, onEnd }: Listeners & { lang: DictationLang; onHeard: (text: string) => void }, signal: AbortSignal,
): Promise<Capture<string>> {
  const Recogniser = recognitionClass();
  if (!Recogniser) throw new CaptureError('failed');
  const mic = takesTrack() ? await openMicrophone(onLevel, signal) : null;
  const recognition = new Recogniser();
  recognition.lang = LANGUAGE_TAG[lang];
  recognition.continuous = true;
  recognition.interimResults = true;

  let heard = '';
  let error: DictationError | null = null;
  let started = false;
  let ended = false;
  let stopping = false;
  let settle: () => void = () => {};
  let refuse: (e: CaptureError) => void = () => {};
  const finished = new Promise<void>((resolve) => { settle = resolve; });
  const over = () => {
    if (ended) return;
    ended = true;
    mic?.release();
    settle();
    if (!started) refuse(new CaptureError(error ?? 'failed'));
    else if (!stopping) onEnd();
  };
  recognition.addEventListener('result', (e) => {
    // The whole list each time: a phone may send the same words again.
    const results = Array.from((e as unknown as { results: RecognitionResults }).results, (r) => r[0]?.transcript ?? '');
    heard = results.join(' ').replace(/\s+/g, ' ').trim();
    if (!stopping && !ended) onHeard(heard);
  });
  // Safari may say why it stopped and never that it ended: the error is the end.
  recognition.addEventListener('error', (e) => {
    if (ended) return;
    error = recognitionError((e as unknown as { error: string }).error);
    over();
    try { recognition.abort(); } catch { /* over anyway */ }
  });
  if (!mic) {
    recognition.addEventListener('speechstart', () => onLevel(0.6));
    recognition.addEventListener('speechend', () => onLevel(0));
  }

  const cancel = () => { stopping = true; over(); try { recognition.abort(); } catch { /* never started */ } };
  try {
    await new Promise<void>((resolve, reject) => {
      refuse = reject;
      recognition.addEventListener('start', () => { if (ended) return; started = true; resolve(); });
      recognition.addEventListener('end', over);
      signal.addEventListener('abort', cancel);
      if (mic) recognition.start(mic.stream.getAudioTracks()[0]);
      else recognition.start();
    });
  } catch (e) {
    mic?.release();
    throw e instanceof CaptureError ? e : new CaptureError('failed');
  }
  return {
    stop: async () => {
      stopping = true;
      if (!ended) {
        const giveUp = setTimeout(cancel, LAST_WORDS_MS);
        recognition.stop();
        await finished;
        clearTimeout(giveUp);
      }
      if (heard) return heard;
      throw new CaptureError(error ?? 'silence');
    },
    cancel,
  };
}
