/**
 * Saving a project's code review settings without undoing somebody else's
 * change. The API takes a save only over the current version, but the page
 * refreshes under an open edit, so the current version alone proves nothing:
 * what counts is whether the edited field is still what the editor saw.
 * Pure, so the rules are unit-tested; useSaveCodeReviewSettings applies them.
 */
import type { CodeReviewSettingsInput } from '@ordi/shared';
import type { CodeReviewSettings } from './reviews';

export type SettingsValues = Omit<CodeReviewSettingsInput, 'version'>;
export type SettingsField = keyof SettingsValues;

/** What an edit started from: the fields as they were on screen, and how many saves of this page had gone through by then. */
export interface Basis { values: SettingsValues; saves: number }

const valueOf = (s: CodeReviewSettings, field: SettingsField) => (field === 'agentUserId' ? s.agent?.id ?? null : s[field]);

export function basisOf(s: CodeReviewSettings, fields: readonly SettingsField[], saves: number): Basis {
  return { values: Object.fromEntries(fields.map((f) => [f, valueOf(s, f)])), saves };
}

/** The basis moved forward over what this page itself has saved since (`own`: every save that went through, in order). */
export function basisNow(basis: Basis, own: readonly SettingsValues[]): SettingsValues {
  const values = { ...basis.values };
  for (const saved of own.slice(basis.saves)) {
    for (const f of Object.keys(values) as SettingsField[]) if (saved[f] !== undefined) Object.assign(values, { [f]: saved[f] });
  }
  return values;
}

/**
 * How to save `changes` over the settings as they are now: with their
 * version when only other fields have moved since the edit began, or not at
 * all when somebody else changed a field it rests on to something else.
 */
export function planSave(changes: SettingsValues, basis: Basis, own: readonly SettingsValues[], now: CodeReviewSettings): { version: number } | { changedElsewhere: SettingsField[] } {
  const seen = basisNow(basis, own);
  const changedElsewhere = (Object.keys(seen) as SettingsField[]).filter((f) => valueOf(now, f) !== seen[f] && valueOf(now, f) !== changes[f]);
  return changedElsewhere.length ? { changedElsewhere } : { version: now.version };
}

/**
 * An open edit of one field beside the saved value: `clean` when there is
 * nothing to save, `dirty` when it can be saved, `changed` when somebody else
 * changed the field meanwhile and the editor has to choose. `mine` is null
 * for what cannot be read as a value yet.
 */
export function draftState(field: SettingsField, mine: string | number | null, basis: Basis, own: readonly SettingsValues[], now: CodeReviewSettings): 'clean' | 'dirty' | 'changed' {
  const saved = valueOf(now, field);
  const seen = basisNow(basis, own)[field];
  if (mine === saved || mine === seen) return 'clean';
  return saved === seen ? 'dirty' : 'changed';
}
