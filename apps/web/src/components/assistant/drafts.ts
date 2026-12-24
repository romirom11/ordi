/**
 * The unsent message of each conversation, or of one that does not exist yet
 * under its own name (newChats.ts). It outlives the panel, a page
 * change and a reload; two windows keep their own (see draftStorage).
 * Kept outside React state: a keystroke re-renders the composer, not the app.
 */
import { useMemo, useSyncExternalStore } from 'react';
import type { SkillView } from '@ordi/shared';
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

const movers = new Set<(from: string, to: string) => void>();
/** Hears of a draft that changed its place, for text that is still on its way to it (dictation). */
export function onDraftMoved(cb: (from: string, to: string) => void): () => void {
  movers.add(cb);
  return () => { movers.delete(cb); };
}

/** A conversation got its id: what was typed since its first message goes with it. */
export function moveDraft(userId: string, from: string, to: string): void {
  for (const moved of movers) moved(from, to);
  const skill = loadSkill(userId, from);
  if (skill) {
    saveSkill(userId, from, null);
    saveSkill(userId, to, skill);
  }
  const text = loadDraft(userId, from);
  if (!text) return;
  saveDraft(userId, from, '');
  addToDraft(userId, to, text);
}

/** A message that was not sent goes back before what was typed since. */
export function returnToDraft(userId: string, place: string, message: string, skill: PickedSkill | null = null): void {
  // A skill picked since is the next message's; the one that failed then waits as text alone.
  if (skill && !loadSkill(userId, place)) saveSkill(userId, place, skill);
  const since = loadDraft(userId, place);
  saveDraft(userId, place, message && since.trim() ? `${message}\n${since}` : message || since);
}

/** Text handed over from elsewhere (the command palette) joins what was already being written. */
export function addToDraft(userId: string, place: string, text: string): void {
  const kept = loadDraft(userId, place);
  saveDraft(userId, place, kept.trim() ? `${kept.trimEnd()}\n${text}` : text);
}

/** The skill picked for the unsent message, kept and moved with its text: in the version that was picked, and whose it is when it is somebody else's. */
export interface PickedSkill { id: string; name: string; version: number; by: string | null }

export const pickedSkill = (s: SkillView): PickedSkill => ({ id: s.id, name: s.name, version: s.version, by: s.mine ? null : s.owner.name });

const skillKeyOf = (userId: string, place: string) => draftStorageKey(userId, 'assistant-skill', place);

function readSkill(kept: string | null): PickedSkill | null {
  try {
    const s = JSON.parse(kept ?? 'null') as Partial<PickedSkill> | null;
    return typeof s?.id === 'string' && typeof s.name === 'string' && typeof s.version === 'number'
      ? { id: s.id, name: s.name, version: s.version, by: typeof s.by === 'string' ? s.by : null } : null;
  } catch { return null; }
}

export function useDraftSkill(userId: string, place: string): PickedSkill | null {
  // The stored string: the same one is the same snapshot.
  const kept = useSyncExternalStore(subscribe, () => appDraftStore.getItem(skillKeyOf(userId, place)));
  return useMemo(() => readSkill(kept), [kept]);
}

export function loadSkill(userId: string, place: string): PickedSkill | null {
  return readSkill(appDraftStore.getItem(skillKeyOf(userId, place)));
}

export function saveSkill(userId: string, place: string, skill: PickedSkill | null): void {
  const key = skillKeyOf(userId, place);
  try {
    if (skill) appDraftStore.setItem(key, JSON.stringify(skill));
    else appDraftStore.removeItem(key);
  } catch { /* as for the text */ }
  for (const changed of listeners) changed();
}
