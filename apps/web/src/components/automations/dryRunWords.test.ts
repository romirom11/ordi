import { describe, it, expect } from 'vitest';
import { mcpToolsOfKind } from '@ordi/shared';
import { DRY_RUN_WORDS, dryRunWords } from './dryRunWords';

describe('what a dry run would have done, in words', () => {
  it('has a sentence for every tool that is not a read, in both languages, naming the record in both or in neither', () => {
    expect(Object.keys(DRY_RUN_WORDS).sort()).toEqual([...mcpToolsOfKind('write', 'destructive')].sort());
    for (const [tool, [en, uk]] of Object.entries(DRY_RUN_WORDS)) {
      expect(en, tool).toMatch(/^Would /);
      expect(uk, tool).toMatch(/^Було б /);
      expect(en.includes('{t}'), tool).toBe(uk.includes('{t}'));
      expect(en + uk, tool).not.toMatch(/—/);
    }
  });

  it('puts the record in its place, and goes by its own name for a connector or a tool it does not know', () => {
    expect(dryRunWords('send_invoice', null, 'en')).toEqual({ before: 'Would email invoice ', after: ' to the client', named: true });
    expect(dryRunWords('request_leave', null, 'uk')).toEqual({ before: 'Було б подано запит на відпустку', after: '', named: false });
    expect(dryRunWords('create_issue', 'tracker', 'en').before).toBe('Would call create_issue in tracker');
    // A connector's tool may be named as one of ordi's.
    expect(dryRunWords('send_invoice', 'billing', 'en').before).toBe('Would call send_invoice in billing');
    expect(dryRunWords('brand_new_tool', null, 'en').before).toBe('Would run brand_new_tool');
  });
});
