/**
 * The Linear-style view controls a list or calendar shares (project Tasks,
 * the content plan, ideas, media):
 * - `FilterChipsRow`: the slim sticky row of active filters as removable
 *   chips, shown only while a filter is set;
 * - `ViewFab`: the floating pill at the bottom right that holds the view's
 *   icon buttons (saved views, filter, display);
 * - `SavedViewsMenu`: the bookmark button and its list of saved views;
 * - `FilterMenu`: the funnel button and its "Add filter…" panel – a search
 *   field, the filter kinds, and each kind's options with checkmarks;
 * - `DisplayMenu`: the sliders button whose panel holds the layout and what
 *   is shown, in `DisplayRow`s;
 * - `TabToolbar`, `ToolbarPortal`, `ToolbarSearch`: the one line under a page
 *   header where the tabs lead and the open tab's own few controls trail.
 * The owner keeps the state and the meaning of every filter; these pieces
 * only draw it, so every view reads and behaves the same.
 */
import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Bookmark, Check, ChevronLeft, ChevronRight, Filter, Plus, Search, SlidersHorizontal, X } from 'lucide-react';
import { IconButton, Spinner, Tooltip, cn } from '../ui';
import { DropdownMenu, MenuLabel, MenuSeparator, useMenuClose } from '../overlays';
import { useT } from '../../lib/i18n';
import type { SavedView } from './SavedViewsBar';
// The labels these controls use (Views, Filter, Add filter…, Clear filters) are registered there.
import '../project/taskViewPrefs';

/* ───────────────────────── Filter chips ───────────────────────── */

export function FilterChip({ icon, label, onRemove }: { icon: ReactNode; label: string; onRemove: () => void }) {
  return (
    <span className="anim-pop-in inline-flex h-6 shrink-0 items-center gap-1.5 rounded-md border border-border bg-card pl-1.5 pr-0.5 text-xs text-foreground">
      <span className="shrink-0 [&>svg]:block">{icon}</span>
      <span className="max-w-36 truncate">{label}</span>
      <button
        type="button"
        onClick={onRemove}
        aria-label={`${label} ×`}
        className="rounded p-0.5 text-faint transition-colors duration-150 hover:bg-muted hover:text-foreground"
      >
        <X size={11} />
      </button>
    </span>
  );
}

/** One active filter value, as its chip shows it. */
export interface ChipSpec { key: string; icon: ReactNode; label: string; onRemove: () => void }

/**
 * The chips themselves, with "Clear filters" once there is more than one, or
 * when some active filter has no chip to show (a saved view naming a label or
 * status deleted since): Clear is then the only way to drop it.
 */
export function FilterChips({ chips, onClear, hidden = 0 }: { chips: ChipSpec[]; onClear: () => void; hidden?: number }) {
  const t = useT();
  if (chips.length === 0 && hidden === 0) return null;
  return (
    <>
      {chips.map((c) => <FilterChip key={c.key} icon={c.icon} label={c.label} onRemove={c.onRemove} />)}
      {(chips.length > 1 || hidden > 0) && (
        <button
          type="button"
          onClick={onClear}
          className="shrink-0 rounded-md px-1.5 py-0.5 text-xs text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground"
        >
          {t('tasksview.clearFilters')}
        </button>
      )}
    </>
  );
}

/**
 * The row above the list that shows the active filters; nothing at all when
 * none is set, so an unfiltered view has no filter chrome.
 */
export function FilterChipsRow({ chips, onClear, hidden = 0 }: { chips: ChipSpec[]; onClear: () => void; hidden?: number }) {
  if (chips.length === 0 && hidden === 0) return null;
  return (
    <div className="sticky top-0 z-20 border-b border-border bg-surface/95 px-4 backdrop-blur-sm" data-testid="filter-chips">
      <div className="flex min-h-[38px] flex-wrap items-center gap-1.5 py-1">
        <FilterChips chips={chips} onClear={onClear} hidden={hidden} />
      </div>
    </div>
  );
}

/* ───────────────────────── Tab strip toolbar ───────────────────────── */

/**
 * The line under a page header: the tabs on the leading side and, after them,
 * a slot the open tab fills with its own controls through `ToolbarPortal`, so
 * a section spends one line on "where am I" and "what can I do here" instead
 * of two. The slot comes after the tabs in the DOM, so Tab moves from the tabs
 * to the controls. Empty, it takes no room.
 *
 * When the tabs and the controls no longer fit side by side, the controls get
 * a row of their own under the tabs (`data-stacked`, styled in index.css). The
 * strip measures that itself rather than switching at one fixed width: CRM's
 * six tabs need more room than Content's four, and Ukrainian labels more than
 * English ones. A control that grows on focus (ToolbarSearch) is counted at its
 * grown width (`data-toolbar-reserve`), so focusing it never flips the layout.
 */
export function TabToolbar({ children, onSlot }: { children: ReactNode; onSlot: (el: HTMLDivElement | null) => void }) {
  const stripRef = useRef<HTMLDivElement>(null);
  const toolsRef = useRef<HTMLDivElement | null>(null);
  const [stacked, setStacked] = useState(false);
  const setTools = useCallback((el: HTMLDivElement | null) => { toolsRef.current = el; onSlot(el); }, [onSlot]);

  useLayoutEffect(() => {
    const strip = stripRef.current;
    const tools = toolsRef.current;
    const row = tools?.parentElement;
    if (!strip || !tools || !row || typeof ResizeObserver === 'undefined') return;
    const px = (v: string) => parseFloat(v) || 0;
    const measure = () => {
      const own = [...tools.children].filter((c): c is HTMLElement => c instanceof HTMLElement && !c.classList.contains('tab-strip-divider'));
      if (own.length === 0) { setStacked(false); return; }
      const rowStyle = getComputedStyle(row);
      const toolGap = px(getComputedStyle(tools).columnGap);
      // scrollWidth: once stacked, the tabs may be clipped to scroll; their full width is what must fit.
      const lead = [...row.children].filter((c) => c !== tools).reduce((w, c) => w + Math.max((c as HTMLElement).offsetWidth, c.scrollWidth), 0);
      const extra = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>('[data-toolbar-reserve]')]
        .reduce((w, r) => w + Math.max(0, Number(r.dataset.toolbarReserve) - r.offsetWidth), 0);
      // scrollWidth again: a control that scrolls inside itself (a segmented control) would otherwise be counted squeezed.
      const toolsWidth = own.reduce((w, c) => w + Math.max(c.offsetWidth, c.scrollWidth) + extra(c), 0) + toolGap * (own.length - 1);
      // The divider is hidden once stacked: count it either way, so the switch cannot flicker at the edge.
      const divider = tools.querySelector('.tab-strip-divider') ? 1 + toolGap : 0;
      const need = px(rowStyle.paddingLeft) + px(rowStyle.paddingRight) + lead + px(rowStyle.columnGap) + divider + toolsWidth;
      setStacked(need > strip.clientWidth + 0.5);
    };
    const ro = new ResizeObserver(measure);
    const watch = () => {
      ro.disconnect();
      ro.observe(strip);
      for (const c of row.children) if (c !== tools) ro.observe(c);
      for (const c of tools.querySelectorAll('*')) ro.observe(c);
    };
    // The open tab portals its controls in after the strip mounts, and swaps them on a tab change.
    const mo = new MutationObserver(() => { watch(); measure(); });
    mo.observe(tools, { childList: true, subtree: true });
    watch();
    measure();
    return () => { ro.disconnect(); mo.disconnect(); };
  }, []);

  return (
    <div ref={stripRef} className="tab-strip border-b border-border" data-stacked={stacked || undefined}>
      <div className="tab-strip-row flex min-h-[44px] items-center gap-x-3 px-4">
        {children}
        <div ref={setTools} data-testid="tab-toolbar-slot" className="tab-strip-tools flex min-w-0 grow flex-wrap items-center gap-2 empty:hidden" />
      </div>
    </div>
  );
}

/**
 * Renders a tab's toolbar controls into the page's `TabToolbar` slot. `slot`
 * is null for the moment before the slot mounts (nothing is drawn, so nothing
 * jumps), and undefined where the page has no tab strip: the controls then get
 * a line of their own.
 */
export function ToolbarPortal({ slot, children }: { slot: HTMLElement | null | undefined; children: ReactNode }) {
  if (slot === undefined) {
    return <div className="flex min-h-[44px] flex-wrap items-center gap-2 border-b border-border px-4 py-1.5">{children}</div>;
  }
  return slot ? createPortal(children, slot) : null;
}

/**
 * The search field of a toolbar line: narrow until it is used, wider while it
 * has focus or holds a query, so the line stays quiet. Esc clears the query,
 * and a second Esc leaves the field.
 */
export function ToolbarSearch({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder: string }) {
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Escape') return;
    e.stopPropagation();
    if (value) onChange('');
    else e.currentTarget.blur();
  };
  return (
    // 224px is w-56, the width it grows to: TabToolbar keeps room for it.
    <div data-toolbar-reserve="224" className={cn('relative w-40 transition-[width] duration-200 ease-out focus-within:w-56', value && 'w-56')}>
      <Search size={13} aria-hidden className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-faint" />
      <input
        type="text"
        role="searchbox"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
        placeholder={placeholder}
        aria-label={placeholder}
        className={cn(
          'h-7 w-full rounded-md border border-input bg-transparent pl-7 pr-2 text-[13px] outline-none',
          'transition-colors duration-150 placeholder:text-faint',
          'hover:border-border-strong focus:border-ring focus:ring-2 focus:ring-ring',
        )}
      />
    </div>
  );
}

/* ───────────────────────── Floating controls ───────────────────────── */

/**
 * The view controls float at the bottom right instead of owning a row at the
 * top. Portalled so no transformed ancestor (a page entrance animation) can
 * capture the fixed position; index.css places them, beside the assistant's
 * launcher. The page leaves room under its last row (pb-16).
 */
export function ViewFab({ children }: { children: ReactNode }) {
  return createPortal(
    <div className="tasks-fab pointer-events-none fixed z-30">
      <div className="anim-pop-in pointer-events-auto flex items-center gap-0.5 rounded-full border border-border bg-elevated p-1 shadow-pop">
        {children}
      </div>
    </div>,
    document.body,
  );
}

/* ───────────────────────── Saved views ───────────────────────── */

function SavedViewsList({ views, loading, onApply, onDelete, onSave }: {
  views: SavedView[]; loading: boolean;
  onApply: (v: SavedView) => void; onDelete: (v: SavedView) => void; onSave: () => void;
}) {
  const t = useT();
  const close = useMenuClose();
  return (
    <div>
      <MenuLabel>{t('tasksview.views')}</MenuLabel>
      {loading && <div className="flex justify-center py-2"><Spinner className="h-3.5 w-3.5" /></div>}
      {!loading && views.length === 0 && (
        <p className="px-2 pb-1.5 text-xs text-faint">{t('tasksview.noViews')}</p>
      )}
      {views.map((v) => {
        const canDelete = !!v.canDelete;
        return (
          <div key={v.id} className="group/sv flex items-center rounded-md transition-colors duration-150 hover:bg-muted">
            <button
              type="button"
              onClick={() => { onApply(v); close(); }}
              className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left text-[13px]"
            >
              <Bookmark size={13} className="shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate">{v.name}</span>
              {v.isShared && <span className="shrink-0 text-[10px] uppercase tracking-wide text-faint">{t('tasksview.shared')}</span>}
            </button>
            {canDelete && (
              <button
                type="button"
                aria-label={`${t('tasksview.deleteView')}: ${v.name}`}
                onClick={() => { onDelete(v); close(); }}
                className="mr-1 rounded p-1 text-faint opacity-0 transition-all duration-150 hover:bg-border/60 hover:text-foreground focus-visible:opacity-100 group-hover/sv:opacity-100"
              >
                <X size={12} />
              </button>
            )}
          </div>
        );
      })}
      <MenuSeparator />
      <button
        type="button"
        onClick={() => { onSave(); close(); }}
        className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground"
      >
        <Plus size={13} />
        {t('tasksview.saveView')}
      </button>
    </div>
  );
}

/** The bookmark button: apply a saved view, delete one's own, save the current one. */
export function SavedViewsMenu({ views, loading, onApply, onDelete, onSave, side = 'top' }: {
  views: SavedView[]; loading: boolean;
  onApply: (v: SavedView) => void; onDelete: (v: SavedView) => void; onSave: () => void;
  side?: 'top' | 'bottom';
}) {
  const t = useT();
  return (
    <DropdownMenu
      align="end"
      side={side}
      width={224}
      trigger={
        <Tooltip label={t('tasksview.views')} side={side}>
          <IconButton size="md" aria-label={t('tasksview.views')} className={cn(views.length > 0 && 'text-foreground')}>
            <Bookmark size={15} />
          </IconButton>
        </Tooltip>
      }
    >
      <SavedViewsList views={views} loading={loading} onApply={onApply} onDelete={onDelete} onSave={onSave} />
    </DropdownMenu>
  );
}

/* ───────────────────────── Filter menu ───────────────────────── */

/** One option of a filter kind; `toggle` picks it, or takes it back. */
export interface FilterOption { key: string; icon: ReactNode; label: string; selected: boolean; toggle: () => void }
/** A filter kind: its row in the panel, and the options it slides to. */
export interface FilterDim { key: string; label: string; icon: ReactNode; count: number; options: FilterOption[] }

function OptionRow({ icon, label, selected, onToggle }: {
  icon: ReactNode; label: string; selected: boolean; onToggle: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-pressed={selected}
      className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] transition-colors duration-150 hover:bg-muted"
    >
      <span className="shrink-0 text-muted-foreground [&>svg]:block">{icon}</span>
      <span className="flex-1 truncate">{label}</span>
      {selected && <Check size={14} className="shrink-0 text-primary" />}
    </button>
  );
}

function FilterPanel({ dims, switches = [] }: { dims: FilterDim[]; switches?: FilterOption[] }) {
  const t = useT();
  const [dimKey, setDimKey] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const dim = dims.find((d) => d.key === dimKey) ?? null;

  const q = query.trim().toLowerCase();
  const match = (s: string) => !q || s.toLowerCase().includes(q);
  const enter = (k: string) => { setDimKey(k); setQuery(''); };
  const back = () => { setDimKey(null); setQuery(''); };
  const options = dim ? dim.options.filter((o) => match(o.label)) : [];

  return (
    <div className="w-full">
      {/* Search / breadcrumb header */}
      <div className="flex items-center gap-1.5 border-b border-border px-2 pb-2 pt-1">
        {dim ? (
          <button
            type="button"
            onClick={back}
            aria-label={t('common.close')}
            className="grid h-5 w-5 shrink-0 place-items-center rounded text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground"
          >
            <ChevronLeft size={13} />
          </button>
        ) : (
          <Search size={13} className="shrink-0 text-faint" />
        )}
        <input
          autoFocus
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Backspace' && !query && dim) { e.preventDefault(); back(); }
            if (e.key === 'Enter' && dim && options.length > 0) { e.preventDefault(); options[0]!.toggle(); }
          }}
          placeholder={dim ? dim.label : t('tasksview.addFilter')}
          aria-label={dim ? dim.label : t('tasksview.addFilter')}
          className="h-6 min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-faint"
        />
      </div>

      <div className="max-h-72 overflow-y-auto pt-1">
        {dim === null
          ? dims.filter((d) => match(d.label)).map((d) => (
            <button
              key={d.key}
              type="button"
              onClick={() => enter(d.key)}
              className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] transition-colors duration-150 hover:bg-muted"
            >
              <span className="shrink-0 text-muted-foreground [&>svg]:block">{d.icon}</span>
              <span className="flex-1 truncate">{d.label}</span>
              {d.count > 0 && (
                <span className="rounded bg-primary/15 px-1 text-[11px] font-medium tabular-nums text-primary">{d.count}</span>
              )}
              <ChevronRight size={12} className="shrink-0 text-faint" />
            </button>
          ))
          : options.map((o) => (
            <OptionRow key={o.key} icon={o.icon} label={o.label} selected={o.selected} onToggle={o.toggle} />
          ))}
        {/* Switches, not kinds: each has one value. */}
        {dim === null && switches.filter((s) => match(s.label)).map((s) => (
          <OptionRow key={s.key} icon={s.icon} label={s.label} selected={s.selected} onToggle={s.toggle} />
        ))}
        {dim !== null && options.length === 0 && (
          <p className="px-2 py-3 text-center text-xs text-faint">{t('common.nothingYet')}</p>
        )}
      </div>
    </div>
  );
}

/** The funnel button and its panel. `active` marks the button while any filter is set. */
export function FilterMenu({ dims, switches, active, side = 'bottom' }: {
  dims: FilterDim[];
  switches?: FilterOption[];
  active: boolean;
  /** Which way the panel opens; `top` from a control docked at the bottom. */
  side?: 'top' | 'bottom';
}) {
  const t = useT();
  return (
    <DropdownMenu
      align="end"
      side={side}
      width={252}
      trigger={
        <Tooltip label={t('tasksview.filter')} side={side}>
          <IconButton size="md" aria-label={t('tasksview.filter')} className={cn(active && 'bg-muted text-foreground')}>
            <Filter size={15} />
          </IconButton>
        </Tooltip>
      }
    >
      <FilterPanel dims={dims} switches={switches} />
    </DropdownMenu>
  );
}

/* ───────────────────────── Display menu ───────────────────────── */

/** The sliders button; the owner fills the panel with its layout choice and `DisplayRow`s. */
export function DisplayMenu({ children, side = 'bottom', width = 300 }: {
  children: ReactNode;
  /** Which way the panel opens; `top` from a control docked at the bottom. */
  side?: 'top' | 'bottom';
  width?: number;
}) {
  const t = useT();
  return (
    <DropdownMenu
      align="end"
      side={side}
      width={width}
      trigger={
        <Tooltip label={t('tasksview.display')} side={side}>
          <IconButton size="md" aria-label={t('tasksview.display')}>
            <SlidersHorizontal size={15} />
          </IconButton>
        </Tooltip>
      }
    >
      {children}
    </DropdownMenu>
  );
}

/** One line of the Display panel: its name on the left, the control on the right. */
export function DisplayRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex h-8 items-center justify-between gap-3 px-1">
      <span className="truncate text-[13px] text-muted-foreground">{label}</span>
      <span className="shrink-0">{children}</span>
    </div>
  );
}

/** Add or take away one value of a multi-value filter. */
export function toggleIn<T>(list: T[], v: T): T[] {
  return list.includes(v) ? list.filter((x) => x !== v) : [...list, v];
}
