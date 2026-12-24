/**
 * The unsent message of each conversation, or of one that does not exist yet
 * under its own name (newChats.ts). It outlives the panel, a page
 * change and a reload; two windows keep their own (see draftStorage).
 * Kept outside React state: a keystroke re-renders the composer, not the app.
 */
import { useSyncExternalStore } from 'react';
import { draftStorageKey } from '../../lib/draftSync';
import { appDraftStore } from '../../lib/useDraftSync';

const keyOf = (userId: string, place: string) => draftStorageKey(userId, 'assistant', place);

const listeners = new Set<() => void>();
const subscribe = (cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; };

/** The draft of `place` as it is now, whoever wrote it: the composer, the palette, or a message that came back. */
export function useDraft(userId: string, place: string): string {
  return useSyncExternalStore(subscribe, () => loadDraft(userId, place));
}

export function loadDraft(userId: string, place: string): string {
  return appDraftStore.getItem(keyOf(userId, place)) ?? '';
}

export function saveDraft(userId: string, place: string, text: string): void {
  const key = keyOf(userId, place);
  try {
    if (text) appDraftStore.setItem(key, text);
    else appDraftStore.removeItem(key);
  } catch { /* no device storage: the store's in-memory copy still outlives the panel */ }
  for (const changed of listeners) changed();
}

/** A conversation got its id: what was typed since its first message goes with it. */
export function moveDraft(userId: string, from: string, to: string): void {
  const text = loadDraft(userId, from);
  if (!text) return;
  saveDraft(userId, from, '');
  addToDraft(userId, to, text);
}

/** A message that was not sent goes back before what was typed since. */
export function returnToDraft(userId: string, place: string, message: string): void {
  const since = loadDraft(userId, place);
  saveDraft(userId, place, since.trim() ? `${message}\n${since}` : message);
}

/** Text handed over from elsewhere (the command palette) joins what was already being written. */
export function addToDraft(userId: string, place: string, text: string): void {
  const kept = loadDraft(userId, place);
  saveDraft(userId, place, kept.trim() ? `${kept.trimEnd()}\n${text}` : text);
}
