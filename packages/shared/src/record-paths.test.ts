import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  RECORD_PATTERNS, companyPath, contentAssetPath, contentBrandPath, contentIdeaPath, contentItemPath, dealPath, invoicePath,
  kbPagePath, leadPath, projectPath, quotePath, recordPathList, taskPath,
} from './record-paths';

const ID = '01JZ8Q4W6T3V9X2K5M7N1P0R8S';
const P = '01JZ8Q4W6T3V9X2K5M7N1P0R8P';

describe('record paths', () => {
  it('builds the paths the web app opens', () => {
    expect(taskPath(P, ID)).toBe(`/projects/${P}/tasks/${ID}`);
    expect(projectPath(ID)).toBe(`/projects/${ID}`);
    expect(companyPath(ID)).toBe(`/companies/${ID}`);
    expect(leadPath(ID)).toBe(`/leads/${ID}`);
    expect(dealPath(ID)).toBe(`/deals/${ID}`);
    expect(invoicePath(ID)).toBe(`/finance/invoices/${ID}`);
    expect(quotePath(ID)).toBe(`/finance/quotes/${ID}`);
    expect(kbPagePath(P, ID)).toBe(`/kb/${P}/${ID}`);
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
    expect(taskPath('a/b', 'c')).toBe('/projects/a%2Fb/tasks/c');
  });

  it('names only routes the web app has', () => {
    const routes = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../../apps/web/src/routes.tsx'), 'utf8');
    const shape = (p: string) => p.replace(/:\w+/g, ':_');
    const known = new Set([...routes.matchAll(/pattern: '([^']+)'/g)].map((m) => shape(m[1]!)));
    for (const pattern of Object.values(RECORD_PATTERNS)) expect(known, pattern).toContain(shape(pattern.split('?')[0]!));
  });

  it('lists the patterns for the rules, an id as <name>', () => {
    const list = recordPathList();
    expect(list).toContain('a task /projects/<projectId>/tasks/<id>');
    expect(list).toContain('a deal /deals/<id>');
    expect(list).toContain('a knowledge base page /kb/<spaceId>/<id>');
    expect(list).toContain('a publication /content?item=<id>');
    expect(list).not.toContain(':');
  });
});
