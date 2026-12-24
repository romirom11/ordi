import { describe, expect, it } from 'vitest';
import { rememberShown } from './shownTexts';

describe('what the queue has shown', () => {
  const first = rememberShown({}, [{ id: 'a', snapshotHash: 'one' }, { id: 'b', snapshotHash: 'x' }]);

  it('is no news the first time', () => {
    expect(first).toEqual({ a: { hash: 'one', replaced: false }, b: { hash: 'x', replaced: false } });
  });

  it('says a text was replaced, also after the publication was gone for a while', () => {
    expect(rememberShown(first, [{ id: 'a', snapshotHash: 'two' }]).a).toEqual({ hash: 'two', replaced: true });
    const gone = rememberShown(first, [{ id: 'b', snapshotHash: 'x' }]);
    expect(rememberShown(gone, [{ id: 'a', snapshotHash: 'two' }, { id: 'b', snapshotHash: 'x' }]))
      .toEqual({ a: { hash: 'two', replaced: true }, b: { hash: 'x', replaced: false } });
  });

  it('is not news when the same text is approved again, and is the same object while nothing changes', () => {
    const gone = rememberShown(first, []);
    expect(gone).toBe(first);
    expect(rememberShown(gone, [{ id: 'a', snapshotHash: 'one' }])).toBe(first);
  });
});
