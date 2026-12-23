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
import { NetworkIcon } from './shared';
import './planI18n';

export function warningText(w: ContentTextWarning, networkName: string, t: (k: string) => string): string {
  return fill(t(`content.warn.${w.kind}`), { text: w.text, length: w.length ?? '', limit: w.limit ?? '', network: networkName });
}

export function PartsEditor({ parts, onChange, editable, multi, network, warnings, autoFocus, minRows = 3, placeholder }: {
  parts: { body: string }[];
  onChange: (next: { body: string }[]) => void;
  editable: boolean;
  /** Parts can be added: a thread, a reply batch, or a post that becomes a thread with its second part. */
  multi: boolean;
  network: { kind: string; name: string; charLimit: number | null };
  warnings: ContentTextWarning[];
  /** Start with the cursor in the first part: writing a new publication. */
  autoFocus?: boolean;
  minRows?: number;
  placeholder?: string;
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
          <div key={i} className={cn('overflow-hidden rounded-lg border bg-card transition-colors duration-150 focus-within:border-primary/60 focus-within:ring-2 focus-within:ring-ring/25', over || mine.length ? 'border-warning/50' : 'border-border')}>
            <div className="flex items-center gap-2 border-b border-border px-3 py-1.5">
              {/* One part is the post: it needs no number. */}
              {parts.length > 1 && <span className="font-mono text-xs text-muted-foreground">{partLabel(i, parts.length, t)}</span>}
              {parts.length === 1 && <span className="inline-flex items-center gap-1 text-xs text-muted-foreground"><NetworkIcon kind={network.kind} size={12} /> {network.name}</span>}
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
              rows={Math.min(14, Math.max(i === 0 ? minRows : 3, p.body.split('\n').length + 1))}
              autoFocus={autoFocus && i === 0}
              placeholder={(i === 0 && placeholder) || t('content.item.partPlaceholder')}
              aria-label={fill(t('content.item.part'), { n })}
              className="rounded-none border-0 font-[inherit] leading-relaxed focus:ring-0 focus-visible:outline-none"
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
