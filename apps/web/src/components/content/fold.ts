/**
 * Where a network folds a post behind "see more" (plan 2026-12-24-004, R13),
 * by its kind and in code points. Networks publish no exact figure and change
 * it, so these are the phone app's usual cut, shown as "about here". A kind
 * left out shows the whole post, or folds where nobody measured it: nothing
 * is claimed about it.
 */
const FOLD: Record<string, { chars: number; lines?: number }> = {
  // Lines count too: three short ones and a blank line already fold.
  linkedin: { chars: 140, lines: 3 },
  instagram: { chars: 125 },
  facebook: { chars: 125 },
  // Only a post longer than the ordinary one, which some accounts may write.
  x: { chars: 280 },
};

export interface FoldedText { head: string; rest: string }

/** The text before the fold and after it; `rest` is empty when all of it shows. */
export function foldText(text: string, kind: string): FoldedText {
  const fold = FOLD[kind];
  if (!fold) return { head: text, rest: '' };
  const points = [...text];
  let at = Math.min(points.length, fold.chars);
  if (fold.lines) {
    let lines = 1;
    for (let i = 0; i < at; i++) {
      if (points[i] === '\n' && ++lines > fold.lines) { at = i; break; }
    }
  }
  if (at < points.length) {
    // A word is not cut in two, unless it is most of what shows.
    const head = points.slice(0, at).join('');
    const space = /\s/.test(points[at]!) ? head.length : head.search(/\s\S*$/);
    const cut = space > head.length / 2 ? space : head.length;
    return { head: text.slice(0, cut), rest: text.slice(cut) };
  }
  return { head: text, rest: '' };
}
