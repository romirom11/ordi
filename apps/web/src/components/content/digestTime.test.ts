import { describe, it, expect } from 'vitest';
import { formatClock } from '../../lib/dates';
import { digestClock } from './digestTime';

// Tomorrow 09:00 in New York, in winter: 14:00 UTC, 16:00 in Kyiv.
const AT = new Date('2026-12-02T14:00:00Z');
// The hour and minutes, whichever clock the test machine reads on.
const hm = (s: string) => s.match(/(\d{1,2}):(\d{2})/)?.slice(1).map((n) => n.padStart(2, '0')).join(':');

describe('the digest clock', () => {
  it('reads times on the workspace clock, not the reader\'s', () => {
    const clock = digestClock('America/New_York', AT, 'Europe/Kyiv');
    expect(hm(clock.time('2026-12-02T14:00:00Z'))).toBe('09:00');
    expect(clock.zoneLabel).toBe('New York (GMT-5)');
  });

  it('names no zone when the reader is in it, or in one that reads the same that day', () => {
    expect(digestClock('America/New_York', AT, 'America/New_York').zoneLabel).toBeNull();
    // Toronto keeps New York's clock.
    expect(digestClock('America/New_York', AT, 'America/Toronto').zoneLabel).toBeNull();
  });

  it('compares the offsets of the listed day, DST included', () => {
    // London and Lisbon agree in winter and in summer; Kyiv is two hours on in winter.
    expect(digestClock('Europe/London', AT, 'Europe/Lisbon').zoneLabel).toBeNull();
    expect(digestClock('Europe/Kyiv', AT, 'Europe/London').zoneLabel).toBe('Kyiv (GMT+2)');
    expect(digestClock('Europe/Kyiv', new Date('2026-07-02T14:00:00Z'), 'Europe/London').zoneLabel).toBe('Kyiv (GMT+3)');
  });

  it('falls back to the reader\'s clock for a zone it does not know, or none', () => {
    for (const zone of [undefined, '', 'Mars/Olympus', 42]) {
      const clock = digestClock(zone, AT, 'UTC');
      expect(clock.zoneLabel).toBeNull();
      expect(clock.time('2026-12-02T14:00:00Z')).toBe(formatClock('2026-12-02T14:00:00Z'));
    }
  });
});
