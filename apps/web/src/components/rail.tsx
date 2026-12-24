/**
 * The left menu as a rail of icons (Shell). Its rows stay the same elements
 * in both forms, so icons, focus and the timer do not jump when it narrows:
 * only the names fade out (index.css "App sidebar"), and come back as
 * tooltips. A name stays in the page for screen readers.
 */
import { createContext, useContext, type ReactNode } from 'react';
import { Kbd, Tooltip, cn } from './ui';

/** Whether the menu around this is showing icons only. */
export const RailContext = createContext(false);
export const useRail = () => useContext(RailContext);

/** A row's name and shortcut on hover or focus, while the rail hides the name. */
export function RailTip({ label, keys, children }: { label: ReactNode; keys?: readonly string[]; children: ReactNode }) {
  const rail = useRail();
  return (
    <Tooltip
      side="right"
      className="flex w-full min-w-0"
      label={rail ? <span className="flex items-center gap-1.5">{label}{keys && <span className="flex gap-0.5">{keys.map((k) => <Kbd key={k}>{k}</Kbd>)}</span>}</span> : null}
    >
      {children}
    </Tooltip>
  );
}

/** A count at the end of a row; over the icon's corner in the rail. */
export function NavCount({ count, tone = 'quiet', label }: { count: number; tone?: 'quiet' | 'primary'; label?: string }) {
  const rail = useRail();
  if (count <= 0) return null;
  return (
    <span
      aria-label={label}
      aria-hidden={label ? undefined : true}
      className={cn(
        'shrink-0 font-medium tabular-nums',
        rail
          ? 'anim-fade-in pointer-events-none absolute right-0 top-0 grid h-3.5 min-w-3.5 place-items-center rounded-full bg-primary px-[3px] text-[9px] leading-none text-primary-foreground'
          : tone === 'primary' ? 'rounded bg-primary/15 px-1.5 text-[11px] text-primary' : 'text-[11px] text-muted-foreground',
      )}
    >
      {rail && count > 9 ? '9+' : count > 99 ? '99+' : count}
    </span>
  );
}
