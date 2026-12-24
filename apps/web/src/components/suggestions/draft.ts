/**
 * "Edit first", from the moment the form opened: the values it started from
 * and the version they belong to. The card behind it goes on changing (the
 * assistant edits the draft, a new fact comes in), and what is sent has to be
 * measured against what the person had in front of them.
 */
import type { SuggestionActionView } from '@ordi/shared';

export interface Draft {
  action: string;
  rev: string;
  /** The fields as they were. */
  fields: SuggestionActionView['fields'];
}

export const openDraft = (a: SuggestionActionView): Draft => ({ action: a.id, rev: a.rev ?? '', fields: a.fields });

/** What accepting or saving sends: only what the person changed, and the version they changed. */
export function draftBody(d: Draft, values: Readonly<Record<string, string>>): { action: string; rev: string; edits: Record<string, string> } {
  const edits = Object.fromEntries(d.fields.filter((f) => values[f.key] !== f.value).map((f) => [f.key, values[f.key] ?? '']));
  return { action: d.action, rev: d.rev, edits };
}

/** The first line still waiting for the person to write it, with where it stands in the text. */
export function unwritten(d: Draft, values: Readonly<Record<string, string>>): { key: string; from: number; to: number } | null {
  for (const f of d.fields) {
    if (!f.fillIn) continue;
    const text = values[f.key] ?? '';
    const bracketed = text.indexOf(`[${f.fillIn}]`);
    if (bracketed >= 0) return { key: f.key, from: bracketed, to: bracketed + f.fillIn.length + 2 };
    const at = text.indexOf(f.fillIn);
    if (at >= 0) return { key: f.key, from: at, to: at + f.fillIn.length };
  }
  return null;
}

/** The action became another one while the form was open: sending is refused until the person looks. */
export const isOutdated = (d: Draft, now: Pick<SuggestionActionView, 'rev'>): boolean => d.rev !== now.rev;
