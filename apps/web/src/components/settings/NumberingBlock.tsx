import { useEffect, useId, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { formatDocumentNumber, numberPatternProblem, type NumberedDocument, type NumberReset } from '@ordi/shared';
import { api, ApiError } from '../../lib/api';
import { extendDict, useT } from '../../lib/i18n';
import { Button, Input, Skeleton, Spinner, Switch } from '../ui';
import { toast } from '../overlays';

extendDict({
  en: {
    'numbering.title': 'Document numbers',
    'numbering.hint': 'Type the number as you want it, with {seq:4} where the count goes (4 is how many digits) and {YYYY}, {YY} or {MM} for the date. Documents you already have keep their numbers.',
    'numbering.invoice': 'Invoices',
    'numbering.quote': 'Quotes',
    'numbering.change_order': 'Change orders',
    'numbering.format': 'Format',
    'numbering.nextValue': 'Next count',
    'numbering.yearly': 'Start over every year',
    'numbering.next': 'Next number:',
    'numbering.no_seq': 'Add {seq:4} where the count goes.',
    'numbering.unknown_token': 'Only {YYYY}, {YY}, {MM} and {seq:1} to {seq:9} are filled in.',
    'numbering.no_year': 'A count that starts over every year needs {YYYY} or {YY}, or next year repeats the numbers.',
    'numbering.too_long': 'The format is longer than 40 characters.',
    'numbering.bad_character': 'Quotes and backslashes do not work in a number.',
  },
  uk: {
    'numbering.title': 'Номери документів',
    'numbering.hint': 'Напишіть номер так, як він має виглядати: {seq:4} на місці лічильника (4 – скільки цифр), {YYYY}, {YY} або {MM} для дати. Наявні документи зберігають свої номери.',
    'numbering.invoice': 'Рахунки',
    'numbering.quote': 'Пропозиції',
    'numbering.change_order': 'Зміни до проєктів',
    'numbering.format': 'Формат',
    'numbering.nextValue': 'Наступний №',
    'numbering.yearly': 'Починати спочатку щороку',
    'numbering.next': 'Наступний номер:',
    'numbering.no_seq': 'Додайте {seq:4} на місці лічильника.',
    'numbering.unknown_token': 'Заповнюються лише {YYYY}, {YY}, {MM} і від {seq:1} до {seq:9}.',
    'numbering.no_year': 'Якщо лічильник щороку починається спочатку, у форматі має бути {YYYY} або {YY}, інакше номери повторяться.',
    'numbering.too_long': 'Формат довший за 40 символів.',
    'numbering.bad_character': 'Лапки та зворотні скісні риски в номері не працюють.',
  },
});

interface Sequence { docType: NumberedDocument; pattern: string; resetPeriod: NumberReset; nextValue: number; nextNumber: string }
const KEY = ['numberSequences'];

/** Settings → Finance: how invoices and quotes are numbered. */
export function NumberingBlock() {
  const t = useT();
  const q = useQuery({ queryKey: KEY, queryFn: () => api.get<{ data: Sequence[] }>('/number-sequences') });
  return (
    <div>
      <div className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-faint">{t('numbering.title')}</div>
      <p className="mb-3 text-xs text-muted-foreground">{t('numbering.hint')}</p>
      {q.isLoading ? <Skeleton className="h-40 w-full" /> : (
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
          {(q.data?.data ?? []).map((s) => <SequenceCard key={s.docType} seq={s} />)}
        </div>
      )}
    </div>
  );
}

function SequenceCard({ seq }: { seq: Sequence }) {
  const t = useT();
  const qc = useQueryClient();
  const uid = useId();
  const [pattern, setPattern] = useState(seq.pattern);
  const [reset, setReset] = useState<NumberReset>(seq.resetPeriod);
  /** Null until it is typed: saving then lets the count go on from where it is, also when it moved meanwhile. */
  const [nextValue, setNextValue] = useState<string | null>(null);
  useEffect(() => { setPattern(seq.pattern); setReset(seq.resetPeriod); setNextValue(null); }, [seq]);

  const count = nextValue === null ? seq.nextValue : Number(nextValue);
  const problem = numberPatternProblem(pattern, reset);
  const valid = !problem && Number.isInteger(count) && count >= 1;
  const dirty = pattern.trim() !== seq.pattern || reset !== seq.resetPeriod || (nextValue !== null && count !== seq.nextValue);

  const save = useMutation({
    mutationFn: () => api.patch<{ data: Sequence[] }>('/number-sequences', {
      docType: seq.docType, pattern: pattern.trim(), resetPeriod: reset, ...(nextValue !== null ? { nextValue: count } : {}),
    }),
    onSuccess: (res) => { qc.setQueryData(KEY, res); toast(t('common.saved')); },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : t('common.saveFailed')),
  });

  return (
    <form className="space-y-3 rounded-lg border border-border bg-card p-4" onSubmit={(e) => { e.preventDefault(); if (dirty && valid) save.mutate(); }}>
      <div className="text-[13px] font-medium">{t(`numbering.${seq.docType}`)}</div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_7rem]">
        <div className="space-y-1">
          <label htmlFor={`${uid}-pattern`} className="text-xs font-medium text-muted-foreground">{t('numbering.format')}</label>
          <Input id={`${uid}-pattern`} value={pattern} onChange={(e) => setPattern(e.target.value)} aria-invalid={!!problem || undefined} aria-describedby={`${uid}-note`} className="font-mono text-xs" />
        </div>
        <div className="space-y-1">
          <label htmlFor={`${uid}-next`} className="text-xs font-medium text-muted-foreground">{t('numbering.nextValue')}</label>
          <Input id={`${uid}-next`} type="number" min={1} step={1} value={nextValue ?? String(seq.nextValue)} onChange={(e) => setNextValue(e.target.value)} />
        </div>
      </div>
      <div className="flex items-center justify-between gap-3 text-[13px]">
        <span>{t('numbering.yearly')}</span>
        <Switch checked={reset === 'year'} onChange={(on) => setReset(on ? 'year' : 'none')} label={t('numbering.yearly')} />
      </div>
      <div className="flex min-h-8 flex-wrap items-center justify-between gap-3">
        <p id={`${uid}-note`} className={problem ? 'text-xs text-destructive' : 'min-w-0 truncate text-xs text-muted-foreground'}>
          {problem ? t(`numbering.${problem}`) : <>{t('numbering.next')} <span className="font-mono text-foreground">{valid ? formatDocumentNumber(pattern, count, new Date().toISOString().slice(0, 10)) : '–'}</span></>}
        </p>
        {dirty && <Button type="submit" size="sm" disabled={!valid || save.isPending} className="shrink-0">{save.isPending && <Spinner />} {t('common.save')}</Button>}
      </div>
    </form>
  );
}
