/** A text's changes part by part: added words marked, removed ones struck through. */
import { useMemo } from 'react';
import { useT } from '../../lib/i18n';
import { cn } from '../ui';
import { partLabel } from './itemBits';
import { diffParts } from './textDiff';
import './planI18n';

export function PartDiff({ before, after }: { before: ReadonlyArray<{ body: string }> | null; after: ReadonlyArray<{ body: string }> }) {
  const t = useT();
  const diff = useMemo(() => diffParts(before ?? [], after), [before, after]);
  return (
    <>
      {diff.map((d) => (
        <div key={d.index}>
          {(diff.length > 1 || (before && d.status !== 'changed')) && (
            <div className="mb-0.5 flex items-center gap-2 font-mono text-[11px] text-muted-foreground">
              {partLabel(d.index, diff.length, t)}
              {before && d.status !== 'changed' && <span className="font-sans text-faint">{t(`content.history.${d.status}`)}</span>}
            </div>
          )}
          <p className="whitespace-pre-wrap break-words text-[13px] leading-relaxed">
            {d.pieces.map((p, k) => (
              <span
                key={k}
                className={cn(
                  before && p.op === 'added' && 'rounded-sm bg-success/15 text-success',
                  before && p.op === 'removed' && 'rounded-sm bg-destructive/10 text-destructive line-through',
                )}
              >{p.text}</span>
            ))}
          </p>
        </div>
      ))}
    </>
  );
}
