import { describe, expect, it } from 'vitest';
import { restoreNewChats, sendEnded, sendStarted, showNew, startNew, type NewChats } from './newChats';

const drafts = (...names: string[]) => (name: string) => names.includes(name);
const none = drafts();
const first: NewChats = { current: 'new', unsent: [], sending: [] };

describe('new conversations before the server knows them', () => {
  it('stays with the one being written', () => {
    expect(startNew(first, none)).toEqual(first);
    expect(startNew(first, drafts('new'))).toEqual(first);
  });

  it('starts another while the first is on its way, each under its own name', () => {
    const second = startNew(sendStarted(first, 'new'), none);
    expect(second.current).toBe('new-2');
    const third = startNew(sendStarted(second, 'new-2'), none);
    expect(third.current).toBe('new-3');
    // Created: the name is free again.
    expect(startNew(sendStarted(sendEnded(third, 'new'), 'new-3'), none).current).toBe('new');
  });

  it('keeps one that failed apart from the one being written, and comes back to it', () => {
    const second = startNew(sendStarted(first, 'new'), none);
    const failed = sendEnded(second, 'new', true);
    expect(failed).toEqual({ current: 'new-2', unsent: ['new'], sending: [] });
    // Something is being written here: it stays. Empty, or sent, the unsent one is next.
    expect(startNew(failed, drafts('new', 'new-2'))).toEqual(failed);
    expect(startNew(failed, drafts('new'))).toMatchObject({ current: 'new', unsent: [] });
    expect(startNew(sendStarted(failed, 'new-2'), drafts('new'))).toMatchObject({ current: 'new', unsent: [] });
  });

  it('one that failed on screen is just not sent', () => {
    expect(sendEnded(sendStarted(first, 'new'), 'new', true)).toEqual(first);
  });

  it('goes to the unsent one when asked, and loses nothing being written', () => {
    const s: NewChats = { current: 'new-2', unsent: ['new'], sending: [] };
    expect(showNew(s, 'new', drafts('new', 'new-2'))).toEqual({ current: 'new', unsent: ['new-2'], sending: [] });
    expect(showNew(s, 'new', drafts('new'))).toEqual({ current: 'new', unsent: [], sending: [] });
  });

  it('finds what was being written after a reload', () => {
    expect(restoreNewChats(none)).toEqual(first);
    expect(restoreNewChats(drafts('new-2', 'new-4'))).toEqual({ current: 'new-2', unsent: ['new-4'], sending: [] });
  });
});
