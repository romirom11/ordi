/**
 * What ordi noticed (plan 2026-12-24-003): the cards of Inbox and of the
 * assistant's sidebar. The API writes every word on them, so a new kind of
 * suggestion needs nothing here: a card is its title, its reasons, a preview,
 * the action with its fields, and what the person may do with any of them.
 */
import { useEffect, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { BellOff, Check, ChevronDown, Copy, Lightbulb, MessageSquareText, MoreHorizontal, Undo2, X } from 'lucide-react';
import type { SuggestionActionView, SuggestionPreview, SuggestionSnooze, SuggestionView } from '@ordi/shared';
import { ApiError, api } from '../../lib/api';
import { extendDict, useT } from '../../lib/i18n';
import { Link, useNavigate } from '../../lib/router';
import { DateField } from '../DatePicker';
import { DropdownMenu, MenuItem, toast } from '../overlays';
import { Button, IconButton, Input, Spinner, Textarea, Tooltip, cn } from '../ui';
import { useAssistant } from '../assistant/AssistantContext';
import { draftBody, isOutdated, openDraft, unwritten } from './draft';
import { foldOf, withFolded, type Folded } from './folded';

extendDict({
  en: {
    'suggestion.section': 'ordi noticed',
    'suggestion.more': '{n} more',
    'suggestion.moreFirst': 'The first {shown} of {n}',
    'suggestion.editFirst': 'Edit first',
    'suggestion.save': 'Save',
    'suggestion.cancel': 'Cancel',
    'suggestion.later': 'Later',
    'suggestion.later.tomorrow': 'Tomorrow',
    'suggestion.later.in_3_days': 'In 3 days',
    'suggestion.later.next_week': 'Next week',
    'suggestion.notNeeded': 'Not needed',
    'suggestion.options': 'More options',
    'suggestion.discuss': 'Discuss with the assistant',
    'suggestion.kindOff': 'Don’t suggest this kind',
    'suggestion.failed': 'It did not work: {error}',
    'suggestion.changed': 'This has changed meanwhile. Check it and try again.',
    'suggestion.outdated': 'This changed while you were editing.',
    'suggestion.showCurrent': 'Show the current version',
    'suggestion.error': 'Could not do that',
    'suggestion.undo': 'Undo',
    'suggestion.open': 'Open',
    'suggestion.done': 'Done.',
    'suggestion.copy': 'Copy the text',
    'suggestion.copied': 'Text copied',
    'suggestion.fillIn': 'Write the part in brackets first.',
    'suggestion.running': 'Still working on it.',
    'suggestion.unknown': 'No answer came back. Check whether it was done.',
    'suggestion.gone': 'Already taken care of.',
    'suggestion.back.tomorrow': 'Comes back tomorrow.',
    'suggestion.back.in_3_days': 'Comes back in 3 days.',
    'suggestion.back.next_week': 'Comes back on Monday.',
    'suggestion.dismissed': 'Not needed.',
    'suggestion.kindIsOff': 'No more of these. Your profile has the switch.',
  },
  uk: {
    'suggestion.section': 'ordi помітив',
    'suggestion.more': 'Ще {n}',
    'suggestion.moreFirst': 'Перші {shown} з {n}',
    'suggestion.editFirst': 'Спершу змінити',
    'suggestion.save': 'Зберегти',
    'suggestion.cancel': 'Скасувати',
    'suggestion.later': 'Пізніше',
    'suggestion.later.tomorrow': 'Завтра',
    'suggestion.later.in_3_days': 'За 3 дні',
    'suggestion.later.next_week': 'Наступного тижня',
    'suggestion.notNeeded': 'Не потрібно',
    'suggestion.options': 'Інші дії',
    'suggestion.discuss': 'Обговорити з асистентом',
    'suggestion.kindOff': 'Не пропонувати таке',
    'suggestion.failed': 'Не вийшло: {error}',
    'suggestion.changed': 'Тим часом дані змінилися. Перевірте й спробуйте ще раз.',
    'suggestion.outdated': 'Поки ви редагували, це змінилося.',
    'suggestion.showCurrent': 'Показати поточну версію',
    'suggestion.error': 'Не вдалося виконати дію',
    'suggestion.undo': 'Повернути',
    'suggestion.open': 'Відкрити',
    'suggestion.done': 'Готово.',
    'suggestion.copy': 'Скопіювати текст',
    'suggestion.copied': 'Текст скопійовано',
    'suggestion.fillIn': 'Спершу допишіть те, що в дужках.',
    'suggestion.running': 'Ще виконується.',
    'suggestion.unknown': 'Відповідь не надійшла. Перевірте, чи це зроблено.',
    'suggestion.gone': 'Про це вже подбали.',
    'suggestion.back.tomorrow': 'Нагадаємо завтра.',
    'suggestion.back.in_3_days': 'Нагадаємо за 3 дні.',
    'suggestion.back.next_week': 'Нагадаємо в понеділок.',
    'suggestion.dismissed': 'Не потрібно.',
    'suggestion.kindIsOff': 'Такого більше не буде. Повернути можна у профілі.',
  },
});

const LATER: SuggestionSnooze[] = ['tomorrow', 'in_3_days', 'next_week'];
/** On screen this long, a suggestion is seen. */
const SEEN_MS = 1000;

/** The folded ones of a list, kept by whoever shows it so an emptied list still says what was done. */
export function useFolded() {
  const [folded, setFolded] = useState<Folded[]>([]);
  return {
    folded,
    fold: (f: Folded) => setFolded((l) => [...l.filter((x) => x.view.id !== f.view.id), f]),
    unfold: (id: string) => setFolded((l) => l.filter((x) => x.view.id !== id)),
  };
}
export type FoldedState = ReturnType<typeof useFolded>;

/** Tells the server which cards were on screen, together. */
function useSeen(rows: readonly SuggestionView[]) {
  const ref = useRef<HTMLUListElement>(null);
  const qc = useQueryClient();
  const unseen = rows.filter((v) => !v.seen && v.status === 'open').map((v) => v.id).join(' ');
  useEffect(() => {
    if (!unseen || !ref.current) return;
    const onScreen = new Set<string>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const report = () => {
      timer = undefined;
      if (!onScreen.size || document.visibilityState !== 'visible') return;
      api.post('/suggestions/seen', { ids: [...onScreen] }).then(() => {
        void qc.invalidateQueries({ queryKey: ['suggestions'] });
        void qc.invalidateQueries({ queryKey: ['inbox', 'count'] });
      }).catch(() => {});
    };
    const later = () => { timer ??= setTimeout(report, SEEN_MS); };
    const observer = new IntersectionObserver((entries) => {
      for (const e of entries) {
        const id = (e.target as HTMLElement).dataset.suggestion!;
        if (e.isIntersecting) onScreen.add(id); else onScreen.delete(id);
      }
      if (onScreen.size) later();
    }, { threshold: 0.6 });
    for (const id of unseen.split(' ')) {
      const el = ref.current.querySelector(`[data-suggestion="${id}"]`);
      if (el) observer.observe(el);
    }
    document.addEventListener('visibilitychange', later);
    return () => { clearTimeout(timer); observer.disconnect(); document.removeEventListener('visibilitychange', later); };
  }, [unseen, qc]);
  return ref;
}

export function SuggestionList({ items, state, today = false }: {
  items: readonly SuggestionView[];
  state: FoldedState;
  /** Today's: being on screen makes them seen, and their action is the filled button. Those under More are quieter. */
  today?: boolean;
}) {
  const ref = useSeen(today ? items : []);
  return (
    <ul ref={ref} className="divide-y divide-border rounded-lg border border-border bg-card">
      {withFolded(items, state.folded).map((r, i) => (
        <li key={r.view.id} data-suggestion={r.view.id}>
          {r.folded
            ? <FoldedRow folded={r.folded} onUndone={() => state.unfold(r.view.id)} />
            : <Card suggestion={r.view} quiet={!today} onFold={(f) => state.fold({ ...f, index: i })} />}
        </li>
      ))}
    </ul>
  );
}

const fill = (s: string, vars: Record<string, string>) => s.replace(/\{(\w+)\}/g, (_m, k: string) => vars[k] ?? '');

function Card({ suggestion: s, quiet, onFold }: { suggestion: SuggestionView; quiet: boolean; onFold: (f: Omit<Folded, 'index'>) => void }) {
  const t = useT();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const assistant = useAssistant();
  /** The action whose fields are open. */
  const [editing, setEditing] = useState<string | null>(null);
  const [running, setRunning] = useState<string | null>(null);

  const refresh = () => Promise.all([qc.invalidateQueries({ queryKey: ['suggestions'] }), qc.invalidateQueries({ queryKey: ['inbox'] })]);
  const onError = (e: unknown) => {
    void refresh();
    toast.error(e instanceof ApiError && e.status === 409 ? t('suggestion.changed') : e instanceof ApiError ? e.message : t('suggestion.error'));
  };
  const accept = useMutation({
    mutationFn: (body: { action: string; rev: string; edits?: Record<string, string> }) => api.post<SuggestionView>(`/suggestions/${s.id}/accept`, body),
    onMutate: ({ action }) => setRunning(action),
    onSuccess: (view) => {
      const as = foldOf(view);
      if (as) onFold({ as, view }); else setEditing(null);
      // It may have made or changed anything the app is showing.
      void qc.invalidateQueries();
    },
    onError,
    onSettled: () => setRunning(null),
  });
  const save = useMutation({
    mutationFn: (body: { action: string; rev: string; edits: Record<string, string> }) => api.patch<SuggestionView>(`/suggestions/${s.id}`, body),
    onSuccess: async () => { await refresh(); setEditing(null); },
    onError,
  });
  const later = useMutation({
    mutationFn: (until: SuggestionSnooze) => api.post<SuggestionView>(`/suggestions/${s.id}/snooze`, { until }),
    onSuccess: (view, until) => { onFold(view.status === 'resolved' ? { as: 'gone', view } : { as: 'snoozed', view, until }); void refresh(); },
    onError,
  });
  const dismiss = useMutation({
    mutationFn: () => api.post<SuggestionView>(`/suggestions/${s.id}/dismiss`, {}),
    onSuccess: (view) => { onFold({ as: view.status === 'resolved' ? 'gone' : 'dismissed', view }); void refresh(); },
    onError,
  });
  const kindOff = useMutation({
    mutationFn: () => api.patch('/suggestions/settings', { kinds: { [s.kind]: false } }),
    onSuccess: () => { onFold({ as: 'kind_off', view: s }); void refresh(); },
    onError,
  });
  const busy = accept.isPending || save.isPending || later.isPending || dismiss.isPending || kindOff.isPending;
  const open = s.actions.find((a) => a.id === editing) ?? null;
  const press = (a: SuggestionActionView) => {
    if (a.href) navigate(a.href);
    else if (a.editFirst) setEditing(a.id);
    else accept.mutate({ action: a.id, rev: a.rev ?? '' });
  };

  return (
    <article aria-label={s.title} className="relative flex min-w-0 items-start gap-3 px-3 py-3 text-[13px]">
      <Lightbulb size={15} className="mt-0.5 shrink-0 text-primary" aria-hidden />
      <div className="min-w-0 flex-1">
        {/* Only the title gives way to the x: the buttons need the whole width. */}
        <div className="pr-7"><Link to={s.href} className="break-words font-medium hover:underline">{s.title}</Link></div>
        {s.reasons.map((r, i) => (
          <p key={i} className="mt-0.5 break-words text-muted-foreground">
            {r.href && r.href !== s.href ? <Link to={r.href} className="hover:text-foreground hover:underline">{r.text}</Link> : r.text}
          </p>
        ))}
        {!open && s.actions.map((a) => (a.preview ? <Preview key={a.id} preview={a.preview} /> : null))}
        {s.error && <p role="alert" className="mt-1.5 break-words text-destructive">{fill(t('suggestion.failed'), { error: s.error })}</p>}

        {open ? (
          <Fields
            action={open}
            running={running === open.id}
            saving={save.isPending}
            onRun={(body) => accept.mutate(body)}
            onSave={(body) => save.mutate(body)}
            onCancel={() => setEditing(null)}
          />
        ) : (
          <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
            {s.actions.map((a, i) => (
              <Button key={a.id} size="sm" variant={i === 0 && !quiet ? 'default' : 'outline'} disabled={busy} onClick={() => press(a)}>
                {running === a.id && <Spinner className="h-3 w-3" />} {a.label}
              </Button>
            ))}
            {s.actions.filter((a) => a.fields.length > 0 && !a.editFirst).slice(0, 1).map((a) => (
              <Button key={a.id} size="sm" variant="ghost" disabled={busy} onClick={() => setEditing(a.id)}>{t('suggestion.editFirst')}</Button>
            ))}
            {/* Together, so the menu never wraps onto a row of its own. */}
            <span className="flex items-center gap-1.5">
              <DropdownMenu disabled={busy} trigger={<Button size="sm" variant="ghost" disabled={busy}>{t('suggestion.later')} <ChevronDown size={12} aria-hidden /></Button>}>
                {LATER.map((until) => <MenuItem key={until} onSelect={() => later.mutate(until)}>{t(`suggestion.later.${until}`)}</MenuItem>)}
              </DropdownMenu>
              <DropdownMenu disabled={busy} align="end" trigger={<IconButton aria-label={t('suggestion.options')} disabled={busy}><MoreHorizontal size={15} /></IconButton>}>
                {assistant?.discuss && (
                  <MenuItem icon={<MessageSquareText size={14} />} onSelect={() => assistant.discuss!({ entityType: 'suggestion', entityId: s.id, label: s.title })}>
                    {t('suggestion.discuss')}
                  </MenuItem>
                )}
                <MenuItem icon={<BellOff size={14} />} onSelect={() => kindOff.mutate()}>{t('suggestion.kindOff')}</MenuItem>
              </DropdownMenu>
            </span>
          </div>
        )}
      </div>
      <div className="absolute right-2 top-2">
        <Tooltip label={t('suggestion.notNeeded')}>
          <IconButton aria-label={t('suggestion.notNeeded')} disabled={busy} onClick={() => dismiss.mutate()} className="text-faint">
            <X size={14} aria-hidden />
          </IconButton>
        </Tooltip>
      </div>
    </article>
  );
}

type DraftBody = ReturnType<typeof draftBody>;

function Fields({ action, running, saving, onRun, onSave, onCancel }: {
  /** As it is now; the form keeps what it opened on. */
  action: SuggestionActionView; running: boolean; saving: boolean;
  onRun: (body: DraftBody) => void; onSave: (body: DraftBody) => void; onCancel: () => void;
}) {
  const t = useT();
  const valuesOf = (a: SuggestionActionView) => Object.fromEntries(a.fields.map((f) => [f.key, f.value]));
  const [draft, setDraft] = useState(() => openDraft(action));
  const [values, setValues] = useState(() => valuesOf(action));
  const set = (key: string, value: string) => setValues((v) => ({ ...v, [key]: value }));
  const body = draftBody(draft, values);
  const form = useRef<HTMLFormElement>(null);
  const [nudged, setNudged] = useState(false);
  const hole = unwritten(draft, values);
  /** Puts the cursor over the line to write, so typing replaces it. */
  const toHole = (at: typeof hole) => {
    const box = at && form.current?.querySelector<HTMLTextAreaElement>(`[name="${at.key}"]`);
    if (!box) return;
    box.focus({ preventScroll: true });
    box.setSelectionRange(at.from, at.to);
  };
  // Once, as the form opens: after that the cursor is the person's.
  useEffect(() => toHole(hole), []); // eslint-disable-line react-hooks/exhaustive-deps
  const send = () => {
    if (missing || busy) return;
    if (hole) { setNudged(true); toHole(hole); return; }
    // Within the click, or the browser refuses it. The line that stays after has a button to copy again.
    const text = action.copyField ? values[action.copyField] : undefined;
    if (text) navigator.clipboard?.writeText(text).then(() => toast(t('suggestion.copied'))).catch(() => {});
    onRun(body);
  };
  const missing = draft.fields.some((f) => !f.optional && !values[f.key]!.trim());
  const busy = running || saving;
  const outdated = !busy && isOutdated(draft, action);
  return (
    <form ref={form} className="mt-2.5 max-w-xl space-y-2.5" onSubmit={(e) => { e.preventDefault(); send(); }}>
      {draft.fields.map((f, i) => {
        const label = <span className="mb-1 block text-xs font-medium text-muted-foreground">{f.label}</span>;
        if (f.kind === 'date') {
          return <div key={f.key}>{label}<DateField value={values[f.key] || null} onChange={(v) => set(f.key, v ?? '')} disabled={busy} aria-label={f.label} /></div>;
        }
        return (
          <label key={f.key} className="block">
            {label}
            {f.kind === 'long_text'
              ? <Textarea name={f.key} rows={8} autoFocus={i === 0} value={values[f.key]} disabled={busy} onChange={(e) => set(f.key, e.target.value)} />
              : <Input autoFocus={i === 0} value={values[f.key]} maxLength={500} disabled={busy} onChange={(e) => set(f.key, e.target.value)} />}
          </label>
        );
      })}
      {nudged && hole && <p role="alert" className="text-warning">{t('suggestion.fillIn')}</p>}
      {outdated && (
        <p role="status" className="flex flex-wrap items-center gap-x-2 text-warning">
          {t('suggestion.outdated')}
          <button type="button" className="font-medium underline" onClick={() => { setDraft(openDraft(action)); setValues(valuesOf(action)); }}>{t('suggestion.showCurrent')}</button>
        </p>
      )}
      <div className="flex flex-wrap items-center gap-1.5">
        <Button type="submit" size="sm" disabled={busy || missing}>{running && <Spinner className="h-3 w-3" />} {action.submitLabel ?? action.label}</Button>
        {Object.keys(body.edits).length > 0 && (
          <Button type="button" size="sm" variant="outline" disabled={busy || missing} onClick={() => onSave(body)}>{saving && <Spinner className="h-3 w-3" />} {t('suggestion.save')}</Button>
        )}
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onCancel}>{t('suggestion.cancel')}</Button>
      </div>
    </form>
  );
}

function Preview({ preview: p }: { preview: SuggestionPreview }) {
  if (p.kind === 'text') {
    return <p className="mt-2 max-h-40 max-w-xl overflow-y-auto whitespace-pre-wrap break-words rounded-md bg-muted/60 px-2.5 py-2">{p.text}</p>;
  }
  return (
    <div className="mt-2 max-w-xl rounded-md bg-muted/60 px-2.5 py-1.5">
      <ul className="max-h-40 overflow-y-auto">
        {p.lines.map((l, i) => (
          <li key={i} className="flex items-baseline gap-3 py-0.5">
            <span className="min-w-0 flex-1 break-words">{l.label}{l.detail && <span className="text-muted-foreground"> · {l.detail}</span>}</span>
            {l.value && <span className="shrink-0 tabular-nums">{l.value}</span>}
          </li>
        ))}
      </ul>
      {p.total && (
        <p className="mt-1 flex items-baseline gap-3 border-t border-border pt-1 font-medium">
          <span className="min-w-0 flex-1">{p.total.label}</span><span className="shrink-0 tabular-nums">{p.total.value}</span>
        </p>
      )}
    </div>
  );
}

/** One line on what became of it, and the way back where there is one. */
function FoldedRow({ folded: f, onUndone }: { folded: Folded; onUndone: () => void }) {
  const t = useT();
  const qc = useQueryClient();
  const undo = useMutation({
    mutationFn: (): Promise<unknown> => (f.as === 'kind_off'
      ? api.patch('/suggestions/settings', { kinds: { [f.view.kind]: true } })
      : api.post(`/suggestions/${f.view.id}/reopen`, {})),
    // Read again first, so the card is there to take the line's place.
    onSuccess: async () => {
      await Promise.all([qc.invalidateQueries({ queryKey: ['suggestions'] }), qc.invalidateQueries({ queryKey: ['inbox'] })]);
      onUndone();
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : t('suggestion.error')),
  });
  const outcome = f.as === 'accepted' ? f.view.outcome : null;
  const said = f.as === 'accepted'
    ? (outcome?.state === 'unknown' ? t('suggestion.unknown') : outcome?.state === 'running' ? t('suggestion.running') : outcome?.text ?? t('suggestion.done'))
    : t(f.as === 'snoozed' ? `suggestion.back.${f.until}` : f.as === 'dismissed' ? 'suggestion.dismissed' : f.as === 'kind_off' ? 'suggestion.kindIsOff' : 'suggestion.gone');
  const link = f.as === 'accepted' ? outcome?.href ?? f.view.href : f.as === 'gone' ? f.view.href : null;
  const copy = async (text: string) => {
    try { await navigator.clipboard.writeText(text); toast(t('suggestion.copied')); } catch { toast.error(t('suggestion.error')); }
  };
  const canUndo = f.as === 'snoozed' || f.as === 'dismissed' || f.as === 'kind_off';
  return (
    <div className="flex min-w-0 items-center gap-3 px-3 py-2 text-[13px] text-muted-foreground">
      <Check size={15} className={cn('shrink-0', f.as === 'accepted' && outcome?.state === 'done' ? 'text-success' : 'text-faint')} aria-hidden />
      {/* Where the row is narrow, the text to copy goes under what was done rather than over it. */}
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1.5">
        <p role="status" className={cn('min-w-0 flex-1 truncate', outcome?.copy && 'basis-48')}>
          <span className="text-foreground">{said}</span> <span className="text-faint">{f.view.title}</span>
        </p>
        {outcome?.copy && (
          <Button size="xs" variant="outline" onClick={() => void copy(outcome.copy!)}><Copy size={12} aria-hidden /> {t('suggestion.copy')}</Button>
        )}
        {link && <Link to={link} className="shrink-0 font-medium text-primary hover:underline">{t('suggestion.open')}</Link>}
      </div>
      {canUndo && (
        <Button size="xs" variant="ghost" disabled={undo.isPending} onClick={() => undo.mutate()}>
          {undo.isPending ? <Spinner className="h-3 w-3" /> : <Undo2 size={12} aria-hidden />} {t('suggestion.undo')}
        </Button>
      )}
    </div>
  );
}
