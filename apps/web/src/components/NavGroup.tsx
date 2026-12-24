/** A titled group of rows in the left menu that folds; in the rail a hairline and its icons. */
import { useEffect, useRef, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import { useRail } from './rail';
import { cn } from './ui';

export function NavGroup({ id, label, collapsed, onToggle, children }: {
  id: string; label: string; collapsed: boolean; onToggle: () => void; children: ReactNode;
}) {
  const rail = useRail();
  // The rail has no header to open a group with, so it shows every one open.
  const isCollapsed = !rail && collapsed;
  const header = useRef<HTMLButtonElement>(null);
  const groupId = `nav-group-${id}`;
  // A collapsed group is inert, so focus inside it (collapsing from an item's
  // context menu) would drop to <body>. Its header takes it instead.
  const wasCollapsed = useRef(isCollapsed);
  useEffect(() => {
    if (wasCollapsed.current === isCollapsed) return;
    wasCollapsed.current = isCollapsed;
    if (!isCollapsed) return;
    const id = requestAnimationFrame(() => {
      const active = document.activeElement;
      if (!active || active === document.body || document.getElementById(groupId)?.contains(active)) header.current?.focus();
    });
    return () => cancelAnimationFrame(id);
  }, [isCollapsed, groupId]);
  return (
    <div className="pt-3">
      {/* As tall as the header it stands for, so no icon moves. */}
      {rail ? <div role="separator" className="flex h-5 items-center px-1"><span className="h-px w-full bg-border" /></div> : (
        <button
          ref={header}
          onClick={onToggle}
          aria-expanded={!isCollapsed}
          aria-controls={groupId}
          className="group/sec flex h-5 w-full items-center gap-0.5 rounded-md px-2 text-left text-[10.5px] font-semibold uppercase tracking-[0.08em] text-faint transition-colors duration-150 hover:text-muted-foreground"
        >
          <span className="truncate">{label}</span>
          <ChevronRight
            size={11}
            className={cn(
              'shrink-0 transition-all ease-smooth-out',
              isCollapsed ? 'opacity-70' : 'rotate-90 opacity-0 group-hover/sec:opacity-70',
            )}
            style={{ transitionDuration: '250ms' }}
            aria-hidden
          />
        </button>
      )}
      {/* Accordion collapse (transitions.dev): grid-rows 1fr↔0fr. Collapsed
        * means out of the Tab order and the accessibility tree too, not only
        * zero height. */}
      <div
        id={groupId}
        inert={isCollapsed || undefined}
        aria-hidden={isCollapsed || undefined}
        className="grid ease-smooth-out"
        style={{ gridTemplateRows: isCollapsed ? '0fr' : '1fr', transition: 'grid-template-rows 250ms var(--ease-smooth-out)' }}
      >
        <div className="min-h-0 overflow-hidden">
          <div
            className="space-y-px pt-0.5 transition-opacity ease-smooth-out"
            style={{ opacity: isCollapsed ? 0 : 1, transitionDuration: isCollapsed ? '150ms' : '250ms' }}
          >
            {children}
          </div>
        </div>
      </div>
    </div>
  );
}
