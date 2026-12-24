import { describe, expect, it } from 'vitest';
import { deriveProjectKey, freeProjectKey } from './project-key';

describe('project keys', () => {
  it('takes initials of several words, the first letters of one, and romanizes Cyrillic', () => {
    expect(deriveProjectKey('Website redesign and brand refresh')).toBe('WRABR');
    expect(deriveProjectKey('Acme')).toBe('ACM');
    expect(deriveProjectKey('Мобільний застосунок')).toBe('MZ');
    expect(deriveProjectKey('7 24')).toBe('');
  });

  it('finds a free one: the next name first, then letters added, always 2 to 5 of A-Z', () => {
    expect(freeProjectKey(['Acme', 'Online store'], new Set())).toBe('ACM');
    expect(freeProjectKey(['Acme', 'Online store'], new Set(['ACM']))).toBe('OS');
    expect(freeProjectKey(['Acme', 'Online store'], new Set(['ACM', 'OS', 'PRJ']))).toBe('ACMA');
    const taken = new Set<string>();
    for (let i = 0; i < 800; i++) {
      const key = freeProjectKey(['Website redesign and brand refresh'], taken);
      expect(key).toMatch(/^[A-Z]{2,5}$/);
      expect(taken.has(key)).toBe(false);
      taken.add(key);
    }
  });
});
