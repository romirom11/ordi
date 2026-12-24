/**
 * The lines of a scope as a form: Enter goes on to the next line, and a list
 * pasted into one becomes one line per row. Used in the quote's form and in
 * the project's dialog; the caller keeps the draft and saves it.
 */
import { useEffect, useId, useRef } from 'react';
import { Plus, X } from 'lucide-react';
import { SCOPE_LINE_MAX, type ScopeInput } from '@ordi/shared';
import { useT } from '../../lib/i18n';
import { Button, Input } from '../ui';
import './i18n';

type Kind = 'included' | 'excluded';
export interface ScopeDraftLine { key: number; id?: string; kind: Kind; text: string }
export interface ScopeDraft { lines: ScopeDraftLine[]; revisions: string }

let keys = 0;
const line = (kind: Kind, text = '', id?: string): ScopeDraftLine => ({ key: ++keys, id, kind, text });

export function scopeDraft(scope?: { lines: { id?: string; kind: Kind; text: string }[]; revisions: number | null } | null): ScopeDraft {
  const lines = (scope?.lines ?? []).map((l) => line(l.kind, l.text, l.id));
  // A group with nothing in it still offers a line to write in.
  for (const kind of ['included', 'excluded'] as const) if (!lines.some((l) => l.kind === kind)) lines.push(line(kind));
  return { lines, revisions: scope?.revisions == null ? '' : String(scope.revisions) };
}

/** What is sent: in the order shown, included first, with no empty lines. */
export function scopeOf(draft: ScopeDraft): ScopeInput {
  const n = Number.parseInt(draft.revisions, 10);
  return {
    lines: (['included', 'excluded'] as const).flatMap((kind) => draft.lines.filter((l) => l.kind === kind && l.text.trim())
      .map((l) => ({ ...(l.id ? { id: l.id } : {}), kind, text: l.text.trim() }))),
    revisions: Number.isFinite(n) ? Math.min(99, Math.max(0, n)) : null,
  };
}
export const scopeIsEmpty = (s: ScopeInput): boolean => !s.lines.length && s.revisions === null;

export function ScopeEditor({ draft, onChange, autoFocus }: { draft: ScopeDraft; onChange: (draft: ScopeDraft) => void; autoFocus?: boolean }) {
  const t = useT();
  const uid = useId();
  const root = useRef<HTMLDivElement>(null);
  const focusKey = useRef<number | null>(null);
  useEffect(() => {
    if (focusKey.current === null) return;
    root.current?.querySelector<HTMLInputElement>(`[data-line="${focusKey.current}"]`)?.focus();
    focusKey.current = null;
  }, [draft.lines]);

  const setLines = (lines: ScopeDraftLine[]) => onChange({ ...draft, lines });
  /** Puts these texts after a line (or at the end of its group) and goes to the last of them. */
  const insert = (kind: Kind, texts: string[], after?: ScopeDraftLine, replace?: string) => {
    const added = texts.map((text) => line(kind, text));
    const lines = draft.lines.flatMap((l) => (l === after ? [replace === undefined ? l : { ...l, text: replace }, ...added] : [l]));
    if (!after) lines.push(...added);
    focusKey.current = added.at(-1)?.key ?? null;
    setLines(lines);
  };
  const remove = (gone: ScopeDraftLine) => {
    const rest = draft.lines.filter((l) => l !== gone);
    setLines(rest.some((l) => l.kind === gone.kind) ? rest : [...rest, line(gone.kind)]);
  };

  return (
    <div ref={root} className="space-y-4">
      {(['included', 'excluded'] as const).map((kind) => {
        const lines = draft.lines.filter((l) => l.kind === kind);
        return (
          <fieldset key={kind} className="min-w-0">
            <legend className="mb-1 text-xs font-medium text-muted-foreground">{t(`scope.${kind}`)}</legend>
            <div className="space-y-1.5">
              {lines.map((l, i) => (
                <div key={l.key} className="flex items-center gap-1">
                  <Input
                    data-line={l.key}
                    aria-label={`${t(`scope.${kind}`)} ${i + 1}`}
                    autoFocus={autoFocus && kind === 'included' && i === 0}
                    className="min-w-0 flex-1"
                    value={l.text}
                    maxLength={SCOPE_LINE_MAX}
                    placeholder={i === 0 ? t(`scope.${kind}Ph`) : undefined}
                    onChange={(e) => setLines(draft.lines.map((x) => (x === l ? { ...x, text: e.target.value } : x)))}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.metaKey || e.ctrlKey) return;
                      if (e.key === 'Enter') { e.preventDefault(); if (l.text.trim()) insert(kind, [''], l); }
                      if (e.key === 'Backspace' && !l.text && lines.length > 1) { e.preventDefault(); focusKey.current = (lines[i - 1] ?? lines[i + 1])!.key; remove(l); }
                    }}
                    onPaste={(e) => {
                      const rows = e.clipboardData.getData('text').split(/\r?\n/).map((r) => r.replace(/^\s*(?:[-–•*]|\d+[.)])\s+/, '').trim().slice(0, SCOPE_LINE_MAX)).filter(Boolean);
                      if (rows.length < 2) return;
                      e.preventDefault();
                      if (l.text.trim()) insert(kind, rows, l);
                      else insert(kind, rows.slice(1), l, rows[0]);
                    }}
                  />
                  <button
                    type="button" onClick={() => remove(l)} disabled={lines.length === 1 && !l.text}
                    aria-label={`${t(`scope.${kind}`)}: ${t('scope.removeLine').replace('{n}', String(i + 1))}`}
                    className="grid h-8 w-7 shrink-0 place-items-center rounded text-faint transition-colors hover:bg-muted hover:text-foreground disabled:invisible"
                  >
                    <X size={14} />
                  </button>
                </div>
              ))}
            </div>
            <Button type="button" variant="ghost" size="xs" className="mt-1 text-muted-foreground" onClick={() => insert(kind, [''])}><Plus size={12} /> {t('scope.addLine')}</Button>
          </fieldset>
        );
      })}
      <div className="flex items-center gap-3">
        <label htmlFor={`${uid}-revisions`} className="text-xs font-medium text-muted-foreground">{t('scope.revisions')}</label>
        <Input
          id={`${uid}-revisions`} type="number" min={0} max={99} step={1} className="w-32"
          value={draft.revisions} placeholder={t('scope.revisionsPh')} onChange={(e) => onChange({ ...draft, revisions: e.target.value })}
        />
      </div>
    </div>
  );
}
