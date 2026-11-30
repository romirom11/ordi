/**
 * An idea being edited in its side panel (IdeasView), apart from the idea
 * as the server last sent it, the way cardDraft.ts keeps a brand card. The
 * draft keeps the version it started from, `base`: what it is compared
 * with, and what a save sends as the version.
 *
 * A clean draft follows every refetch. A dirty one is never overwritten by
 * one: the reader's typing stays, and a newer version on the server shows as
 * a notice offering to reload. Saving against the old version is refused by
 * the API with a 409, which the panel puts in words.
 */
import type { ContentIdea } from '../../lib/queries';

export interface IdeaDraft {
  topic: string;
  description: string;
  sourceUrl: string;
  rubricId: string;
  priority: ContentIdea['priority'];
  status: ContentIdea['status'];
  proposedBy: string;
}

export interface IdeaDraftState {
  /** The idea as it was when the draft started from it. */
  base: ContentIdea;
  draft: IdeaDraft;
}

export const draftOf = (i: ContentIdea): IdeaDraft => ({
  topic: i.topic, description: i.description, sourceUrl: i.sourceUrl ?? '', rubricId: i.rubric?.id ?? '',
  priority: i.priority, status: i.status, proposedBy: i.proposedBy?.id ?? '',
});

/** The fields the reader changed, as the API takes them. */
export function ideaChanges(base: IdeaDraft, d: IdeaDraft): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (d.topic.trim() !== base.topic) out.topic = d.topic.trim();
  if (d.description !== base.description) out.description = d.description;
  if (d.sourceUrl.trim() !== base.sourceUrl) out.sourceUrl = d.sourceUrl.trim() || null;
  if (d.rubricId !== base.rubricId) out.rubricId = d.rubricId || null;
  if (d.priority !== base.priority) out.priority = d.priority;
  if (d.status !== base.status) out.status = d.status;
  if (d.proposedBy !== base.proposedBy) out.proposedBy = d.proposedBy || null;
  return out;
}

export function startIdeaDraft(i: ContentIdea): IdeaDraftState {
  return { base: i, draft: draftOf(i) };
}

export function ideaDraftChanges(state: IdeaDraftState): Record<string, unknown> {
  return ideaChanges(draftOf(state.base), state.draft);
}

export function isIdeaDirty(state: IdeaDraftState): boolean {
  return Object.keys(ideaDraftChanges(state)).length > 0;
}

/**
 * The idea as the server sends it now. The same version only refreshes the
 * rest of it (its publication, its access); a newer one replaces a clean
 * draft and leaves a dirty one as it is.
 */
export function followIdea(state: IdeaDraftState, latest: ContentIdea): IdeaDraftState {
  if (latest.version === state.base.version) return state.base === latest ? state : { ...state, base: latest };
  if (!isIdeaDirty(state)) return startIdeaDraft(latest);
  return state;
}

/** A newer version than the draft's waits on the server: saving the draft would be refused. */
export function isIdeaStale(state: IdeaDraftState, latest: ContentIdea): boolean {
  return latest.version !== state.base.version;
}
