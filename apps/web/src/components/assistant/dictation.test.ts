import { describe, it, expect } from 'vitest';
import {
  IDLE, canRepeat, clock, dictationMode, dictationReducer, holdsMicrophone, insertSpoken, microphoneError, recognitionError, recognitionVendor, recorderType,
  type DictationEvent, type DictationState,
} from './dictation';

const run = (...events: DictationEvent[]) => events.reduce<DictationState>(dictationReducer, IDLE);

describe('which way to recognise speech', () => {
  const chrome = { transcription: false, recorder: true, recognition: true, desktop: false };
  it('prefers the workspace, then the browser, then shows no button', () => {
    expect(dictationMode({ ...chrome, transcription: true })).toBe('server');
    expect(dictationMode(chrome)).toBe('browser');
    // AE2: Firefox without transcription.
    expect(dictationMode({ ...chrome, recognition: false })).toBeNull();
    expect(dictationMode({ ...chrome, recognition: false, transcription: true })).toBe('server');
    // Nothing to record with (no https): the browser's way, if it has one.
    expect(dictationMode({ ...chrome, transcription: true, recorder: false })).toBe('browser');
  });
  it('never offers the browser’s way in the desktop app', () => {
    expect(dictationMode({ ...chrome, desktop: true })).toBeNull();
    expect(dictationMode({ ...chrome, desktop: true, transcription: true })).toBe('server');
  });
  it('records what the browser can', () => {
    expect(recorderType(() => true)).toBe('audio/webm;codecs=opus');
    expect(recorderType((type) => type === 'audio/mp4')).toBe('audio/mp4');
    expect(recorderType(() => false)).toBeNull();
  });
  it('names whose servers may hear it', () => {
    const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) ';
    expect(recognitionVendor(`${mac}Chrome/159.0.0.0 Safari/537.36`)).toBe('Google');
    expect(recognitionVendor(`${mac}Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0`)).toBe('Microsoft');
    expect(recognitionVendor(`${mac}Version/27.0 Safari/605.1.15`)).toBe('Apple');
    expect(recognitionVendor('Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 CriOS/159.0 Mobile Safari/604.1')).toBe('Apple');
    expect(recognitionVendor(`${mac}Chrome/159.0.0.0 Safari/537.36 OPR/120.0`)).toBeNull();
  });
});

describe('where the text goes', () => {
  it('is put at the cursor, a space away from the words around it', () => {
    expect(insertSpoken('', 0, ' Створи задачу ')).toEqual({ text: 'Створи задачу', caret: 13 });
    expect(insertSpoken('First.', 6, 'Then this')).toEqual({ text: 'First. Then this', caret: 16 });
    expect(insertSpoken('First. ', 7, 'Then')).toEqual({ text: 'First. Then', caret: 11 });
    expect(insertSpoken('one three', 3, 'two')).toEqual({ text: 'one two three', caret: 7 });
    expect(insertSpoken('call , please', 5, 'Olena')).toEqual({ text: 'call Olena, please', caret: 10 });
    expect(insertSpoken('(', 1, 'aside')).toEqual({ text: '(aside', caret: 6 });
    expect(insertSpoken('line\n', 5, 'next')).toEqual({ text: 'line\nnext', caret: 9 });
  });
  it('survives a cursor beyond the text, and nothing said', () => {
    expect(insertSpoken('ab', 99, 'c').text).toBe('ab c');
    expect(insertSpoken('ab', -1, 'c').text).toBe('c ab');
    expect(insertSpoken('ab', 1, '  ')).toEqual({ text: 'ab', caret: 1 });
  });
});

describe('its states', () => {
  const listening: DictationEvent[] = [{ type: 'ask' }, { type: 'listen', at: 5 }];
  it('go from the press to the text', () => {
    expect(run({ type: 'notice' })).toEqual({ phase: 'notice' });
    expect(run({ type: 'notice' }, ...listening)).toEqual({ phase: 'listening', since: 5, heard: '' });
    expect(run(...listening, { type: 'heard', text: 'Hi' })).toMatchObject({ heard: 'Hi' });
    expect(run(...listening, { type: 'stop' })).toEqual({ phase: 'transcribing' });
    expect(run(...listening, { type: 'stop' }, { type: 'done' })).toEqual({ ...IDLE, landed: true });
  });
  it('a late answer revives nothing that was cancelled', () => {
    for (const late of [{ type: 'listen', at: 9 }, { type: 'heard', text: 'x' }, { type: 'stop' }, { type: 'done' }, { type: 'fail', error: 'failed' }, { type: 'repeat' }] as DictationEvent[]) {
      expect(run(...listening, { type: 'cancel' }, late), late.type).toEqual(IDLE);
    }
  });
  it('a second press while it listens starts nothing', () => {
    expect(run(...listening, { type: 'notice' }, { type: 'ask' })).toMatchObject({ phase: 'listening' });
  });
  it('a failure is said, and repeated only with something to repeat', () => {
    const failed = run(...listening, { type: 'stop' }, { type: 'fail', error: 'provider_timeout', repeat: true });
    expect(failed).toEqual({ phase: 'idle', error: 'provider_timeout', repeat: true });
    expect(dictationReducer(failed, { type: 'repeat' })).toEqual({ phase: 'transcribing' });
    expect(dictationReducer(failed, { type: 'dismiss' })).toEqual(IDLE);
    const denied = run({ type: 'ask' }, { type: 'fail', error: 'denied' });
    expect(dictationReducer(denied, { type: 'repeat' })).toBe(denied);
  });
  it('a recording whose service changed waits for a yes, and needs no second one', () => {
    const moved = run(...listening, { type: 'stop' }, { type: 'moved' });
    expect(moved).toEqual({ phase: 'notice', recorded: true });
    expect(dictationReducer(moved, { type: 'repeat' })).toEqual({ phase: 'transcribing' });
    expect(dictationReducer(moved, { type: 'cancel' })).toEqual(IDLE);
    // The first notice has nothing to send.
    expect(run({ type: 'notice' }, { type: 'repeat' })).toEqual({ phase: 'notice' });
  });
  it('knows when the microphone is held', () => {
    expect(holdsMicrophone(run({ type: 'ask' }))).toBe(true);
    expect(holdsMicrophone(run(...listening))).toBe(true);
    expect(holdsMicrophone(run(...listening, { type: 'stop' }))).toBe(false);
    expect(holdsMicrophone(run({ type: 'notice' }))).toBe(false);
  });
});

it('reads the browser’s errors', () => {
  expect(microphoneError('NotAllowedError')).toBe('denied');
  expect(microphoneError('NotFoundError')).toBe('no_microphone');
  expect(microphoneError('NotReadableError')).toBe('microphone_busy');
  expect(recognitionError('service-not-allowed')).toBe('recognition_off');
  expect(recognitionError('network')).toBe('recognition_unreachable');
  expect(recognitionError('no-speech')).toBe('silence');
  expect(canRepeat('provider_timeout')).toBe(true);
  expect(canRepeat('provider_key')).toBe(false);
});

it('writes the time as a clock', () => {
  expect([0, 7.9, 60, 180, -1].map(clock)).toEqual(['0:00', '0:07', '1:00', '3:00', '0:00']);
});
