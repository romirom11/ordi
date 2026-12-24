import { describe, expect, it } from 'vitest';
import type { SuggestionActionView } from '@ordi/shared';
import { draftBody, isOutdated, openDraft, unwritten } from './draft';

const field = (key: string, value: string) => ({ key, kind: 'text' as const, label: key, value, edited: false, optional: false, fillIn: null });
const action = (rev: string, name: string): SuggestionActionView => ({
  id: 'make', label: 'Make', href: null, tool: 'create_project', fields: [field('name', name), field('key', 'ACM')], editFirst: false, submitLabel: null, copyField: null, preview: null, needsApproval: false, rev,
});

describe('a form opened on a suggestion', () => {
  it('sends what the person changed and the version it opened on', () => {
    const d = openDraft(action('r1', 'Acme'));
    expect(draftBody(d, { name: 'Acme shop', key: 'ACM' })).toEqual({ action: 'make', rev: 'r1', edits: { name: 'Acme shop' } });
    expect(draftBody(d, { name: 'Acme', key: 'ACM' })).toEqual({ action: 'make', rev: 'r1', edits: {} });
  });

  it('is outdated once the action changed behind it, and does not take over the new version', () => {
    const d = openDraft(action('r1', 'Acme'));
    const now = action('r2', 'Edited by the assistant');
    expect(isOutdated(d, action('r1', 'Acme'))).toBe(false);
    expect(isOutdated(d, now)).toBe(true);
    // Untouched here, so not sent as a change that would undo the newer draft; and still the old version, which the API refuses.
    expect(draftBody(d, { name: 'Acme', key: 'ACM' })).toEqual({ action: 'make', rev: 'r1', edits: {} });
  });

  it('knows the line still to be written, and where it stands', () => {
    const d = openDraft({ ...action('r1', 'x'), fields: [{ ...field('text', 'Hi. [Your answer] Bye.'), fillIn: 'Your answer' }] });
    expect(unwritten(d, { text: 'Hi. [Your answer] Bye.' })).toEqual({ key: 'text', from: 4, to: 17 });
    // Taking only the brackets away writes nothing.
    expect(unwritten(d, { text: 'Hi. Your answer Bye.' })).toEqual({ key: 'text', from: 4, to: 15 });
    expect(unwritten(d, { text: 'Hi. 2000 EUR [net]. Bye.' })).toBeNull();
  });
});
