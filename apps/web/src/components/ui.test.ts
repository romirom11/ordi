/**
 * fmtRelative is the only formatter the CRM uses for the due date of planned
 * work, so its handling of future instants is load-bearing: it once returned
 * "now" for every one of them, which made a follow-up due next week and one due
 * this minute read identically in the Work queue.
 *
 * Wording comes from Intl, so the assertions check direction and magnitude
 * rather than exact strings — the point is that past and future differ.
 */
import { describe, expect, it, vi, afterEach } from 'vitest';
import { cn, fmtDate, fmtRelative } from './ui';

const NOW = new Date('2026-07-29T12:00:00.000Z');

function at(offsetMs: number): string {
  return new Date(NOW.getTime() + offsetMs).toISOString();
}

function freeze() {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
}

afterEach(() => {
  vi.useRealTimers();
});

describe('fmtRelative', () => {
  it('carries the magnitude and unit of a past instant', () => {
    freeze();
    expect(fmtRelative(at(-30 * 60_000))).toMatch(/30/);
    expect(fmtRelative(at(-3 * 3_600_000))).toMatch(/3/);
    expect(fmtRelative(at(-2 * 86_400_000))).toMatch(/2/);
  });

  it('distinguishes a future instant from a past one of the same size', () => {
    freeze();
    // The regression this guards: every future instant used to render as "now",
    // so a follow-up due in five days read the same as one due this minute.
    for (const ms of [30 * 60_000, 3 * 3_600_000, 86_400_000, 5 * 86_400_000]) {
      const ahead = fmtRelative(at(ms));
      expect(ahead).not.toBe(fmtRelative(at(0)));
      expect(ahead).not.toBe(fmtRelative(at(-ms)));
    }
  });

  it('reads the present as the present in either direction', () => {
    freeze();
    const present = fmtRelative(at(0));
    expect(fmtRelative(at(-20_000))).toBe(present);
    expect(fmtRelative(at(20_000))).toBe(present);
  });

  it('falls back to an absolute date beyond a month, future included', () => {
    freeze();
    expect(fmtRelative(at(60 * 86_400_000))).toBe(fmtDate(at(60 * 86_400_000)));
    expect(fmtRelative(at(-60 * 86_400_000))).toBe(fmtDate(at(-60 * 86_400_000)));
  });

  it('renders nothing for a missing value', () => {
    expect(fmtRelative(null)).toBe('');
    expect(fmtRelative(undefined)).toBe('');
  });
});

/*
 * cn merges, so a caller's class overrides the component's base class of the
 * same kind. With plain clsx both stayed and the stylesheet's order decided,
 * which is how `<Input className="w-40" />` stayed full width.
 */
describe('cn', () => {
  it('lets a caller override the base size of a control', () => {
    expect(cn('h-8 w-full px-2.5', 'w-40')).toBe('h-8 px-2.5 w-40');
    expect(cn('h-8 w-full', 'h-7 w-24')).toBe('h-7 w-24');
    expect(cn('px-2.5 py-1', 'px-4')).toBe('py-1 px-4');
    expect(cn('p-3', 'px-4 pb-4 pt-1')).toBe('p-3 px-4 pb-4 pt-1');
  });

  it('keeps the size and the colour of text apart', () => {
    expect(cn('text-[13px] text-foreground', 'text-xs')).toBe('text-foreground text-xs');
    expect(cn('text-sm text-muted-foreground', 'text-faint')).toBe('text-sm text-faint');
    expect(cn('text-xs', 'text-primary-foreground')).toBe('text-xs text-primary-foreground');
  });

  it('merges the theme colours by kind', () => {
    expect(cn('bg-transparent', 'bg-elevated')).toBe('bg-elevated');
    expect(cn('bg-surface', 'bg-muted/40')).toBe('bg-muted/40');
    expect(cn('border border-input', 'border-border-strong')).toBe('border border-border-strong');
    expect(cn('focus:ring-2 focus:ring-ring/25', 'focus:ring-0')).toBe('focus:ring-ring/25 focus:ring-0');
  });

  it('knows the theme shadows and easings', () => {
    expect(cn('shadow-pop', 'shadow-modal')).toBe('shadow-modal');
    expect(cn('shadow-sm', 'shadow-pop')).toBe('shadow-pop');
    expect(cn('shadow-pop', 'shadow-primary/20')).toBe('shadow-pop shadow-primary/20');
    expect(cn('ease-out', 'ease-smooth-out')).toBe('ease-smooth-out');
    expect(cn('ease-smooth-out', 'ease-bounce')).toBe('ease-bounce');
  });

  it('leaves classes it does not know alone', () => {
    expect(cn('row-enter anim-pop-in', 'page-enter')).toBe('row-enter anim-pop-in page-enter');
    expect(cn('h-8', false, undefined, { 'w-full': true })).toBe('h-8 w-full');
  });
});
