import { describe, expect, it } from 'vitest';
import { readTypedTime } from './dates';

describe('readTypedTime', () => {
  it('reads a 24-hour clock with or without a separator', () => {
    expect(readTypedTime('09:30')).toBe('09:30');
    expect(readTypedTime('9:30')).toBe('09:30');
    expect(readTypedTime('9.30')).toBe('09:30');
    expect(readTypedTime('21 05')).toBe('21:05');
    expect(readTypedTime('930')).toBe('09:30');
    expect(readTypedTime('2130')).toBe('21:30');
    expect(readTypedTime(' 17 ')).toBe('17:00');
  });

  it('reads one digit after the separator as tens of minutes', () => {
    expect(readTypedTime('9:3')).toBe('09:30');
  });

  it('refuses what is not a time of day', () => {
    for (const bad of ['', '24:00', '12:60', '10:00 AM', 'noon', '12345', '1:2:3']) {
      expect(readTypedTime(bad), bad).toBeNull();
    }
  });
});
