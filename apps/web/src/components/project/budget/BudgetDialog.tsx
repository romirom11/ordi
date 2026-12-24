/** Setting a project's budget. Who may not see money sets the hours, and what they save never touches the money (nor says there is any). */
import { useId, useState, type ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { BudgetPeriod, ProjectBudgetChange, ProjectBudgetView } from '@ordi/shared';
import { api, ApiError, qs } from '../../../lib/api';
import { useCan } from '../../../lib/auth';
import { useT } from '../../../lib/i18n';
import { ConfirmDialog, Dialog, DialogBody, DialogFooter, toast } from '../../overlays';
import { Button, Input, Select } from '../../ui';
import { useRateCurrency } from '../ProjectRate';
import { budgetKey, fill } from './words';

interface Props { projectId: string; companyId?: string | null; view: ProjectBudgetView; open: boolean; onClose: () => void }

export function BudgetDialog(props: Props) {
  const t = useT();
  const { open, onClose, view } = props;
  return (
    <Dialog open={open} onClose={onClose} title={t(view.rev ? 'budget.edit' : 'budget.set')} width={400}>
      {/* A budget somebody changed meanwhile starts the form again from what it is now. */}
      {open && <Form key={view.rev} {...props} />}
    </Dialog>
  );
}

const typed = (value: string): number | null => (value.trim() === '' ? null : Number(value));

function Form({ projectId, companyId, view, onClose }: Props) {
  const t = useT();
  const uid = useId();
  const qc = useQueryClient();
  const withMoney = useCan()('finance.read');
  const { suggested, options } = useRateCurrency(companyId);
  // What a person set: the accepted change orders are added to it, and saving them here would count them twice.
  const hoursSet = view.hours.set !== null;
  const mixed = !!view.money && hoursSet && view.money.period !== view.hours.period;
  const [amount, setAmount] = useState(view.money ? String(view.money.set) : '');
  const [picked, setCurrency] = useState(view.money?.currency);
  const currency = picked ?? suggested;
  const [hours, setHours] = useState(hoursSet ? String(view.hours.set) : '');
  const [period, setPeriod] = useState<BudgetPeriod | 'mixed'>(mixed ? 'mixed' : view.money?.period ?? view.hours.period);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);

  const settled = () => {
    void qc.invalidateQueries({ queryKey: budgetKey(projectId) });
    for (const key of ['project-audit', 'suggestions', 'inbox']) void qc.invalidateQueries({ queryKey: [key] });
  };
  const failed = (e: unknown) => {
    if (e instanceof ApiError && e.status === 409) { toast.info(t('budget.conflict')); settled(); return; }
    setError(e instanceof ApiError ? e.message : t('common.saveFailed'));
  };
  const save = useMutation({
    mutationFn: (body: ProjectBudgetChange) => api.put<ProjectBudgetView>(`/projects/${projectId}/budget`, body),
    onSuccess: (next) => { qc.setQueryData(budgetKey(projectId), next); settled(); onClose(); },
    onError: failed,
  });
  const remove = useMutation({
    mutationFn: () => api.del(`/projects/${projectId}/budget${qs({ rev: view.rev ?? undefined })}`),
    onSuccess: () => { settled(); onClose(); },
    onError: (e) => { setRemoving(false); failed(e); },
  });
  const busy = save.isPending || remove.isPending;

  const submit = () => {
    const [a, h] = [withMoney ? typed(amount) : null, typed(hours)];
    if ((a === null && h === null) || [a, h].some((n) => n !== null && !(n > 0))) { setError(t('budget.invalid')); return; }
    setError(null);
    save.mutate({
      ...(withMoney ? { amount: a, ...(a === null ? {} : { currency }) } : {}), hours: h, rev: view.rev,
      ...(period === 'mixed' ? {} : { period }),
    });
  };

  return (
    <>
      <DialogBody onSubmit={(e) => { e.preventDefault(); if (!busy) submit(); }}>
        {withMoney && (
          <Field label={t('budget.amount')} htmlFor={`${uid}-amount`}>
            <div className="flex gap-1.5">
              <Input id={`${uid}-amount`} type="number" inputMode="decimal" min="0" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} className="min-w-0 flex-1 tabular-nums" />
              <Select aria-label={t('common.currency')} value={currency} onChange={(e) => setCurrency(e.target.value)} className="w-20 shrink-0">
                {options(currency).map((c) => <option key={c} value={c}>{c}</option>)}
              </Select>
            </div>
          </Field>
        )}
        <Field label={t('budget.hours')} htmlFor={`${uid}-hours`}>
          <Input id={`${uid}-hours`} type="number" inputMode="decimal" min="0" step="0.5" value={hours} onChange={(e) => setHours(e.target.value)} className="tabular-nums" />
        </Field>
        <Field label={t('budget.periodField')} htmlFor={`${uid}-period`}>
          <Select id={`${uid}-period`} className="w-full" value={period} onChange={(e) => setPeriod(e.target.value as BudgetPeriod)}>
            {mixed && <option value="mixed">{fill(t('budget.period.mixed'), { money: t(`budget.period.${view.money!.period}`).toLowerCase(), hours: t(`budget.period.${view.hours.period}`).toLowerCase() })}</option>}
            <option value="total">{t('budget.period.total')}</option>
            <option value="month">{t('budget.period.month')}</option>
          </Select>
        </Field>
        {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
        <DialogFooter start={view.rev && <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => setRemoving(true)}>{t('budget.remove')}</Button>}>
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" size="sm" disabled={busy}>{t('common.save')}</Button>
        </DialogFooter>
      </DialogBody>
      <ConfirmDialog
        open={removing} onClose={() => setRemoving(false)} onConfirm={() => remove.mutate()} pending={remove.isPending} danger
        title={t('budget.removeTitle')} body={t('budget.removeBody')} confirmLabel={t('budget.remove')}
      />
    </>
  );
}

function Field({ label, htmlFor, children }: { label: string; htmlFor: string; children: ReactNode }) {
  return (
    <div>
      <label htmlFor={htmlFor} className="mb-1 block text-xs font-medium text-muted-foreground">{label}</label>
      {children}
    </div>
  );
}
