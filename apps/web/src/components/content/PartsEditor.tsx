/**
 * The text of a publication, one block per part (plan 2026-11-30-001, R12):
 * a post has one, a thread or a reply batch several, added, removed and
 * reordered here. Each part counts its characters against the network's
 * limit the way the API does (Unicode code points), and the shared text
 * checks (KD9) show under the part they are about while the person types.
 */
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react';
import { contentTextLength, type ContentTextWarning } from '@ordi/shared';
import { useT } from '../../lib/i18n';
import { Button, IconButton, Textarea, cn } from '../ui';
import { fill } from './i18n';
import { partLabel } from './itemBits';
import './planI18n';

export function warningText(w: ContentTextWarning, networkName: string, t: (k: string) => string): string {
  return fill(t(`content.warn.${w.kind}`), { text: w.text, length: w.length ?? '', limit: w.limit ?? '', network: networkName });
}

export function PartsEditor({ parts, onChange, editable, multi, network, warnings }: {
  parts: { body: string }[];
  onChange: (next: { body: string }[]) => void;
  editable: boolean;
  /** A thread or a reply batch: parts can be added. */
  multi: boolean;
  network: { name: string; charLimit: number | null };
  warnings: ContentTextWarning[];
}) {
  const t = useT();
  const set = (i: number, body: string) => onChange(parts.map((p, j) => (j === i ? { body } : p)));
  const move = (i: number, dir: -1 | 1) => {
    const next = [...parts];
    const [p] = next.splice(i, 1);
    next.splice(i + dir, 0, p!);
    onChange(next);
  };
  const remove = (i: number) => onChange(parts.filter((_, j) => j !== i));

  return (
    <div className="space-y-3">
      {parts.map((p, i) => {
        const length = contentTextLength(p.body);
        const over = network.charLimit !== null && length > network.charLimit;
        const mine = warnings.filter((w) => w.part === i && w.kind !== 'too_long');
        const n = i + 1;
        return (
          <div key={i} className={cn('rounded-lg border bg-card', over || mine.length ? 'border-warning/50' : 'border-border')}>
            <div className="flex items-center gap-2 border-b border-border px-3 py-1.5">
              <span className="font-mono text-xs text-muted-foreground">{partLabel(i, parts.length, t)}</span>
              <span
                className={cn('ml-auto font-mono text-[11px] tabular-nums', over ? 'font-semibold text-destructive' : 'text-faint')}
                aria-live="polite"
                data-testid={`part-counter-${i}`}
              >
                {network.charLimit !== null ? `${length} / ${network.charLimit}` : fill(t('content.item.chars'), { n: length })}
              </span>
              {editable && parts.length > 1 && (
                <span className="flex items-center gap-0.5">
                  <IconButton size="sm" type="button" disabled={i === 0} onClick={() => move(i, -1)} aria-label={fill(t('content.item.moveUp'), { n })}><ArrowUp size={13} /></IconButton>
                  <IconButton size="sm" type="button" disabled={i === parts.length - 1} onClick={() => move(i, 1)} aria-label={fill(t('content.item.moveDown'), { n })}><ArrowDown size={13} /></IconButton>
                  <IconButton size="sm" type="button" onClick={() => remove(i)} aria-label={fill(t('content.item.removePart'), { n })}><Trash2 size={13} /></IconButton>
                </span>
              )}
            </div>
            <Textarea
              value={p.body}
              onChange={(e) => set(i, e.target.value)}
              readOnly={!editable}
              rows={Math.min(14, Math.max(3, p.body.split('\n').length + 1))}
              placeholder={t('content.item.partPlaceholder')}
              aria-label={fill(t('content.item.part'), { n })}
              className="rounded-none border-0 font-[inherit] leading-relaxed focus:ring-0"
              maxLength={20000}
            />
            {(over || mine.length > 0) && (
              <ul className="space-y-0.5 border-t border-warning/30 bg-warning/5 px-3 py-1.5 text-xs text-warning" role="list">
                {warnings.filter((w) => w.part === i).map((w, k) => <li key={k}>{warningText(w, network.name, t)}</li>)}
              </ul>
            )}
          </div>
        );
      })}
      {editable && multi && (
        <Button type="button" size="xs" variant="outline" onClick={() => onChange([...parts, { body: '' }])}>
          <Plus size={12} /> {t('content.item.addPart')}
        </Button>
      )}
    </div>
  );
}
