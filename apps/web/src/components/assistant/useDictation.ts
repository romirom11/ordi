/**
 * One dictation at a time (plan 2026-12-24-006, U1, R1-R4): from the press to
 * the text in the draft. It belongs to the panel, not to a conversation: the
 * person may open another one meanwhile, and the text still goes to the draft
 * it was started for. Nothing is ever sent (KD1).
 */
import { useCallback, useEffect, useMemo, useReducer, useRef, type RefObject } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { DICTATION_MAX_SECONDS, TRANSCRIPTION_REASONS, type TranscriptionReason } from '@ordi/shared';
import { api, ApiError } from '../../lib/api';
import { isTauri } from '../../lib/desktop';
import { translate, useLocale } from '../../lib/i18n';
import { loadPref, savePref, stringPref, usePersistedState } from '../../lib/prefs';
import type { AssistantStatus } from '../../lib/queries';
import { toast } from '../overlays';
import { canRecognise, canRecord, CaptureError, recognise, record, type Capture } from './capture';
import {
  IDLE, canRepeat, dictationMode, dictationReducer, holdsMicrophone, insertSpoken, recognitionVendor,
  type DictationError, type DictationLang, type DictationMode, type DictationState,
} from './dictation';
import { loadDraft, onDraftMoved, saveDraft } from './drafts';

/** One recording and where its text goes. */
interface Take {
  mode: DictationMode;
  /** Whom the speaker was told the sound goes to; the API sends it nowhere else. */
  destination: string;
  /** Follows a new conversation to its id. */
  place: string;
  /** The draft and the cursor in it, as they were at the press. */
  draft: string;
  caret: number;
  abort: AbortController;
  capture: Capture<Blob | string> | null;
  /** It ended before `capture` was here to be stopped. */
  ended: boolean;
  /** Kept in memory only while sending it once more makes sense. */
  blob: Blob | null;
  /** On its way to becoming text: a second press changes nothing. */
  working: boolean;
  forget: () => void;
}

export interface Dictation {
  mode: DictationMode | null;
  state: DictationState;
  /** Something is going on: Escape ends it instead of closing the panel. */
  busy: boolean;
  /** Where the text will land, while something is going on. */
  place: string | null;
  /** Who gets the sound: the workspace's provider or the browser's maker, if known. */
  listener: string | null;
  lang: DictationLang;
  setLang: (lang: DictationLang) => void;
  levelRef: RefObject<HTMLDivElement | null>;
  press: () => void;
  agree: () => void;
  stop: () => void;
  cancel: () => void;
  repeat: () => void;
  dismiss: () => void;
}

const reasonOf = (e: unknown): DictationError => {
  if (e instanceof CaptureError) return e.reason;
  if (e instanceof ApiError) {
    const reason = (e.details as { reason?: string } | undefined)?.reason;
    if (reason && (TRANSCRIPTION_REASONS as readonly string[]).includes(reason)) return reason as TranscriptionReason;
  }
  return 'failed';
};

export function useDictation({ userId, place, composerAt, composerRef, transcription, ready, closing, onLanded }: {
  userId: string;
  place: string;
  /** The place whose composer is on screen (AssistantContext). */
  composerAt: RefObject<string | null>;
  composerRef: RefObject<HTMLDivElement | null>;
  /** Whom the workspace's transcription sends recordings to. */
  transcription: { id: string; name: string } | null;
  /** The status was read: until then it is not known which way to listen. */
  ready: boolean;
  closing: boolean;
  /** The text is in the draft on screen, with the cursor after it. */
  onLanded: (textarea: HTMLTextAreaElement) => void;
}): Dictation {
  const qc = useQueryClient();
  const locale = useLocale();
  const [state, dispatch] = useReducer(dictationReducer, IDLE);
  const [chosen, setLang] = usePersistedState<DictationLang | null>('ordi:dictation:lang', null, (raw) => (raw === 'uk' || raw === 'en' ? raw : null));
  const lang = chosen ?? locale;
  const mode = useMemo(() => (!ready ? null : dictationMode({
    transcription: !!transcription, recorder: canRecord(), recognition: canRecognise(), desktop: isTauri,
  })), [ready, !!transcription]); // eslint-disable-line react-hooks/exhaustive-deps
  const destination = (mode === 'server' && transcription?.id) || '';
  const listener = mode === 'server' ? transcription?.name ?? null : mode === 'browser' ? recognitionVendor(navigator.userAgent) : null;

  const levelRef = useRef<HTMLDivElement>(null);
  const mounted = useRef(true);
  const take = useRef<Take | null>(null);
  const landed = useRef(onLanded);
  landed.current = onLanded;

  /** Over: nothing of this take is waited for, and nothing of it is kept. */
  const drop = useCallback(() => {
    const t = take.current;
    take.current = null;
    if (!t) return;
    t.abort.abort();
    t.capture?.cancel();
    t.forget();
  }, []);

  const cancel = useCallback(() => { drop(); dispatch({ type: 'cancel' }); }, [drop]);

  const fail = useCallback((t: Take, e: unknown) => {
    if (take.current !== t) return;
    const error = reasonOf(e);
    // The panel was closed while it became text: there is nowhere else to say it.
    if (!mounted.current) { drop(); toast.error(translate(`dictation.error.${error}`)); return; }
    // Switched off meanwhile: the button changes with what the workspace has now.
    if (error === 'destination_changed' && t.blob) {
      // The recording waits here until the speaker has read where it would go now.
      void qc.refetchQueries({ queryKey: ['assistant', 'status'] }).then(() => {
        if (take.current !== t) return;
        const now = qc.getQueryData<AssistantStatus>(['assistant', 'status'])?.transcription;
        if (now && mounted.current) { dispatch({ type: 'moved' }); return; }
        drop();
        const left: DictationError = now ? 'destination_changed' : 'voice_off';
        if (mounted.current) dispatch({ type: 'fail', error: left });
        else toast.error(translate(`dictation.error.${left}`));
      });
      return;
    }
    if (error === 'voice_off') void qc.invalidateQueries({ queryKey: ['assistant', 'status'] });
    const repeat = !!t.blob && canRepeat(error);
    if (!repeat) drop();
    dispatch({ type: 'fail', error, repeat });
  }, [drop, qc]);

  const land = useCallback((t: Take, spoken: string) => {
    const draft = loadDraft(userId, t.place);
    const textarea = composerAt.current === t.place ? composerRef.current?.querySelector('textarea') ?? null : null;
    // On screen, at the cursor as it is now; elsewhere where it was, unless the draft changed since.
    const at = textarea ? textarea.selectionEnd : draft === t.draft ? t.caret : draft.length;
    const next = insertSpoken(draft, at, spoken);
    saveDraft(userId, t.place, next.text);
    if (textarea) {
      requestAnimationFrame(() => {
        if (!textarea.isConnected || textarea.value !== next.text) return;
        textarea.setSelectionRange(next.caret, next.caret);
        landed.current(textarea);
      });
    }
  }, [userId, composerAt, composerRef]);

  const transcribe = useCallback(async (t: Take) => {
    if (t.working) return;
    t.working = true;
    try {
      let spoken: string;
      if (t.mode === 'server') {
        t.blob ??= await t.capture!.stop() as Blob;
        const form = new FormData();
        form.append('destination', t.destination);
        form.append('file', t.blob, 'recording');
        spoken = (await api.postForm<{ text: string }>('/assistant/transcriptions', form, t.abort.signal)).text;
      } else spoken = await t.capture!.stop() as string;
      if (take.current !== t) return;
      if (!spoken.trim()) throw new CaptureError('silence');
      land(t, spoken);
      drop();
      dispatch({ type: 'done' });
    } catch (e) { t.working = false; fail(t, e); }
  }, [land, drop, fail]);

  const stop = useCallback(() => {
    const t = take.current;
    if (!t?.capture || t.blob) return;
    dispatch({ type: 'stop' });
    void transcribe(t);
  }, [transcribe]);

  const listen = useCallback(async () => {
    // A double press: the first one is already at it.
    if (!mode || (take.current && !take.current.blob)) return;
    drop();
    const textarea = composerRef.current?.querySelector('textarea');
    const draft = loadDraft(userId, place);
    const t: Take = {
      mode, destination, place, draft, caret: textarea?.selectionEnd ?? draft.length, abort: new AbortController(), capture: null, ended: false, blob: null, working: false, forget: () => {},
    };
    t.forget = onDraftMoved((from, to) => { if (t.place === from) t.place = to; });
    take.current = t;
    dispatch({ type: 'ask' });
    const listeners = {
      onLevel: (level: number) => levelRef.current?.style.setProperty('--level', level.toFixed(2)),
      onEnd: () => { t.ended = true; if (take.current === t) stop(); },
    };
    try {
      const capture = mode === 'server'
        ? await record(listeners, t.abort.signal)
        : await recognise({ ...listeners, lang, onHeard: (text) => { if (take.current === t) dispatch({ type: 'heard', text }); } }, t.abort.signal);
      if (take.current !== t) { capture.cancel(); return; }
      t.capture = capture;
      dispatch({ type: 'listen', at: Date.now() });
      if (t.ended) stop();
    } catch (e) { fail(t, e); }
  }, [mode, destination, lang, place, userId, composerRef, drop, stop, fail]);

  // Said once for each listener: another provider, or another browser, is told again.
  const toldKey = `ordi:dictation:told:${userId}`;
  const told = `${mode}:${destination || (listener ?? '')}`;
  const press = useCallback(() => {
    dispatch({ type: 'dismiss' });
    if (loadPref(toldKey, '', stringPref()) === told) void listen();
    else dispatch({ type: 'notice' });
  }, [toldKey, told, listen]);
  const agree = useCallback(() => {
    savePref(toldKey, told);
    const t = take.current;
    if (!t?.blob) { void listen(); return; }
    // Switched off while the notice was read.
    if (mode !== 'server') { fail(t, new CaptureError('voice_off')); return; }
    // Made already, for a service that changed since: it goes to the one just read about.
    t.destination = destination;
    dispatch({ type: 'repeat' });
    void transcribe(t);
  }, [toldKey, told, mode, destination, listen, transcribe, fail]);

  const repeat = useCallback(() => {
    const t = take.current;
    if (!t?.blob) return;
    dispatch({ type: 'repeat' });
    void transcribe(t);
  }, [transcribe]);
  const dismiss = useCallback(() => { drop(); dispatch({ type: 'dismiss' }); }, [drop]);

  const listening = state.phase === 'listening';
  useEffect(() => {
    if (!listening) return;
    const id = setTimeout(stop, DICTATION_MAX_SECONDS * 1000);
    // The desktop window closed to the tray: nobody sees that it listens.
    const hidden = () => { if (isTauri && document.visibilityState === 'hidden') stop(); };
    document.addEventListener('visibilitychange', hidden);
    return () => { clearTimeout(id); document.removeEventListener('visibilitychange', hidden); };
  }, [listening, stop]);

  // Hidden before the microphone was allowed: a yes given later starts nothing.
  const asking = state.phase === 'asking';
  useEffect(() => {
    if (!asking) return;
    const hidden = () => { if (document.visibilityState === 'hidden') cancel(); };
    document.addEventListener('visibilitychange', hidden);
    return () => document.removeEventListener('visibilitychange', hidden);
  }, [asking, cancel]);

  // The panel closes: the microphone goes off with it. What is already recorded still becomes text in its draft.
  const last = useRef(state);
  last.current = state;
  useEffect(() => { if (closing && last.current.phase !== 'transcribing') cancel(); }, [closing, cancel]);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; if (last.current.phase !== 'transcribing') drop(); };
  }, [drop]);

  return {
    mode, state, busy: state.phase !== 'idle', place: holdsMicrophone(state) || state.phase === 'transcribing' ? take.current?.place ?? null : null,
    listener, lang, setLang, levelRef, press, agree, stop, cancel, repeat, dismiss,
  };
}
