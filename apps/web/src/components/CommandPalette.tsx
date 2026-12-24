/**
 * Global search palette (Cmd/Ctrl+K). Linear-style: elevated modal, icon-led
 * results, full keyboard navigation with kbd hints in the footer.
 */
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowRight, BookmarkCheck, Building2, FileText, FolderKanban, ListChecks, Receipt, Search, SquareCheck } from 'lucide-react';
import type { ModuleKey } from '@ordi/shared';
import { api, qs } from '../lib/api';
import { sectionPath } from '../lib/projectNav';
import { AssistantMark } from './assistant/AssistantMark';
import { useModules } from './ModuleGate';
import { Kbd, Spinner, cn } from './ui';
import { useT, extendDict } from '../lib/i18n';
import { Dialog } from './overlays';
import { useSkills } from '../lib/queries';
import { matchSkills } from './assistant/slash';
import { pickedSkill, type PickedSkill } from './assistant/drafts';
import { fill } from './skills/i18n';

extendDict({
  en: {
    'search.hintNavigate': 'navigate',
    'search.hintOpen': 'open',
    'search.hintClose': 'close',
    'search.startTyping': 'Search across the whole workspace',
    'search.kind.task': 'Task',
    'search.kind.project': 'Project',
    'search.kind.projectTasks': 'Tasks',
    'search.kind.company': 'Client',
    'search.kind.invoice': 'Invoice',
    'search.kind.page': 'Page',
    'search.goto': 'Go to',
    'search.ask': 'Ask the assistant',
    'search.runSkill': 'Run the skill',
  },
  uk: {
    'search.hintNavigate': 'навігація',
    'search.hintOpen': 'відкрити',
    'search.hintClose': 'закрити',
    'search.startTyping': 'Пошук по всьому воркспейсу',
    'search.kind.task': 'Задача',
    'search.kind.project': 'Проєкт',
    'search.kind.projectTasks': 'Задачі',
    'search.kind.company': 'Клієнт',
    'search.kind.invoice': 'Рахунок',
    'search.kind.page': 'Сторінка',
    'search.goto': 'Перейти',
    'search.ask': 'Запитати асистента',
    'search.runSkill': 'Запустити навичку',
  },
});

interface SearchResult { id: string; title: string; kind: string; url: string }

/** Static navigation commands so "⌘K → finance → ↵" jumps straight to a section. */
const NAV_COMMANDS: { labelKey: string; to: string; module?: ModuleKey }[] = [
  { labelKey: 'nav.dashboard', to: '/' },
  { labelKey: 'nav.myTasks', to: '/my-tasks' },
  { labelKey: 'nav.inbox', to: '/inbox' },
  { labelKey: 'nav.projects', to: '/projects' },
  { labelKey: 'nav.crm', to: '/crm', module: 'crm' },
  { labelKey: 'nav.content', to: '/content', module: 'content' },
  { labelKey: 'nav.knowledge', to: '/kb', module: 'kb' },
  { labelKey: 'nav.time', to: '/time', module: 'time' },
  { labelKey: 'nav.finance', to: '/finance', module: 'finance' },
  { labelKey: 'nav.people', to: '/people', module: 'people' },
  { labelKey: 'nav.resourcing', to: '/resourcing', module: 'resourcing' },
  { labelKey: 'nav.dashboards', to: '/dashboards', module: 'dashboards' },
  { labelKey: 'nav.settings', to: '/settings' },
  { labelKey: 'nav.profile', to: '/profile' },
];

/** Search hits that belong to a module the workspace switched off are dropped. */
const KIND_MODULE: Record<string, ModuleKey> = {
  company: 'crm',
  deal: 'crm',
  invoice: 'finance',
  quote: 'finance',
  page: 'kb',
};

const KIND_ICON: Record<string, ReactNode> = {
  task: <SquareCheck size={15} className="text-primary" />,
  project: <FolderKanban size={15} className="text-muted-foreground" />,
  projectTasks: <ListChecks size={15} className="text-primary" />,
  company: <Building2 size={15} className="text-success" />,
  invoice: <Receipt size={15} className="text-warning" />,
  page: <FileText size={15} className="text-muted-foreground" />,
};

export function CommandPalette({ open, onClose, onNavigate, onAsk, onRunSkill }: {
  open: boolean; onClose: () => void; onNavigate: (to: string) => void;
  /** "Ask the assistant" with what was typed (R26); absent unless the assistant is on and the person has `assistant.use`. */
  onAsk?: (text: string) => void;
  /** Opens the assistant with the skill picked; absent on the same terms. */
  onRunSkill?: (skill: PickedSkill) => void;
}) {
  const t = useT();
  const { enabled } = useModules();
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const listId = useId();
  const listRef = useRef<HTMLDivElement>(null);

  const { data, isFetching } = useQuery({
    queryKey: ['search', q],
    queryFn: () => api.get<{ data: SearchResult[] }>('/search' + qs({ q })),
    enabled: open && q.length > 1,
  });
  const results = (q.length > 1 ? data?.data ?? [] : [])
    .filter((r) => { const m = KIND_MODULE[r.kind]; return !m || enabled(m); })
    // Projects first: their names are what a person jumps by. Mostly for the
    // tasks, so those are a row of their own under each.
    .sort((a, b) => Number(b.kind === 'project') - Number(a.kind === 'project'))
    .flatMap((r) => (r.kind === 'project' ? [r, { ...r, kind: 'projectTasks', url: sectionPath(r.id, 'tasks') }] : [r]));

  // Navigation commands matched client-side against the localized labels.
  const navMatches = q.trim().length > 0
    ? NAV_COMMANDS.filter((c) => (!c.module || enabled(c.module))
      && t(c.labelKey).toLowerCase().includes(q.trim().toLowerCase()))
    : [];
  // A few at most, after what the search is mainly for.
  const skills = useSkills(open && !!onRunSkill).data ?? [];
  const skillRows = onRunSkill && q.trim().length > 1 ? matchSkills(skills, q).slice(0, 5) : [];
  const skillsFrom = navMatches.length + results.length;
  // The last row, whatever was typed: hand it to the assistant. Last, so
  // Enter still opens the best match, and the row is the default only when
  // nothing else matched.
  const askRows = onAsk && q.trim().length > 0 ? 1 : 0;
  const askIdx = skillsFrom + skillRows.length;
  const totalCount = askIdx + askRows;
  const selected = Math.min(active, Math.max(0, totalCount - 1));

  useEffect(() => {
    if (!open) { setQ(''); setActive(0); }
  }, [open]);
  useEffect(() => { setActive(0); }, [q]);

  const pick = (idx: number) => {
    if (askRows && idx === askIdx) {
      onClose();
      onAsk?.(q.trim());
      return;
    }
    const skill = skillRows[idx - skillsFrom];
    if (skill) {
      onClose();
      onRunSkill?.(pickedSkill(skill));
      return;
    }
    if (idx < navMatches.length) {
      const cmd = navMatches[idx]!;
      onNavigate(cmd.to);
    } else {
      const r = results[idx - navMatches.length];
      if (!r) return;
      onNavigate(r.url);
    }
    onClose();
  };

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented) return;
      if (e.key === 'ArrowDown') { e.preventDefault(); setActive((a) => Math.min(a + 1, Math.max(0, totalCount - 1))); }
      if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); }
      if (e.key === 'Enter' && totalCount > 0) {
        e.preventDefault();
        pick(selected);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, navMatches.length, results, skillRows, active, onClose, askRows, q]);

  // Keep the active row in view while arrowing through results.
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-idx="${active}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  if (!open) return null;

  return (
    <Dialog open={open} onClose={onClose} width={576} hideClose ariaLabel={t('nav.search')}>
      <div className="overflow-hidden rounded-xl">
        {/* Input row */}
        <div className="flex items-center gap-2.5 border-b border-border px-4">
          <Search size={15} className="shrink-0 text-faint" />
          <input
            autoFocus
            role="combobox"
            aria-label={t('nav.search')}
            aria-autocomplete="list"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={totalCount > 0 ? `${listId}-${selected}` : undefined}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={t('search.placeholder')}
            className="h-12 w-full bg-transparent text-sm outline-none placeholder:text-faint focus-visible:outline-none"
          />
          {isFetching && <Spinner className="h-3.5 w-3.5 shrink-0" />}
        </div>

        {/* Results */}
        <div ref={listRef} id={listId} role="listbox" aria-label={t('nav.search')} className="max-h-[340px] overflow-y-auto p-1.5">
          {q.length <= 1 && (
            <div className="flex flex-col items-center gap-2 py-8 text-center">
              <Search size={18} className="text-faint" />
              <p className="text-[13px] text-muted-foreground">{t('search.startTyping')}</p>
            </div>
          )}
          {q.length > 1 && totalCount - askRows === 0 && !isFetching && (
            <div className="py-8 text-center text-[13px] text-muted-foreground">{t('search.noResults')}</div>
          )}
          {navMatches.map((c, i) => {
            return (
              <button
                key={c.to}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === selected}
                tabIndex={-1}
                type="button"
                data-idx={i}
                onClick={() => pick(i)}
                onMouseMove={() => setActive(i)}
                className={cn(
                  'flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-[13px] transition-colors duration-150',
                  i === selected ? 'bg-muted text-foreground' : 'text-foreground/90',
                )}
              >
                <span className="shrink-0"><ArrowRight size={15} className="text-muted-foreground" /></span>
                <span className="min-w-0 flex-1 truncate">{t(c.labelKey)}</span>
                <span className="shrink-0 text-[11px] text-faint">{t('search.goto')}</span>
                {i === selected && <Kbd>↵</Kbd>}
              </button>
            );
          })}
          {results.map((r, i) => {
            const idx = navMatches.length + i;
            return (
              <button
                key={r.kind + r.id}
                id={`${listId}-${idx}`}
                role="option"
                aria-selected={idx === selected}
                tabIndex={-1}
                type="button"
                data-idx={idx}
                onClick={() => pick(idx)}
                onMouseMove={() => setActive(idx)}
                className={cn(
                  'flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-[13px] transition-colors duration-150',
                  idx === selected ? 'bg-muted text-foreground' : 'text-foreground/90',
                )}
              >
                <span className="shrink-0">{KIND_ICON[r.kind] ?? <FileText size={15} className="text-muted-foreground" />}</span>
                <span className="min-w-0 flex-1 truncate">{r.title}</span>
                <span className="shrink-0 text-[11px] text-faint">{t(`search.kind.${r.kind}`, r.kind)}</span>
                {idx === selected && <Kbd>↵</Kbd>}
              </button>
            );
          })}
          {skillRows.map((s, i) => {
            const idx = skillsFrom + i;
            return (
              <button
                key={s.id}
                id={`${listId}-${idx}`}
                role="option"
                aria-selected={idx === selected}
                tabIndex={-1}
                type="button"
                data-idx={idx}
                onClick={() => pick(idx)}
                onMouseMove={() => setActive(idx)}
                className={cn(
                  'flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-[13px] transition-colors duration-150',
                  idx === selected ? 'bg-muted text-foreground' : 'text-foreground/90',
                )}
              >
                <span className="shrink-0"><BookmarkCheck size={15} className="text-primary" /></span>
                <span className="min-w-0 flex-1 truncate">
                  {s.name}
                  {!s.mine && <span className="ml-1.5 text-xs text-muted-foreground">{fill(t('skill.by'), { name: s.owner.name })}</span>}
                </span>
                <span className="shrink-0 text-[11px] text-faint">{t('search.runSkill')}</span>
                {idx === selected && <Kbd>↵</Kbd>}
              </button>
            );
          })}
          {askRows > 0 && (
            <button
              id={`${listId}-${askIdx}`}
              role="option"
              aria-selected={selected === askIdx}
              tabIndex={-1}
              type="button"
              data-idx={askIdx}
              onClick={() => pick(askIdx)}
              onMouseMove={() => setActive(askIdx)}
              className={cn(
                'flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-[13px] transition-colors duration-150',
                selected === askIdx ? 'bg-muted text-foreground' : 'text-foreground/90',
              )}
            >
              <span className="shrink-0"><AssistantMark size={15} /></span>
              <span className="min-w-0 flex-1 truncate">{q.trim()}</span>
              <span className="shrink-0 text-[11px] text-faint">{t('search.ask')}</span>
              {selected === askIdx && <Kbd>↵</Kbd>}
            </button>
          )}
        </div>

        {/* Footer hints */}
        <div className="flex items-center gap-4 border-t border-border px-4 py-2 text-[11px] text-faint">
          <span className="flex items-center gap-1"><Kbd>↑</Kbd><Kbd>↓</Kbd> {t('search.hintNavigate')}</span>
          <span className="flex items-center gap-1"><Kbd>↵</Kbd> {t('search.hintOpen')}</span>
          <span className="flex items-center gap-1"><Kbd>Esc</Kbd> {t('search.hintClose')}</span>
        </div>
      </div>
    </Dialog>
  );
}
