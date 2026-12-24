/**
 * The period finance figures are for: a preset, or two dates of one's own.
 * Kept per view, so the dashboard opens on the period it was left on.
 */
import { DateField } from '../DatePicker';
import { Select } from '../ui';
import { extendDict, useT } from '../../lib/i18n';
import { toDayValue } from '../../lib/dates';
import { usePersistedState } from '../../lib/prefs';

extendDict({
  en: {
    'finance.period.label': 'Period',
    'finance.period.month': 'This month',
    'finance.period.lastMonth': 'Last month',
    'finance.period.quarter': 'This quarter',
    'finance.period.lastQuarter': 'Last quarter',
    'finance.period.last12': 'Last 12 months',
    'finance.period.year': 'This year',
    'finance.period.lastYear': 'Last year',
    'finance.period.all': 'All time',
    'finance.period.custom': 'Custom dates',
    'finance.period.from': 'From',
    'finance.period.to': 'To',
  },
  uk: {
    'finance.period.label': 'Період',
    'finance.period.month': 'Цей місяць',
    'finance.period.lastMonth': 'Минулий місяць',
    'finance.period.quarter': 'Цей квартал',
    'finance.period.lastQuarter': 'Минулий квартал',
    'finance.period.last12': 'Останні 12 місяців',
    'finance.period.year': 'Цей рік',
    'finance.period.lastYear': 'Минулий рік',
    'finance.period.all': 'Весь час',
    'finance.period.custom': 'Свої дати',
    'finance.period.from': 'Від',
    'finance.period.to': 'До',
  },
});

const PRESETS = ['month', 'lastMonth', 'quarter', 'lastQuarter', 'last12', 'year', 'lastYear', 'all', 'custom'] as const;
export type PeriodPreset = (typeof PRESETS)[number];
export interface PeriodRange { from: string; to: string }
export interface FinancePeriod extends PeriodRange { preset: PeriodPreset }

/** First and last day of a preset, both included. "All time" is a range too: without one the API answers for this year. */
export function presetRange(preset: Exclude<PeriodPreset, 'custom'>, now = new Date()): PeriodRange {
  const [y, m] = [now.getFullYear(), now.getMonth()];
  const months = (first: number, count: number): PeriodRange => ({ from: toDayValue(new Date(y, first, 1)), to: toDayValue(new Date(y, first + count, 0)) });
  const quarter = Math.floor(m / 3) * 3;
  switch (preset) {
    case 'month': return months(m, 1);
    case 'lastMonth': return months(m - 1, 1);
    case 'quarter': return months(quarter, 3);
    case 'lastQuarter': return months(quarter - 3, 3);
    case 'last12': return months(m - 11, 12);
    case 'year': return months(0, 12);
    case 'lastYear': return months(-12, 12);
    case 'all': return { from: '1970-01-01', to: '9999-12-31' };
  }
}

export const isDay = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);

export function useFinancePeriod(key: string, fallback: Exclude<PeriodPreset, 'custom'> = 'year'): [FinancePeriod, (p: FinancePeriod) => void] {
  const [stored, setStored] = usePersistedState<{ preset: PeriodPreset; from?: string; to?: string }>(key, { preset: fallback }, (raw) => {
    const r = (raw ?? {}) as { preset?: PeriodPreset; from?: unknown; to?: unknown };
    if (r.preset === 'custom' && isDay(r.from) && isDay(r.to)) return { preset: 'custom', from: r.from, to: r.to };
    return { preset: r.preset && r.preset !== 'custom' && PRESETS.includes(r.preset) ? r.preset : fallback };
  });
  const period: FinancePeriod = stored.preset === 'custom'
    ? { preset: 'custom', from: stored.from!, to: stored.to! }
    : { preset: stored.preset, ...presetRange(stored.preset) };
  // A preset is stored by name: "this month" left open over New Year means January.
  return [period, (p) => setStored(p.preset === 'custom' ? p : { preset: p.preset })];
}

export function PeriodPicker({ value, onChange }: { value: FinancePeriod; onChange: (p: FinancePeriod) => void }) {
  const t = useT();
  const pick = (preset: PeriodPreset) => {
    if (preset !== 'custom') return onChange({ preset, ...presetRange(preset) });
    // Start from the dates on screen; "all time" has none worth showing.
    onChange({ preset, ...(value.preset === 'all' ? presetRange('year') : { from: value.from, to: value.to }) });
  };
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Select aria-label={t('finance.period.label')} value={value.preset} onChange={(e) => pick(e.target.value as PeriodPreset)} className="w-44">
        {PRESETS.map((p) => <option key={p} value={p}>{t(`finance.period.${p}`)}</option>)}
      </Select>
      {value.preset === 'custom' && (
        <>
          <div className="w-36 shrink-0"><DateField clearable={false} aria-label={t('finance.period.from')} value={value.from} max={value.to} onChange={(v) => { if (v) onChange({ ...value, from: v }); }} /></div>
          <span className="text-xs text-faint" aria-hidden>–</span>
          <div className="w-36 shrink-0"><DateField clearable={false} aria-label={t('finance.period.to')} value={value.to} min={value.from} onChange={(v) => { if (v) onChange({ ...value, to: v }); }} /></div>
        </>
      )}
    </div>
  );
}
