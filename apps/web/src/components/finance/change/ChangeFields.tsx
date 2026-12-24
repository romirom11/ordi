/** What a change order adds to its project: hours, days to the end and tasks. In the dialog that prepares one, and in a draft's form. */
import { useId, type ReactNode } from 'react';
import { Plus, X } from 'lucide-react';
import { useT } from '../../../lib/i18n';
import { Button, Checkbox, Input } from '../../ui';
import { fill } from './words';

export interface TaskDraft { key: number; title: string; hours: string }
export interface ChangeFieldsDraft {
  /** Typed; null follows the tasks' hours. */
  hours: string | null;
  days: string;
  showHours: boolean;
  tasks: TaskDraft[];
}
export interface ChangeFieldsValue { hours: number | null; deadlineDays: number | null; showHours: boolean; tasks: { title: string; hours: number | null }[] }

let keys = 0;
export const taskDraft = (title = '', hours: number | null = null): TaskDraft => ({ key: ++keys, title, hours: hours === null ? '' : String(hours) });

const numberOf = (typed: string): number | null => (typed.trim() === '' || !Number.isFinite(Number(typed)) ? null : Number(typed));
const sumOf = (tasks: readonly TaskDraft[]): number | null => {
  const typed = tasks.map((x) => numberOf(x.hours)).filter((n): n is number => n !== null);
  return typed.length ? Math.round(typed.reduce((a, b) => a + b, 0) * 100) / 100 : null;
};
export const hoursOf = (d: ChangeFieldsDraft): number | null => (d.hours === null ? sumOf(d.tasks) : numberOf(d.hours));

export function changeFieldsOf(d: ChangeFieldsDraft): ChangeFieldsValue {
  const hours = hoursOf(d);
  const named = d.tasks.filter((x) => x.title.trim());
  return {
    hours, deadlineDays: numberOf(d.days), showHours: d.showHours && !!hours,
    // One task is all of the work.
    tasks: named.map((x) => ({ title: x.title.trim(), hours: numberOf(x.hours) ?? (named.length === 1 ? hours : null) })),
  };
}

export function ChangeFields({ draft, onChange, price, daysHint, ownTask }: {
  draft: ChangeFieldsDraft;
  onChange: (draft: ChangeFieldsDraft) => void;
  /** Stands between the hours and the days, where the price of those hours belongs. */
  price?: ReactNode;
  daysHint?: string | null;
  /** The client's own task, which the first one here is. */
  ownTask?: string | null;
}) {
  const t = useT();
  const uid = useId();
  const hours = hoursOf(draft);
  const setTask = (task: TaskDraft, patch: Partial<TaskDraft>) => onChange({ ...draft, tasks: draft.tasks.map((x) => (x === task ? { ...x, ...patch } : x)) });
  return (
    <>
      <div className={price ? 'grid grid-cols-2 gap-3 sm:grid-cols-[5rem_minmax(0,1fr)_9rem]' : 'grid grid-cols-2 gap-3'}>
        <Labelled label={t('change.hours')} htmlFor={`${uid}-hours`}>
          <Input
            id={`${uid}-hours`} type="number" inputMode="decimal" min={0} step="any" className="w-full tabular-nums"
            value={draft.hours ?? (hours === null ? '' : String(hours))} onChange={(e) => onChange({ ...draft, hours: e.target.value })}
          />
        </Labelled>
        {price && <div className="order-last col-span-2 min-w-0 sm:order-none sm:col-span-1">{price}</div>}
        <Labelled label={t('change.days')} htmlFor={`${uid}-days`} hint={daysHint}>
          <Input id={`${uid}-days`} type="number" inputMode="numeric" min={0} max={3650} step={1} className="w-full tabular-nums" value={draft.days} onChange={(e) => onChange({ ...draft, days: e.target.value })} />
        </Labelled>
      </div>
      {!!hours && (
        <label className="flex w-fit items-center gap-2 text-[13px]">
          <Checkbox checked={draft.showHours} onChange={(showHours) => onChange({ ...draft, showHours })} /> {t('change.showHours')}
        </label>
      )}
      <fieldset className="min-w-0">
        <legend className="mb-1 text-xs font-medium text-muted-foreground">{t('change.tasks')}</legend>
        <div className="space-y-1.5">
          {draft.tasks.map((task, i) => (
            <div key={task.key} className="flex items-center gap-1.5">
              {i === 0 && ownTask && <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{ownTask}</span>}
              <Input
                aria-label={fill(t('change.taskN'), { n: i + 1 })} className="min-w-0 flex-1" maxLength={500}
                value={task.title} onChange={(e) => setTask(task, { title: e.target.value })}
              />
              <Input
                aria-label={fill(t('change.taskHoursN'), { n: i + 1 })} placeholder={t('change.hours').toLowerCase()} title={t('change.hours')}
                type="number" inputMode="decimal" min={0} step="any" className="w-[4.75rem] shrink-0 tabular-nums"
                value={task.hours} onChange={(e) => setTask(task, { hours: e.target.value })}
              />
              <button
                type="button" onClick={() => onChange({ ...draft, tasks: draft.tasks.filter((x) => x !== task) })} aria-label={fill(t('change.removeTaskN'), { n: i + 1 })}
                className="grid h-8 w-7 shrink-0 place-items-center rounded text-faint transition-colors hover:bg-muted hover:text-foreground"
              ><X size={14} /></button>
            </div>
          ))}
        </div>
        <Button type="button" variant="ghost" size="xs" className="mt-1 text-muted-foreground" onClick={() => onChange({ ...draft, tasks: [...draft.tasks, taskDraft()] })}><Plus size={12} /> {t('change.addTask')}</Button>
      </fieldset>
    </>
  );
}

export function Labelled({ label, htmlFor, hint, children }: { label: string; htmlFor: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <label htmlFor={htmlFor} className="mb-1 block text-xs font-medium text-muted-foreground">{label}</label>
      {children}
      {hint && <p className="mt-1 text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}
