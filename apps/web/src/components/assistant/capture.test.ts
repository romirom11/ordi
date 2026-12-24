/** The browser's recognition as Safari behaves: no track to hand over, and an `error` that may be all it says. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CaptureError, recognise } from './capture';

class Recognition extends EventTarget {
  static last: Recognition;
  aborted = 0;
  constructor() { super(); Recognition.last = this; }
  start(): void {}
  stop(): void {}
  abort(): void { this.aborted += 1; this.fire('error', { error: 'aborted' }); }
  fire(type: string, detail: object = {}): void { this.dispatchEvent(Object.assign(new Event(type), detail)); }
}

const start = () => {
  const onEnd = vi.fn();
  const abort = new AbortController();
  const capture = recognise({ lang: 'uk', onLevel: () => {}, onHeard: () => {}, onEnd }, abort.signal);
  capture.catch(() => {});
  return { capture, onEnd, abort };
};
/** What a promise came to, or 'pending' when nothing settled it. */
const outcome = (p: Promise<unknown>) => Promise.race([
  p.then(() => 'started', (e) => (e instanceof CaptureError ? e.reason : String(e))),
  new Promise((done) => { setTimeout(() => done('pending'), 50); }),
]);

beforeEach(() => {
  vi.stubGlobal('window', { webkitSpeechRecognition: Recognition, isSecureContext: true });
  vi.stubGlobal('navigator', {});
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('the browser’s recognition', () => {
  it('refused with an error and no end is refused all the same, and a late end changes nothing', async () => {
    const { capture, onEnd } = start();
    Recognition.last.fire('error', { error: 'not-allowed' });
    expect(await outcome(capture)).toBe('denied');
    expect(Recognition.last.aborted).toBe(1);
    Recognition.last.fire('end');
    Recognition.last.fire('start');
    expect(onEnd).not.toHaveBeenCalled();
  });

  it('that breaks off with an error and no end is over, once, with that error', async () => {
    const { capture, onEnd } = start();
    Recognition.last.fire('start');
    const listening = await capture;
    Recognition.last.fire('error', { error: 'network' });
    expect(onEnd).toHaveBeenCalledTimes(1);
    Recognition.last.fire('end');
    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(await outcome(listening.stop())).toBe('recognition_unreachable');
  });

  it('called off before it started never starts', async () => {
    const { capture, abort } = start();
    abort.abort();
    expect(await outcome(capture)).toBe('failed');
    expect(Recognition.last.aborted).toBe(1);
  });
});
