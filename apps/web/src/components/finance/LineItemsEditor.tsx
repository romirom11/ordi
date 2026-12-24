/** The lines of an invoice or quote – description, quantity, unit price – as every finance form edits them. */
import { useId } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { Button, Input, Textarea, cn } from '../ui';
import { useT } from '../../lib/i18n';
import type { FormLine } from './documentItems';

export const emptyLine: FormLine = { description: '', quantity: '1', unitPrice: '', taxRateId: null };

export function LineItemsEditor({ items, onChange, editable = true, lockedNote, multiline }: {
  /** `lockedNote` says why the lines cannot be edited. `multiline`: a description is more than a name. */
  items: FormLine[]; onChange: (items: FormLine[]) => void; editable?: boolean; lockedNote?: string; multiline?: boolean;
}) {
  const t = useT();
  const uid = useId();
  const fid = (name: string) => `${uid}-${name}`;
  const setItem = (idx: number, patch: Partial<FormLine>) => onChange(items.map((it, i) => (i === idx ? { ...it, ...patch } : it)));
  return (
    <fieldset className="min-w-0 space-y-2">
      <legend className="sr-only">{t('finance.lineItems', 'Line items')}</legend>
      {!editable && lockedNote && <p className="text-xs text-muted-foreground">{lockedNote}</p>}
      {/* Column headings stay on screen once the fields hold values (a
        * placeholder does not). On a narrow dialog each line stacks and the
        * headings move onto the fields themselves. */}
      <div aria-hidden className="hidden grid-cols-[minmax(0,1fr)_4.5rem_6.5rem_1.75rem] gap-2 text-[11px] font-medium text-muted-foreground sm:grid">
        <span>{t('public.description')}</span>
        <span>{t('public.qty')}</span>
        <span>{t('finance.unitPrice')}</span>
        <span />
      </div>
      {items.map((it, i) => {
        const n = i + 1;
        const lineSuffix = <span className="sr-only">, {t('finance.lineN', 'line {n}').replace('{n}', String(n))}</span>;
        const labelClass = 'text-[11px] font-medium text-muted-foreground sm:sr-only';
        return (
          <div key={i} className={cn('grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_1.75rem] items-end gap-2 sm:grid-cols-[minmax(0,1fr)_4.5rem_6.5rem_1.75rem]', multiline && 'sm:items-start')}>
            <div className="col-span-3 min-w-0 space-y-0.5 sm:col-span-1">
              <label htmlFor={fid(`line${n}-description`)} className={labelClass}>{t('public.description')}{lineSuffix}</label>
              {multiline
                ? <Textarea id={fid(`line${n}-description`)} name={`items.${i}.description`} required rows={4} className="w-full" value={it.description} onChange={(e) => setItem(i, { description: e.target.value })} disabled={!editable} />
                : <Input id={fid(`line${n}-description`)} name={`items.${i}.description`} required placeholder={t('public.description')} value={it.description} onChange={(e) => setItem(i, { description: e.target.value })} disabled={!editable} />}
            </div>
            <div className="min-w-0 space-y-0.5">
              <label htmlFor={fid(`line${n}-quantity`)} className={labelClass}>{t('public.qty')}{lineSuffix}</label>
              <Input id={fid(`line${n}-quantity`)} name={`items.${i}.quantity`} type="number" min={0} step="0.01" placeholder={t('public.qty')} value={it.quantity} onChange={(e) => setItem(i, { quantity: e.target.value })} disabled={!editable} />
            </div>
            <div className="min-w-0 space-y-0.5">
              <label htmlFor={fid(`line${n}-unitPrice`)} className={labelClass}>{t('finance.unitPrice')}{lineSuffix}</label>
              <Input id={fid(`line${n}-unitPrice`)} name={`items.${i}.unitPrice`} type="number" min={0} step="0.01" placeholder={t('public.price')} value={it.unitPrice} onChange={(e) => setItem(i, { unitPrice: e.target.value })} disabled={!editable} />
            </div>
            {editable ? (
              <button type="button" className="grid h-8 w-7 place-items-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-destructive disabled:opacity-40" onClick={() => onChange(items.filter((_, j) => j !== i))} disabled={items.length === 1} aria-label={t('finance.deleteLineN', 'Delete line {n}').replace('{n}', String(n))}>
                <Trash2 size={14} />
              </button>
            ) : <span />}
          </div>
        );
      })}
      {editable && (
        <Button type="button" variant="outline" size="sm" onClick={() => onChange([...items, { ...emptyLine }])}><Plus size={13} /> {t('finance.addLine')}</Button>
      )}
    </fieldset>
  );
}
