/**
 * A list's filters as the assistant is told about them: the filter, the value
 * the person reads on its chip, and the id or code the tools take.
 */
import type { AssistantViewPage } from '@ordi/shared';
import type { FilterDim } from '../views/ViewControls';

export type ListFilter = NonNullable<AssistantViewPage['filters']>[number];

/** One filter, or none when it is not set. */
export const oneFilter = (name: string, value: string | null | undefined, key?: string): ListFilter[] =>
  (value ? [{ name, value, ...(key ? { key } : {}) }] : []);

/**
 * The value of a filter whose record the page cannot name: a person who left,
 * a list still loading. It narrows the list all the same, so it is told by id.
 */
export const UNNAMED = 'unnamed';

/**
 * The picked values of the shared Filter popover's kinds, and the search text.
 * `byId` holds the ids the page filters by: one no option stands for is still told.
 */
export function pickedFilters(
  dims: readonly { key: string; options: readonly Pick<FilterDim['options'][number], 'key' | 'label' | 'selected'>[] }[],
  search?: string | null, byId: Record<string, string | null | undefined> = {},
): ListFilter[] {
  const picked = dims.flatMap((d) => d.options.filter((o) => o.selected).map((o) => ({ name: d.key, value: o.label, key: o.key })));
  const unnamed = Object.entries(byId).filter(([name, id]) => id && !picked.some((f) => f.name === name && f.key === id));
  return [...picked, ...unnamed.flatMap(([name, id]) => oneFilter(name, UNNAMED, id!)), ...oneFilter('search', search?.trim())];
}

/** Values picked by id, named from the lists the page has loaded. */
export const namedFilters = (name: string, ids: readonly string[], label: (id: string) => string | undefined): ListFilter[] =>
  ids.flatMap((id) => oneFilter(name, label(id) || UNNAMED, id));
