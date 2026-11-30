import { describe, it, expect } from 'vitest';
import type { ContentIdea } from '../../lib/queries';
import { followIdea, ideaChanges, ideaDraftChanges, isIdeaDirty, isIdeaStale, startIdeaDraft, draftOf } from './ideaDraft';

function idea(version: number, topic = 'Calls that close', extra: Partial<ContentIdea> = {}): ContentIdea {
  return {
    id: 'i1', brand: { id: 'b1', name: 'Solovei', color: '#1f6feb', projectId: 'p1' }, rubric: null,
    topic, description: '', sourceUrl: null, priority: 'medium', status: 'new', proposedBy: null, contentItem: null,
    createdBy: 'u1', createdAt: '2026-11-30T10:00:00.000Z', updatedAt: '2026-11-30T10:00:00.000Z', version,
    access: { edit: true, delete: true }, ...extra,
  };
}

const typed = (i: ContentIdea, description: string) => {
  const s = startIdeaDraft(i);
  return { ...s, draft: { ...s.draft, description } };
};

describe('the idea draft', () => {
  it('keeps unsaved edits and the version they started from when a newer version arrives', () => {
    const editing = typed(idea(2), 'My notes');
    const after = followIdea(editing, idea(3, 'Renamed elsewhere'));
    expect(after.draft.description).toBe('My notes');
    expect(after.base.version).toBe(2);
    expect(isIdeaStale(after, idea(3, 'Renamed elsewhere'))).toBe(true);
    // What a save sends: the edit, against the version it started from (the API answers 409).
    expect(ideaDraftChanges(after)).toEqual({ description: 'My notes' });
  });

  it('follows a refetch while clean', () => {
    const clean = startIdeaDraft(idea(2));
    const after = followIdea(clean, idea(3, 'Renamed elsewhere'));
    expect(after.draft.topic).toBe('Renamed elsewhere');
    expect(after.base.version).toBe(3);
    expect(isIdeaDirty(after)).toBe(false);
    expect(isIdeaStale(after, idea(3))).toBe(false);
  });

  it('takes the rest of the same version without touching the draft', () => {
    const editing = typed(idea(2), 'My notes');
    const latest = idea(2, 'Calls that close', { access: { edit: true, delete: false } });
    const after = followIdea(editing, latest);
    expect(after.base).toBe(latest);
    expect(after.draft.description).toBe('My notes');
  });

  it('sends only the fields changed, trimmed, and empty ones as null', () => {
    const base = draftOf(idea(1, 'Topic', { sourceUrl: 'https://a.example', rubric: { id: 'r1', name: 'R', color: '#000', archived: false } }));
    expect(ideaChanges(base, { ...base, topic: '  Topic  ', sourceUrl: ' ', rubricId: '' })).toEqual({ sourceUrl: null, rubricId: null });
  });
});
