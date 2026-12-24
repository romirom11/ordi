/**
 * TabStrip – Linear-style in-app tab bar rendered by Shell above the routed
 * page. Tabs behave like browser tabs: click switches, × / middle-click closes,
 * + opens a new tab. The keyboard scheme lives in lib/shortcuts (⌘T new, Alt+W
 * close, ⌘⇧T reopen, ⌘1…9 jump, ⌘[ / ⌘] history, ⌘⇧[ / ⌘⇧] cycle) so the help
 * sheet and these handlers stay in step.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  ArrowLeft, ArrowRight, BookText, CalendarRange, CheckSquare, Clock, FolderKanban, Handshake,
  LayoutDashboard, LayoutGrid, Megaphone, Plus, Receipt, Settings, User as UserIcon,
  Users, X,
} from 'lucide-react';
import { extendDict, useT } from '../../lib/i18n';
import { isMacDesktop } from '../../lib/desktop';
import { MOD, SHORTCUTS, isTypingTarget, modDigit } from '../../lib/shortcuts';
import { tabFallbackTitle, useTabs, type TabItem } from '../../lib/tabs';
import { cn, Tooltip } from '../ui';
import { ContextMenu, toast, type ContextMenuEntry } from '../overlays';
import { Hint } from '../Hint';
import { SwipeNavigation } from './SwipeNavigation';
import { appOrigin } from '../../lib/api';

extendDict({
  en: {
    'tabs.newTab': 'New tab',
    'tabs.closeTab': 'Close tab',
    'tabs.closeOthers': 'Close other tabs',
    'tabs.closeRight': 'Close tabs to the right',
    'tabs.copyLink': 'Copy link',
    'tabs.linkCopied': 'Link copied',
    'tabs.newTabHint': 'Ctrl/Cmd+click any row or link opens it in a new tab. Alt+W closes this one, ⇧? lists every shortcut.',
    'tabs.back': 'Back',
    'tabs.forward': 'Forward',
  },
  uk: {
    'tabs.newTab': 'Нова вкладка',
    'tabs.closeTab': 'Закрити вкладку',
    'tabs.closeOthers': 'Закрити інші вкладки',
    'tabs.closeRight': 'Закрити вкладки праворуч',
    'tabs.copyLink': 'Копіювати посилання',
    'tabs.linkCopied': 'Посилання скопійовано',
    'tabs.newTabHint': 'Ctrl/Cmd+клік на будь-який рядок чи посилання відкриє його в новій вкладці. Alt+W закриває поточну, ⇧? показує всі гарячі клавіші.',
    'tabs.back': 'Назад',
    'tabs.forward': 'Вперед',
  },
});

/** Back / forward control. Disabled rather than hidden so the strip never shifts. */
function NavArrow({ label, shortcut, disabled, onClick, children }: {
  label: string; shortcut: string; disabled: boolean; onClick: () => void; children: ReactNode;
}) {
  const button = (
    <button
      type="button"
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'grid h-6 w-6 place-items-center rounded-md transition-colors duration-150',
        disabled ? 'cursor-default text-faint/40' : 'text-faint hover:bg-muted hover:text-foreground',
      )}
    >
      {children}
    </button>
  );
  // A disabled button emits no pointer events, so it gets no tooltip either.
  return disabled ? button : <Tooltip label={`${label} · ${shortcut}`} side="bottom">{button}</Tooltip>;
}

/** Small icon per tab kind, derived from the URL. */
function tabIcon(url: string): ReactNode {
  const parts = url.split('?')[0]!.split('/').filter(Boolean);
  const seg = parts[0] ?? '';
  if (seg === 'projects' && parts.length >= 4 && parts[2] === 'tasks') return <CheckSquare size={13} />;
  switch (seg) {
    case '': return <LayoutDashboard size={13} />;
    case 'my-tasks': return <CheckSquare size={13} />;
    case 'projects': return <FolderKanban size={13} />;
    case 'crm': case 'companies': case 'leads': case 'deals': return <Handshake size={13} />;
    case 'kb': return <BookText size={13} />;
    case 'time': return <Clock size={13} />;
    case 'finance': return <Receipt size={13} />;
    case 'people': return <Users size={13} />;
    case 'resourcing': return <CalendarRange size={13} />;
    case 'dashboards': return <LayoutGrid size={13} />;
    case 'content': return <Megaphone size={13} />;
    case 'settings': return <Settings size={13} />;
    case 'profile': return <UserIcon size={13} />;
    default: return <LayoutDashboard size={13} />;
  }
}

export function TabStrip({ leading, trafficLightInset }: {
  /** Rendered before back/forward – the shell's sidebar toggle. */
  leading?: ReactNode;
  /**
   * macOS overlay title bar with the sidebar hidden, or narrowed to a rail
   * they are wider than: the window buttons now sit over the strip's left
   * end, so the strip starts after them.
   */
  trafficLightInset?: 'hidden' | 'rail';
} = {}) {
  const tabs = useTabs();
  const t = useT();
  const [closingIds, setClosingIds] = useState<ReadonlySet<string>>(new Set());
  const [dragId, setDragId] = useState<string | null>(null);
  const [overId, setOverId] = useState<string | null>(null);
  const stripRef = useRef<HTMLDivElement>(null);

  // Keep imperative handlers fresh without re-binding listeners.
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;

  /** Close with a quick width-collapse, then remove from the model. */
  const closeAnimated = (id: string) => {
    if (!tabsRef.current) return;
    setClosingIds((prev) => (prev.has(id) ? prev : new Set(prev).add(id)));
    window.setTimeout(() => {
      setClosingIds((prev) => { const next = new Set(prev); next.delete(id); return next; });
      tabsRef.current?.closeTab(id);
    }, 140);
  };
  const closeRef = useRef(closeAnimated);
  closeRef.current = closeAnimated;

  // Tab keyboard scheme. Matchers come from lib/shortcuts so the help sheet and
  // these handlers can never disagree about which keys do what.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const api = tabsRef.current;
      if (!api) return;
      const hit = (id: string) => SHORTCUTS.find((s) => s.id === id)?.match?.(e) ?? false;

      if (hit('closeTab')) { e.preventDefault(); closeRef.current(api.activeId); return; }
      if (hit('reopenTab')) { e.preventDefault(); api.reopenClosed(); return; }
      if (hit('newTab')) { e.preventDefault(); api.newTab(); return; }
      if (hit('nextTab')) { e.preventDefault(); api.activateDelta(1); return; }
      if (hit('prevTab')) { e.preventDefault(); api.activateDelta(-1); return; }

      const nth = modDigit(e);
      if (nth) { e.preventDefault(); api.activateIndex(nth); return; }

      // Back / forward walk the active tab's own history, like a browser.
      // Alt+←/→ must never steal the caret from a text field; ⌘[ / ⌘] may,
      // because no text field uses them.
      if (hit('back') || hit('forward')) {
        if (e.altKey && isTypingTarget(e)) return;
        e.preventDefault();
        api.go(hit('back') ? -1 : 1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Keep the active tab in view when it changes.
  useEffect(() => {
    if (!tabs) return;
    stripRef.current
      ?.querySelector<HTMLElement>(`[data-tab-id="${CSS.escape(tabs.activeId)}"]`)
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [tabs?.activeId, tabs]);

  // Document title mirrors the active tab (pages override via usePageTitle).
  const activeTab = tabs?.tabs.find((tb) => tb.id === tabs.activeId);
  const activeLabel = activeTab ? (activeTab.title || tabFallbackTitle(activeTab.url, t)) : null;
  useEffect(() => {
    if (activeLabel) document.title = `${activeLabel} · ordi`;
  }, [activeLabel]);

  if (!tabs) return null;

  const renderTab = (tab: TabItem) => {
    const isActive = tab.id === tabs.activeId;
    const isClosing = closingIds.has(tab.id);
    const label = tab.title || tabFallbackTitle(tab.url, t);
    const menu: ContextMenuEntry[] = [
      { key: 'close', label: t('tabs.closeTab'), icon: <X size={13} />, onSelect: () => closeAnimated(tab.id) },
      {
        key: 'others',
        label: t('tabs.closeOthers'),
        disabled: tabs.tabs.length < 2,
        onSelect: () => tabs.tabs.filter((o) => o.id !== tab.id).forEach((o) => tabs.closeTab(o.id)),
      },
      {
        key: 'right',
        label: t('tabs.closeRight'),
        disabled: tabs.tabs.findIndex((o) => o.id === tab.id) >= tabs.tabs.length - 1,
        onSelect: () => tabs.tabs.slice(tabs.tabs.findIndex((o) => o.id === tab.id) + 1).forEach((o) => tabs.closeTab(o.id)),
      },
      { type: 'separator' },
      {
        key: 'copy',
        label: t('tabs.copyLink'),
        onSelect: () => {
          navigator.clipboard?.writeText(`${appOrigin()}${tab.url}`)
            .then(() => toast(t('tabs.linkCopied')))
            .catch(() => {});
        },
      },
    ];
    return (
      <ContextMenu key={tab.id} items={menu}>
      <div
        data-tab-id={tab.id}
        role="tab"
        aria-selected={isActive}
        tabIndex={0}
        title={label}
        draggable
        onDragStart={(e) => { setDragId(tab.id); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', tab.id); }}
        onDragOver={(e) => { if (!dragId) return; e.preventDefault(); e.dataTransfer.dropEffect = 'move'; if (overId !== tab.id) setOverId(tab.id); }}
        onDrop={(e) => { e.preventDefault(); if (dragId) tabs.reorderTabs(dragId, tab.id); setDragId(null); setOverId(null); }}
        onDragEnd={() => { setDragId(null); setOverId(null); }}
        onClick={() => tabs.activateTab(tab.id)}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); tabs.activateTab(tab.id); } }}
        onAuxClick={(e) => { if (e.button === 1) { e.preventDefault(); closeAnimated(tab.id); } }}
        className={cn(
          'anim-pop-in group/tab relative flex h-7 min-w-0 max-w-[180px] shrink-0 cursor-pointer select-none items-center gap-1.5 overflow-hidden rounded-md border px-2 text-[13px]',
          'transition-[max-width,opacity,transform,padding] duration-[150ms] ease-smooth-out',
          isActive
            ? 'border-border bg-surface font-medium text-foreground shadow-sm'
            : 'border-transparent text-muted-foreground hover:bg-muted/70 hover:text-foreground',
          dragId === tab.id && 'opacity-40',
          overId === tab.id && dragId && dragId !== tab.id && 'ring-2 ring-ring/40',
          isClosing && 'pointer-events-none max-w-0 scale-95 border-transparent px-0 opacity-0',
        )}
      >
        <span className={cn('shrink-0', isActive ? 'text-muted-foreground' : 'text-faint')}>{tabIcon(tab.url)}</span>
        <span className="min-w-0 flex-1 truncate">{label}</span>
        <button
          aria-label={t('tabs.closeTab')}
          onClick={(e) => { e.stopPropagation(); closeAnimated(tab.id); }}
          className={cn(
            'grid h-4 w-4 shrink-0 place-items-center rounded-sm text-faint transition-all duration-150 hover:bg-muted hover:text-foreground',
            isActive ? 'opacity-70 hover:opacity-100' : 'opacity-0 group-hover/tab:opacity-70 group-hover/tab:hover:opacity-100',
          )}
        >
          <X size={12} />
        </button>
      </div>
      </ContextMenu>
    );
  };

  return (
    <div className="shrink-0" data-tauri-drag-region={isMacDesktop || undefined}>
      <div
        className={cn('tab-strip-row flex items-center gap-1 pb-1 pr-1 pt-1.5', trafficLightInset === 'hidden' ? 'pl-[78px]' : trafficLightInset === 'rail' ? 'pl-[38px]' : 'pl-2.5')}
        data-tauri-drag-region={isMacDesktop || undefined}
      >
        {leading}
        <div className="mr-0.5 flex shrink-0 items-center">
          <NavArrow label={t('tabs.back')} shortcut={`${MOD}[`} disabled={!tabs.canGoBack} onClick={() => tabs.go(-1)}>
            <ArrowLeft size={14} />
          </NavArrow>
          <NavArrow label={t('tabs.forward')} shortcut={`${MOD}]`} disabled={!tabs.canGoForward} onClick={() => tabs.go(1)}>
            <ArrowRight size={14} />
          </NavArrow>
        </div>
        {/* Only the tabs are the tablist; back/forward/new are plain buttons. */}
        <div
          ref={stripRef}
          role="tablist"
          aria-label={t('tabs.list', 'Open tabs')}
          className="flex min-w-0 items-center gap-1 overflow-x-auto"
          style={{ scrollbarWidth: 'none' }}
        >
          {tabs.tabs.map(renderTab)}
        </div>
        <Tooltip label={`${t('tabs.newTab')} · ${MOD}T`} side="bottom">
          <button
            aria-label={t('tabs.newTab')}
            onClick={tabs.newTab}
            className="grid h-6 w-6 shrink-0 place-items-center rounded-md text-faint transition-colors duration-150 hover:bg-muted hover:text-foreground"
          >
            <Plus size={14} />
          </button>
        </Tooltip>
        {/* Leftover width is a generous drag handle on macOS. */}
        <div className="min-w-6 flex-1 self-stretch" data-tauri-drag-region={isMacDesktop || undefined} />
      </div>
      {/* Trackpad swipe back / forward (desktop app). */}
      <SwipeNavigation />
      {/* Floating tip (bottom-left card) – appears once a second tab is opened. */}
      {tabs.tabs.length > 1 && (
        <Hint id="tabs-new-tab">
          {t('tabs.newTabHint')}
        </Hint>
      )}
    </div>
  );
}
