/**
 * The brand card being edited, apart from the brand as the server last sent
 * it (BrandPanel). The draft keeps the version it started from, `base`: what
 * it is compared with, and what a save sends as the version.
 *
 * A clean draft follows every refetch. A dirty one is never overwritten by
 * one: the person's typing stays, and a newer version on the server is shown
 * as a notice offering to reload. Saving against the old version is refused
 * by the API with a 409, which the panel says in words.
 */
import type { ContentBrand, ContentBrandCard } from '../../lib/queries';

export type Draft = { name: string; color: string; projectId: string } & ContentBrandCard;

export interface DraftState {
  /** The brand as it was when the draft started from it. */
  base: ContentBrand;
  draft: Draft;
}

export function draftOf(b: ContentBrand): Draft | null {
  if (!b.card) return null;
  return { name: b.name, color: b.color, projectId: b.project.id, ...b.card, facts: b.card.facts.map((f) => ({ ...f })) };
}

/** The fields of the draft that differ from the brand it started from, as the PATCH takes them. */
export function changesOf(base: ContentBrand, d: Draft): Record<string, unknown> {
  const from = draftOf(base);
  if (!from) return {};
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(d) as (keyof Draft)[]) {
    if (JSON.stringify(d[k]) !== JSON.stringify(from[k])) out[k] = d[k];
  }
  // Empty facts are a half-typed row, not a fact.
  if (out.facts) out.facts = d.facts.filter((f) => f.text.trim()).map((f) => ({ ...f, sourceUrl: f.sourceUrl?.trim() || null }));
  return out;
}

export function startDraft(b: ContentBrand): DraftState {
  return { base: b, draft: draftOf(b)! };
}

export function isDirty(state: DraftState): boolean {
  return Object.keys(changesOf(state.base, state.draft)).length > 0;
}

/**
 * The brand as the server sends it now. The same version only refreshes the
 * rest of the brand (its accounts, its access); a newer one replaces a clean
 * draft and leaves a dirty one as it is.
 */
export function followServer(state: DraftState, latest: ContentBrand): DraftState {
  if (latest.version === state.base.version) return state.base === latest ? state : { ...state, base: latest };
  if (!isDirty(state) && latest.card) return startDraft(latest);
  return state;
}

/** A newer version than the draft's waits on the server: saving the draft would be refused. */
export function isStale(state: DraftState, latest: ContentBrand): boolean {
  return latest.version !== state.base.version;
}
