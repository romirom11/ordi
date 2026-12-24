/** What was agreed, to read: on the project, on a quote and on the quote's public page. */
import { Check, X } from 'lucide-react';
import { useT } from '../../lib/i18n';
import { cn } from '../ui';
import './i18n';

export interface ScopeText { lines: { kind: 'included' | 'excluded'; text: string }[]; revisions: number | null }

export function ScopeLines({ scope, revisions = true, className }: { scope: ScopeText; /** false where the caller says how many are used. */ revisions?: boolean; className?: string }) {
  const t = useT();
  const groups = (['included', 'excluded'] as const).map((kind) => ({ kind, lines: scope.lines.filter((l) => l.kind === kind) })).filter((g) => g.lines.length);
  return (
    <div className={cn('space-y-4', className)}>
      {groups.length > 0 && (
        <div className={cn('grid gap-x-8 gap-y-4', groups.length > 1 && 'sm:grid-cols-2')}>
          {groups.map(({ kind, lines }) => (
            <div key={kind} className="min-w-0">
              <p className="mb-1.5 text-xs text-muted-foreground">{t(`scope.${kind}`)}</p>
              <ul className="space-y-1.5">
                {lines.map((l, i) => (
                  <li key={i} className="flex gap-2 leading-snug">
                    <span className={cn('mt-0.5 shrink-0', kind === 'included' ? 'text-success' : 'text-faint')} aria-hidden>{kind === 'included' ? <Check size={13} /> : <X size={13} />}</span>
                    <span className={cn('min-w-0 break-words', kind === 'excluded' && 'text-muted-foreground')}>{l.text}</span>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}
      {revisions && scope.revisions !== null && <p><span className="text-muted-foreground">{t('scope.revisions')}:</span> <span className="tabular-nums">{scope.revisions}</span></p>}
    </div>
  );
}
