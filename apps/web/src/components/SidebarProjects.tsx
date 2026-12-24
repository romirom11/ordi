/**
 * Projects in the left menu, one click from their tasks: the pinned ones in
 * the person's order, then the few they were in last. A click goes back to
 * where they left the project (lib/projectNav). Nothing until there is one.
 */
import { useEffect, useState } from 'react';
import { ArrowDown, ArrowUp, LayoutDashboard, Link as LinkIcon, Pin, PinOff, SquareArrowOutUpRight } from 'lucide-react';
import { projectPath } from '@ordi/shared';
import { navProjects, projectIdOf, returnPath, sectionOf, useNavProjects, useProjectVisits, useSetPin, type NavProject } from '../lib/projectNav';
import { Link, usePathname, useNavigate, useSearchParams } from '../lib/router';
import { extendDict, useT } from '../lib/i18n';
import { useTabs } from '../lib/tabs';
import { NavGroup } from './NavGroup';
import { RailTip } from './rail';
import { ContextMenu, toast, type ContextMenuEntry } from './overlays';
import { ProjectIcon } from './project/ProjectIcon';
import './project/PinControls'; // the pin's words
import { cn } from './ui';

extendDict({
  en: { 'nav.section.projects': 'My projects', 'ctx.openOverview': 'Open overview' },
  uk: { 'nav.section.projects': 'Мої проєкти', 'ctx.openOverview': 'Відкрити огляд' },
});

/** The project the page belongs to, when the menu shows it: its row is the current one, not "Projects". */
export function useSidebarProjects() {
  const projects = useNavProjects({ live: true }).data;
  const { visits, visit } = useProjectVisits();
  const path = usePathname();
  const raw = useSearchParams().get('section');
  const here = projectIdOf(path);
  const { pinned, recent } = navProjects(projects ?? [], visits);
  const shown = [...pinned, ...recent].map((p) => p.id);
  // Counted once it is known to be a project of theirs, not an address that leads nowhere.
  const known = !!here && !!projects?.some((p) => p.id === here);
  const section = sectionOf(path, raw);
  useEffect(() => { if (known) visit(here!, section, { pinned: pinned.map((p) => p.id), recent: recent.map((p) => p.id) }); }, [known, here, section]); // eslint-disable-line react-hooks/exhaustive-deps
  return { pinned, recent, visits, current: here && shown.includes(here) ? here : null };
}

export function SidebarProjects({ menu, collapsed, onToggle, onCopyLink }: {
  menu: ReturnType<typeof useSidebarProjects>; collapsed: boolean; onToggle: () => void; onCopyLink: (to: string) => void;
}) {
  const t = useT();
  const tabs = useTabs();
  const navigate = useNavigate();
  const setPin = useSetPin();
  const [dragId, setDragId] = useState<string | null>(null);
  const [overId, setOverId] = useState<string | null>(null);
  const { pinned, recent, visits, current } = menu;
  if (!pinned.length && !recent.length) return null;
  const pin = (id: string, to: number | null | 'last') => setPin.mutate({ id, to }, { onError: () => toast.error(t('common.saveFailed')) });

  const row = (p: NavProject, at: number) => {
    const isPinned = at !== -1;
    const to = returnPath(p.id, visits);
    const active = p.id === current;
    const entries: ContextMenuEntry[] = [
      { key: 'newtab', label: t('ctx.openInNewTab'), icon: <SquareArrowOutUpRight size={13} />, onSelect: () => tabs?.openInNewTab(to) },
      { key: 'overview', label: t('ctx.openOverview'), icon: <LayoutDashboard size={13} />, onSelect: () => navigate(projectPath(p.id)) },
      { key: 'copy', label: t('ctx.copyLink'), icon: <LinkIcon size={13} />, onSelect: () => onCopyLink(projectPath(p.id)) },
      { type: 'separator' },
      ...(isPinned ? [
        { key: 'up', label: t('ctx.moveUp'), icon: <ArrowUp size={13} />, disabled: at === 0, onSelect: () => pin(p.id, at - 1) },
        { key: 'down', label: t('ctx.moveDown'), icon: <ArrowDown size={13} />, disabled: at === pinned.length - 1, onSelect: () => pin(p.id, at + 1) },
      ] as ContextMenuEntry[] : []),
      isPinned
        ? { key: 'unpin', label: t('projects.unpin'), icon: <PinOff size={13} />, onSelect: () => pin(p.id, null) }
        : { key: 'pin', label: t('projects.pin'), icon: <Pin size={13} />, onSelect: () => pin(p.id, 'last') },
    ];
    return (
      <ContextMenu key={p.id} items={entries}>
        <div
          draggable
          onDragStart={(e) => { setDragId(p.id); e.dataTransfer.effectAllowed = 'move'; }}
          onDragEnd={() => { setDragId(null); setOverId(null); }}
          // Onto a pin: a pin moves there, a recent project is pinned there.
          onDragOver={(e) => { if (!isPinned || !dragId) return; e.preventDefault(); e.dataTransfer.dropEffect = 'move'; if (overId !== p.id) setOverId(p.id); }}
          onDrop={(e) => { e.preventDefault(); if (isPinned && dragId && dragId !== p.id) pin(dragId, at); setDragId(null); setOverId(null); }}
          className={cn(
            'group/nav relative rounded-md transition-all duration-150',
            dragId === p.id && 'opacity-40',
            overId === p.id && dragId && dragId !== p.id && 'ring-1 ring-primary/50',
          )}
        >
          <RailTip label={p.name}>
            <Link
              to={to}
              aria-current={active ? 'page' : undefined}
              className={cn(
                'nav-row flex w-full items-center gap-2.5 rounded-md px-2 py-[5px] pr-7 text-[13px] transition-colors duration-150',
                active ? 'bg-muted font-medium text-foreground' : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground',
              )}
            >
              <ProjectIcon seed={p.key || p.id} size={16} radius={4} />
              <span className="nav-label min-w-0 flex-1 truncate">{p.name}</span>
            </Link>
          </RailTip>
          <button
            type="button"
            title={t(isPinned ? 'projects.unpin' : 'projects.pin')}
            aria-label={`${t(isPinned ? 'projects.unpin' : 'projects.pin')}: ${p.name}`}
            onClick={() => pin(p.id, isPinned ? null : 'last')}
            className={cn(
              'nav-extra absolute right-1 top-1/2 grid h-5 w-5 -translate-y-1/2 place-items-center rounded text-faint transition-opacity hover:text-foreground focus-visible:opacity-100 group-hover/nav:opacity-100',
              isPinned ? 'opacity-60' : 'opacity-0 [@media(hover:none)]:opacity-60',
            )}
          >
            <Pin size={12} className={cn(isPinned && 'fill-current')} />
          </button>
        </div>
      </ContextMenu>
    );
  };

  return (
    <NavGroup id="projects" label={t('nav.section.projects')} collapsed={collapsed} onToggle={onToggle}>
      {pinned.map(row)}
      {pinned.length > 0 && recent.length > 0 && <div role="separator" className="px-2 py-1"><span className="block h-px bg-border/60" /></div>}
      {recent.map((p) => row(p, -1))}
    </NavGroup>
  );
}
