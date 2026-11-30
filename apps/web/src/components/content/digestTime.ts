/**
 * The clock the tomorrow digest reads in (plan 2026-11-30-001, U8, R23).
 * The digest lists a day of the workspace's zone, so its times are that
 * zone's, wherever the reader's browser is; the zone is named only when it
 * reads differently from the reader's own.
 */
import { appLocale, guessTimeZone } from '../../lib/dates';

/** The zone, when this engine knows it; otherwise none (the reader's own). */
function knownZone(timeZone: unknown): string | undefined {
  if (typeof timeZone !== 'string' || !timeZone) return undefined;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return timeZone;
  } catch {
    return undefined;
  }
}

/** "GMT-5" for a zone at an instant: the offset there and then, DST included. */
function offsetAt(timeZone: string, at: Date): string {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'shortOffset' }).formatToParts(at);
  return parts.find((p) => p.type === 'timeZoneName')?.value ?? '';
}

export interface DigestClock {
  /** A publication's time, on the digest zone's wall clock. */
  time: (iso: string) => string;
  /** "New York (GMT-5)", when the digest zone reads differently from the reader's; null when they agree. */
  zoneLabel: string | null;
}

/**
 * The digest's clock. `at` is an instant of the listed day (its first
 * publication), so the offsets compared are the ones of that day.
 */
export function digestClock(timeZone: unknown, at: Date, readerZone: string = guessTimeZone()): DigestClock {
  const zone = knownZone(timeZone);
  const time = (iso: string) => new Date(iso).toLocaleTimeString(appLocale(), { hour: '2-digit', minute: '2-digit', timeZone: zone });
  if (!zone || zone === readerZone) return { time, zoneLabel: null };
  const offset = offsetAt(zone, at);
  const reader = knownZone(readerZone);
  if (reader && offset === offsetAt(reader, at)) return { time, zoneLabel: null };
  const city = (zone.split('/').pop() ?? zone).replace(/_/g, ' ');
  return { time, zoneLabel: offset ? `${city} (${offset})` : city };
}
