/**
 * "/" in the composer (plan 2026-12-24-003, R23): the skills that match what
 * is typed after it, above the field. Focus stays in the field: arrows move,
 * Enter or Tab picks, Escape puts the list away until the text changes. A name
 * typed out with details after it is that skill already, so Enter sends it as
 * Send does; one that several skills share is chosen from the list.
 */
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import type { SkillView } from '@ordi/shared';
import { useT } from '../../lib/i18n';
import { Link } from '../../lib/router';
import { cn } from '../ui';
import { fill } from '../skills/i18n';
import { matchSkills, slashQuery, typedSkills } from './slash';

export interface SkillPickerState {
  open: boolean;
  listId: string;
  matches: SkillView[];
  active: number;
  setActive: (i: number) => void;
  pick: (s: SkillView) => void;
  /** The list again after Escape: which of several skills is meant has to be said. */
  show: () => void;
  /** Whether the list used the key. */
  onKey: (e: ReactKeyboardEvent) => boolean;
  /** For the field the list belongs to. */
  field: Record<string, string | undefined>;
}

export function useSkillPicker({ text, skills, onPick }: {
  text: string;
  /** Undefined while there is nothing to pick from: not loaded, or one is picked already. */
  skills: SkillView[] | undefined;
  /** `details`: what was typed after the skill's full name. */
  onPick: (s: SkillView, details: string) => void;
}): SkillPickerState {
  const listId = useId();
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const query = slashQuery(text);
  // Moved to with the arrows, so Enter means that one.
  const [chosen, setChosen] = useState(false);
  const typed = useMemo(() => typedSkills(skills ?? [], text), [skills, text]);
  const shared = !!typed && typed.skills.length > 1;
  const matches = useMemo(
    () => (typed && shared && (typed.details || query === null) ? typed.skills : skills && query !== null ? matchSkills(skills, query) : []),
    [skills, query, typed, shared],
  );
  useEffect(() => { setActive(0); setChosen(false); }, [text]);
  // With no skills at all it says so once, for "/" alone; a path that starts with "/" is left alone.
  const open = !!skills && (query !== null || shared) && dismissed !== text && (matches.length > 0 || (skills.length === 0 && query === ''));
  const at = Math.min(active, Math.max(0, matches.length - 1));
  const pick = (s: SkillView) => onPick(s, typed?.skills.includes(s) ? typed.details : '');
  const onKey = (e: ReactKeyboardEvent): boolean => {
    if (!open) return false;
    if (e.key === 'Escape') { e.preventDefault(); setDismissed(text); return true; }
    if (!matches.length) return false;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setChosen(true);
      setActive((at + (e.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length);
      return true;
    }
    if (e.key === 'Enter' && typed?.details && !shared && !chosen) return false;
    if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey) { e.preventDefault(); pick(matches[at]!); return true; }
    return false;
  };
  return {
    open, listId, matches, active: at, setActive, pick, show: () => setDismissed(null), onKey,
    field: open && matches.length
      ? { 'aria-autocomplete': 'list', 'aria-haspopup': 'listbox', 'aria-controls': listId, 'aria-activedescendant': `${listId}-${at}` }
      : {},
  };
}

export function SkillPicker({ picker, onManage }: { picker: SkillPickerState; onManage: () => void }) {
  const t = useT();
  const { listId, matches, active } = picker;
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => { listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' }); }, [active]);
  return (
    <div className="mb-1.5 overflow-hidden rounded-lg border border-border bg-elevated shadow-pop">
      {matches.length > 0 ? (
        <div ref={listRef} id={listId} role="listbox" aria-label={t('skill.pick')} className="max-h-56 overflow-y-auto p-1">
          {matches.map((s, i) => (
            <div
              key={s.id} id={`${listId}-${i}`} role="option" aria-selected={i === active}
              // The field keeps focus, so what is typed next is this run's details.
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => picker.pick(s)}
              onMouseMove={() => picker.setActive(i)}
              className={cn('cursor-pointer rounded-md px-2 py-1.5', i === active && 'bg-muted')}
            >
              <div className="truncate text-[13px] font-medium">{s.name}</div>
              <div className="truncate text-xs text-muted-foreground">
                {[s.description, s.mine ? '' : fill(t('skill.by'), { name: s.owner.name })].filter(Boolean).join(' · ') || s.instruction}
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="px-3 py-2.5">
          <p className="text-[13px] font-medium">{t('skill.none')}</p>
          <p className="mt-0.5 text-xs text-muted-foreground">{t('skill.noneHint')}</p>
        </div>
      )}
      <Link
        to="/automations?tab=skills" onClick={onManage}
        className="block border-t border-border px-3 py-1.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
      >
        {t('skill.manage')}
      </Link>
    </div>
  );
}
