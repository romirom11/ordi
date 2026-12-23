/**
 * The unsent message of each conversation. It outlives the panel, a page
 * change and a reload; two windows keep their own (see draftStorage).
 * Kept outside React state: a keystroke re-renders the composer, not the app.
 */
import { draftStorageKey } from '../../lib/draftSync';
import { appDraftStore } from '../../lib/useDraftSync';

const keyOf = (userId: string, conversationId: string | null) => draftStorageKey(userId, 'assistant', conversationId ?? 'new');

export function loadDraft(userId: string, conversationId: string | null): string {
  return appDraftStore.getItem(keyOf(userId, conversationId)) ?? '';
}

export function saveDraft(userId: string, conversationId: string | null, text: string): void {
  const key = keyOf(userId, conversationId);
  try {
    if (text) appDraftStore.setItem(key, text);
    else appDraftStore.removeItem(key);
  } catch { /* no device storage: the store's in-memory copy still outlives the panel */ }
}

/** Text handed over from elsewhere (the command palette) joins what was already being written. */
export function addToDraft(userId: string, conversationId: string | null, text: string): void {
  const kept = loadDraft(userId, conversationId);
  saveDraft(userId, conversationId, kept.trim() ? `${kept.trimEnd()}\n${text}` : text);
}
