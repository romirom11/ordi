const linesOf = (description: string): string[] => description.split('\n').map((l) => l.trim()).filter(Boolean);
const clipLine = (text: string): string => (text.length > SCOPE_LINE_MAX ? `${text.slice(0, SCOPE_LINE_MAX - 1).trimEnd()}…` : text);
const times = (quantity: number): string => (quantity > 1 ? ` × ${quantity}` : '');

/** A first scope from what a quote sells: words only, never a price. */
import { SCOPE_LINE_MAX, type ScopeInput } from '../schemas/scope';

export function scopeFromQuoteLines(items: ReadonlyArray<{ description: string; quantity: number }>): ScopeInput['lines'] {
  return items.flatMap(({ description, quantity }) => {
    const [first, ...rest] = linesOf(description);
    if (!first) return [];
    // What stands under a line's name is usually its limit ("Up to 5 pages"), which is what a scope is for.
    const text = `${first}${times(quantity)}${rest.length ? `: ${rest.join('; ')}` : ''}`;
    return [{ kind: 'included' as const, text: clipLine(text) }];
  }).slice(0, 100);
}

/**
 * How the line of an accepted change order begins, so that the comparison
 * knows it for one (scope-prompt.ts).
 */
export const AGREED_LATER = { en: 'Agreed later', uk: 'Погоджено пізніше' } as const;

/** What a change order added, as a line of its project's scope: words only, never a price. */
export function agreedLaterLine(change: { number: string; language: string; items: ReadonlyArray<{ description: string; quantity: number }> }): string {
  const sentence = (text: string): string => (/[.!?…:;]$/.test(text) ? text : `${text}.`);
  const said = change.items.flatMap(({ description, quantity }) => {
    const [first, ...rest] = linesOf(description);
    if (!first) return [];
    return [sentence(`${first}${times(quantity)}`), ...(rest.length ? [sentence(rest.join('; ').replace(/([.!?…:;]); /g, '$1 '))] : [])];
  });
  return clipLine(`${AGREED_LATER[change.language === 'uk' ? 'uk' : 'en']} (${change.number}): ${said.join(' ')}`);
}
