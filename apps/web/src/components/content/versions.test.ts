import { describe, expect, it } from 'vitest';
import { alsoBody, promote, trimParts, versionParts } from './versions';

const one = [{ body: 'One' }];
const two = [{ body: 'One' }, { body: 'Two' }];

describe('versions for several accounts', () => {
  it('follow the first text until they have their own', () => {
    expect(versionParts({ accountId: 'a', parts: null }, two)).toBe(two);
    expect(versionParts({ accountId: 'a', parts: one }, two)).toBe(one);
    expect(alsoBody([{ accountId: 'a', parts: null }], 'thread')).toEqual([{ accountId: 'a' }]);
  });

  it('take the type their own parts make: one post beside a thread, a thread beside a post', () => {
    expect(alsoBody([{ accountId: 'a', parts: one }], 'thread')).toEqual([{ accountId: 'a', type: 'post', parts: one }]);
    expect(alsoBody([{ accountId: 'a', parts: two }], 'post')).toEqual([{ accountId: 'a', type: 'thread', parts: two }]);
    expect(alsoBody([{ accountId: 'a', parts: two }], 'reply_batch')).toEqual([{ accountId: 'a', type: 'reply_batch', parts: two }]);
  });

  it('bring their own text along when their account becomes the first', () => {
    const versions = [{ accountId: 'b', parts: two }, { accountId: 'c', parts: null }];
    expect(promote('b', one, versions)).toEqual({ parts: two, versions: [{ accountId: 'c', parts: one }] });
    expect(promote('c', one, versions)).toEqual({ parts: one, versions: [{ accountId: 'b', parts: two }] });
    expect(promote('d', one, versions)).toEqual({ parts: one, versions });
  });

  it('are saved without the empty parts at the end', () => {
    expect(trimParts([...one, { body: ' ' }, { body: '' }])).toEqual(one);
  });
});
