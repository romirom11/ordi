import { describe, it, expect } from 'vitest';
import { keepEdits, moveEntry, presetsOf, sizeCheck, titleFromFilename, typeForUpload } from './mediaHelpers';

describe('media helpers', () => {
  it('titles a dropped file by its name, without the extension', () => {
    expect(titleFromFilename('launch-cover.v2.png')).toBe('launch-cover.v2');
    expect(titleFromFilename('README')).toBe('README');
    expect(titleFromFilename('.png')).toBe('.png');
  });

  it('types a video as video, anything else by the filter or as other', () => {
    expect(typeForUpload('video/mp4', 'cover')).toBe('video');
    expect(typeForUpload('image/png', 'banner')).toBe('banner');
    expect(typeForUpload('image/png', '')).toBe('other');
    expect(typeForUpload('image/png', 'video')).toBe('other');
  });

  it('lists each preset of the chosen networks once, with its network', () => {
    const x = { name: 'X', sizePresets: [{ label: 'Post', width: 1600, height: 900 }, { label: 'Header', width: 1500, height: 500 }] };
    const threads = { name: 'Threads', sizePresets: [{ label: 'Post', width: 1600, height: 900 }, { label: 'Square', width: 1080, height: 1080 }] };
    expect(presetsOf([x, threads])).toEqual([
      { label: 'Post', width: 1600, height: 900, network: 'X' },
      { label: 'Header', width: 1500, height: 500, network: 'X' },
      { label: 'Square', width: 1080, height: 1080, network: 'Threads' },
    ]);
  });

  it('moves an entry and leaves the list alone for a move out of range', () => {
    expect(moveEntry(['a', 'b', 'c'], 0, 2)).toEqual(['b', 'c', 'a']);
    expect(moveEntry(['a', 'b', 'c'], 2, 1)).toEqual(['a', 'c', 'b']);
    expect(moveEntry(['a', 'b'], 1, 2)).toEqual(['a', 'b']);
  });

  it('compares an image\'s pixels with the chosen size only when both are known', () => {
    expect(sizeCheck({ width: 1500, height: 500 }, { width: 1500, height: 500 })).toBe('match');
    expect(sizeCheck({ width: 1600, height: 900 }, { width: 1500, height: 500 })).toBe('mismatch');
    expect(sizeCheck(null, { width: 1500, height: 500 })).toBeNull();
    expect(sizeCheck({ width: 1, height: 1 }, { width: null, height: null })).toBeNull();
  });

  it('rebases a form onto a newer read, keeping only the fields the person changed', () => {
    const started = { title: 'Cover', tags: ['a'], usedAt: '', status: 'draft' };
    const edited = { title: 'Launch cover', tags: ['a', 'launch'], usedAt: '', status: 'draft' };
    const next = { title: 'Cover', tags: ['a'], usedAt: 'X header', status: 'approved' };
    expect(keepEdits(started, edited, next)).toEqual({ title: 'Launch cover', tags: ['a', 'launch'], usedAt: 'X header', status: 'approved' });
    expect(keepEdits(started, started, next)).toEqual(next);
  });
});
