/**
 * What the Inbox page is built from: the strip of sections under its header,
 * a section whose heading folds it, and a list that shows up to six rows
 * whole and, from seven, five with the rest behind "Show N more". The page stays one column; these keep
 * it short enough that the next section is on screen.
 */
import { Children, isValidElement, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import { extendDict, useT } from '../../lib/i18n';
import { foldRows, type InboxSectionKey } from '../../lib/inbox';
import { cn } from '../ui';

extendDict({
  en: {
    'inbox.sections': 'Sections',
    'inbox.showMore': 'Show {n} more',
    'inbox.showFewer': 'Show fewer',
  },
  uk: {
    'inbox.sections': 'Розділи',
    'inbox.showMore': 'Показати ще {n}',
    'inbox.showFewer': 'Показати менше',
  },
});

/** The strip's height, which is also where a sticky section header stops under it. */
export const STRIP_HEIGHT = '2.75rem';

const sectionId = (key: InboxSectionKey) => `inbox-${key}`;
const headingId = (key: InboxSectionKey) => `inbox-${key}-heading`;

/** Bring a section under the strip and put the keyboard on its heading. */
export function jumpToSection(key: InboxSectionKey): void {
  const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  document.getElementById(sectionId(key))?.scrollIntoView({ block: 'start', behavior: calm ? 'auto' : 'smooth' });
  // The scroll above is the only one: focus would otherwise jump there at once.
  document.getElementById(headingId(key))?.focus({ preventScroll: true });
}

/**
 * Whether something sticky has stopped at the top of the page's scroll area:
 * only then does it need a ground of its own (`solid-bar`), over the rows that
 * pass beneath it. The mark it watches is placed by the caller so that it
 * leaves the scroll area at the moment the sticky thing stops.
 */
function useStuck(enabled: boolean) {
  const mark = useRef<HTMLDivElement>(null);
  const [stuck, setStuck] = useState(false);
  useEffect(() => {
    const el = mark.current;
    const root = el?.closest('[data-inbox-scroll]');
    if (!enabled || !el || !root) return;
    const observer = new IntersectionObserver(([e]) => {
      if (e) setStuck(!e.isIntersecting && e.boundingClientRect.top < (e.rootBounds?.top ?? 0) + 1);
    }, { root });
    observer.observe(el);
    return () => observer.disconnect();
  }, [enabled]);
  return { mark, stuck: enabled && stuck };
}

/** `count` is null where the section has rows and nothing to count: a zero would say it is empty. */
export interface StripSection { key: InboxSectionKey; title: string; count: number | null; icon: ReactNode }

/** One chip per section drawn, in the page's order. It stays while the page scrolls; on a phone it scrolls sideways. */
export function SectionStrip({ sections, onJump }: { sections: StripSection[]; onJump: (key: InboxSectionKey) => void }) {
  const t = useT();
  const { mark, stuck } = useStuck(true);
  return (
    <>
      <div className="relative" aria-hidden><div ref={mark} className="absolute -top-px h-px w-px" /></div>
      <nav
        aria-label={t('inbox.sections')}
        data-testid="inbox-strip"
        className={cn('sticky top-0 z-20 flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-border px-6 [scrollbar-width:none]', stuck && 'solid-bar')}
        style={{ height: STRIP_HEIGHT }}
      >
        {sections.map((s) => (
          <button
            key={s.key}
            type="button"
            onClick={() => onJump(s.key)}
            className="inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-border bg-card px-3 text-xs text-muted-foreground transition-colors duration-150 hover:border-border-strong hover:text-foreground sm:h-7 sm:px-2.5"
          >
            <span aria-hidden className="shrink-0">{s.icon}</span>
            <span>{s.title}</span>
            {s.count !== null && <span className="tabular-nums text-faint">{s.count}</span>}
          </button>
        ))}
      </nav>
    </>
  );
}

/**
 * A section of the page. Its heading is the button that folds it. Folded, the
 * rows are hidden, not unmounted: a draft typed on a card, a tick or an Undo
 * in there is still there when it opens again. `pinned` stays in sight folded
 * too; `actions` sit in the header row, which then stays under the strip while
 * the section is on screen.
 */
export function InboxSection({ id, icon, title, plainTitle, count, folded, onToggle, actions, pinned, testId, children }: {
  id: InboxSectionKey;
  icon: ReactNode;
  title: string;
  /** A title that keeps its own letters, such as the product's name. */
  plainTitle?: boolean;
  count: number | null;
  folded: boolean;
  onToggle: () => void;
  actions?: ReactNode;
  pinned?: ReactNode;
  testId?: string;
  children: ReactNode;
}) {
  const bodyId = useId();
  const sticky = !!actions;
  const { mark, stuck } = useStuck(sticky);
  return (
    <section id={sectionId(id)} aria-labelledby={headingId(id)} data-testid={testId} className="px-6 pt-3" style={{ scrollMarginTop: 'var(--inbox-strip, 0px)' }}>
      {sticky && <div className="relative" aria-hidden><div ref={mark} className="absolute h-px w-px" style={{ top: 'calc(-1px - var(--inbox-strip, 0px))' }} /></div>}
      <header
        className={cn(
          'flex flex-wrap items-center gap-x-3 gap-y-1 py-1',
          sticky && 'sticky z-10 -mx-6 border-b border-transparent px-6 transition-colors duration-150',
          stuck && 'solid-bar border-border',
        )}
        style={sticky ? { top: 'var(--inbox-strip, 0px)' } : undefined}
      >
        <h2 className="min-w-0 flex-1 text-xs font-semibold text-muted-foreground">
          <button
            id={headingId(id)}
            type="button"
            aria-expanded={!folded}
            aria-controls={bodyId}
            onClick={onToggle}
            className="-ml-1.5 flex min-h-8 max-w-full items-center gap-1.5 rounded-md px-1.5 transition-colors duration-150 hover:text-foreground"
          >
            <ChevronRight size={13} aria-hidden className={cn('shrink-0 transition-transform duration-150', !folded && 'rotate-90')} />
            <span aria-hidden className="shrink-0">{icon}</span>
            <span className={cn('truncate', !plainTitle && 'uppercase tracking-wide')}>{title}</span>
            {count !== null && <span className="font-normal tabular-nums text-faint">{count}</span>}
          </button>
        </h2>
        {actions}
      </header>
      {pinned}
      <div id={bodyId} hidden={folded} className="pt-1">{children}</div>
    </section>
  );
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * A section's rows, one `<li>` each: up to six are shown whole; from seven,
 * the first five, and the rest behind "Show N more". Rows behind the button
 * are drawn once it is pressed and only hidden after that, so "Show fewer"
 * loses nothing typed on one of them.
 */
export function SectionRows({ children }: { children: ReactNode }) {
  const t = useT();
  const rows = Children.toArray(children);
  const [open, setOpen] = useState(false);
  const [drawn, setDrawn] = useState(false);
  const { shown, more } = foldRows(rows.length, open);
  const list = useRef<HTMLUListElement>(null);
  // The rows appear above the button that showed them: the keyboard goes to the first of them,
  // or Tab would leave for the next section. After "Show fewer" it stays on the button.
  const revealed = useRef(false);
  useEffect(() => {
    if (!revealed.current) return;
    revealed.current = false;
    const first = list.current?.children[foldRows(rows.length, false).shown];
    first?.querySelector<HTMLElement>(FOCUSABLE)?.focus();
  }, [open, rows.length]);
  return (
    <>
      <ul ref={list} className="divide-y divide-border rounded-lg border border-border bg-card">
        {rows.map((row, i) => (i < shown || drawn) && (
          <li key={isValidElement(row) && row.key != null ? row.key : i} hidden={i >= shown}>{row}</li>
        ))}
      </ul>
      {more > 0 && (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => { revealed.current = !open; setDrawn(true); setOpen(!open); }}
          className="-ml-1 mt-1 flex min-h-8 items-center gap-1 rounded-md px-1 text-[13px] text-muted-foreground transition-colors duration-150 hover:text-foreground"
        >
          <ChevronRight size={14} aria-hidden className={cn('transition-transform duration-150', open && 'rotate-90')} />
          {open ? t('inbox.showFewer') : t('inbox.showMore').replace('{n}', String(more))}
        </button>
      )}
    </>
  );
}
