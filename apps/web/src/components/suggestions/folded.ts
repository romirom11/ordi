/**
 * Decided suggestions stay where they were as one line, with Undo, until the
 * person leaves: the server's list no longer has them, and a card that just
 * vanishes leaves one wondering what the click did.
 */
import type { SuggestionView } from '@ordi/shared';

/** What the person did to it: the line names it. */
export type FoldedAs = 'accepted' | 'gone' | 'snoozed' | 'dismissed' | 'kind_off';

export interface Folded {
  as: FoldedAs;
  view: SuggestionView;
  /** Where it stood in its list. */
  index: number;
  /** For a snooze: what was picked. */
  until?: string;
}

export interface SuggestionRow { view: SuggestionView; folded: Folded | null }

/** The live list with the folded ones back in their places. One that is folded never shows twice, whatever a stale list still says. */
export function withFolded(live: readonly SuggestionView[], folded: readonly Folded[]): SuggestionRow[] {
  const gone = new Set(folded.map((f) => f.view.id));
  const rows: SuggestionRow[] = live.filter((v) => !gone.has(v.id)).map((view) => ({ view, folded: null }));
  for (const f of [...folded].sort((a, b) => a.index - b.index)) rows.splice(Math.min(f.index, rows.length), 0, { view: f.view, folded: f });
  return rows;
}

/** How an accept ended: nothing to fold when it failed, for the card stays open with the reason. */
export function foldOf(after: SuggestionView): FoldedAs | null {
  if (after.status === 'accepted') return 'accepted';
  return after.status === 'resolved' ? 'gone' : null;
}
