/** A first scope from what a quote sells: words only, never a price. */
import { SCOPE_LINE_MAX, type ScopeInput } from '../schemas/scope';

export function scopeFromQuoteLines(items: ReadonlyArray<{ description: string; quantity: number }>): ScopeInput['lines'] {
  return items.flatMap(({ description, quantity }) => {
    const [first, ...rest] = description.split('\n').map((l) => l.trim()).filter(Boolean);
    if (!first) return [];
    // What stands under a line's name is usually its limit ("Up to 5 pages"), which is what a scope is for.
    const text = `${first}${quantity > 1 ? ` × ${quantity}` : ''}${rest.length ? `: ${rest.join('; ')}` : ''}`;
    return [{ kind: 'included' as const, text: text.length > SCOPE_LINE_MAX ? `${text.slice(0, SCOPE_LINE_MAX - 1).trimEnd()}…` : text }];
  }).slice(0, 100);
}
