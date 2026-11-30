import { describe, expect, it } from 'vitest';
import { contentAssetPath, contentBrandPath, contentIdeaPath, contentItemPath } from './content-paths';

const ID = '01JZ8Q4W6T3V9X2K5M7N1P0R8S';

describe('content record paths', () => {
  it('builds the paths the web app opens', () => {
    expect(contentItemPath(ID)).toBe(`/content?item=${ID}`);
    expect(contentBrandPath(ID)).toBe(`/content/brands/${ID}`);
    expect(contentIdeaPath(ID)).toBe(`/content/ideas?idea=${ID}`);
    expect(contentAssetPath(ID)).toBe(`/content/media/${ID}`);
  });

  it('never builds /content/<id>, which no route matches', () => {
    for (const path of [contentItemPath(ID), contentIdeaPath(ID)]) expect(path).not.toBe(`/content/${ID}`);
  });

  it('keeps an odd id inside its segment or parameter', () => {
    expect(contentBrandPath('../x?y')).toBe('/content/brands/..%2Fx%3Fy');
    expect(contentItemPath('a&b=c')).toBe('/content?item=a%26b%3Dc');
  });
});
