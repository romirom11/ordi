/** What a budget is made of: the hours at their rates, expenses, what is ahead, and what stands beside it. */
import type { ReactNode } from 'react';
import { projectPath, quotePath, type BudgetChange, type ProjectBudgetView } from '@ordi/shared';
import { useT } from '../../../lib/i18n';
import { Link } from '../../../lib/router';
import { Dialog, DialogBody, DialogFooter } from '../../overlays';
import { Button, cn, fmtMoney } from '../../ui';
import { fmtBillableHours } from '../../finance/hours';
import { PayrollHidden } from '../../finance/notices';
import { BudgetBar, Says } from './BudgetBar';
import { about, fill, isMoney, noForecast, partsOf, round, runsOut, type Part } from './words';

export function BudgetDetails({ projectId, view, open, onClose, onEdit }: {
  projectId: string; view: ProjectBudgetView; open: boolean; onClose: () => void; onEdit?: () => void;
}) {
  const t = useT();
  const { money, costs, margin } = view;
  const { notBillable } = money ?? view.hours;
  const apart = !!money && (money.unratedHours > 0 || money.otherCurrencies.length > 0 || money.otherChanges.length > 0);
  return (
    <Dialog open={open} onClose={onClose} title={t('budget.title')} width={460} initialFocus="close">
      <DialogBody scroll space="loose">
        {partsOf(view).map((p) => <PartDetails key={isMoney(p) ? 'money' : 'hours'} part={p} view={view} />)}
        {view.payrollHidden && <PayrollHidden />}
        {(apart || notBillable > 0) && (
          <Section title={t('budget.section.apart')}>
            {!!money?.unratedHours && (
              <Row label={<>{fill(t('budget.unrated'), { h: fmtBillableHours(money.unratedHours) })} · <Link to={`${projectPath(projectId)}?section=settings`} className="text-primary hover:underline">{t('budget.setRate')}</Link></>} />
            )}
            {money?.otherCurrencies.map((o) => <Row key={o.currency} label={fill(t('budget.otherCurrency'), { currency: o.currency })} value={fmtMoney(o.amount, o.currency)} />)}
            {money?.otherChanges.map((c) => <Row key={c.quoteId} label={<ChangeName change={c} linked />} value={fmtMoney(c.value, c.currency)} />)}
            {notBillable > 0 && <Row label={fill(t('budget.notBillable'), { h: fmtBillableHours(notBillable) })} />}
          </Section>
        )}
        {costs && costs.length > 0 && (
          <Section title={t('budget.section.cost')}>
            {costs.map((c) => <Row key={c.currency} label={t('budget.labor')} value={fmtMoney(c.amount, c.currency)} />)}
            {margin && <Row label={t('budget.margin')} value={`${fmtMoney(margin.amount, margin.currency)} · ${Math.round(margin.percent)}%`} strong />}
          </Section>
        )}
      </DialogBody>
      <DialogFooter divided>
        {onEdit && <Button type="button" variant="outline" size="sm" onClick={onEdit}>{t('budget.edit')}</Button>}
        <Button type="button" variant="ghost" size="sm" onClick={onClose}>{t('common.close')}</Button>
      </DialogFooter>
    </Dialog>
  );
}

function PartDetails({ part, view }: { part: Part; view: ProjectBudgetView }) {
  const t = useT();
  const month = part.period === 'month';
  const exact = (n: number) => (isMoney(part) ? fmtMoney(n, part.currency) : fmtBillableHours(n));
  const perWeek = view.outlook.hoursPerWeek;
  const ahead = part.basis === 'estimates' ? t('budget.ahead.estimates')
    : fill(t(month ? 'budget.ahead.paceMonth' : 'budget.ahead.pace'), { h: fmtBillableHours(Math.round(perWeek ?? 0)) });
  const aheadHours = part.hoursAhead ? fmtBillableHours(Math.round(part.hoursAhead)) : null;
  const later = [runsOut(part, t), noForecast(part, t)].filter(Boolean);
  return (
    <section>
      <div className="mb-1.5 flex items-baseline justify-between gap-3">
        <h3 className="text-[13px] font-medium">{t(isMoney(part) ? 'budget.money' : 'budget.hours')} <span className="font-normal text-faint">· {t(`budget.period.${part.period}`)}</span></h3>
        <span className="text-[13px] font-medium tabular-nums">{round(part.budget!, part)}</span>
      </div>
      {part.changes.length > 0 && (
        <dl className="mb-2.5 divide-y divide-border border-y border-border">
          <Row label={t('budget.setFirst')} value={exact(part.set ?? 0)} />
          {part.changes.map((c) => <Row key={c.quoteId} label={<ChangeName change={c} linked={!!view.money} />} value={`+${exact(c.value)}`} />)}
        </dl>
      )}
      <BudgetBar part={part} />
      <Says part={part} className="mt-1.5" />
      {later.map((line) => <p key={line} className="text-xs text-muted-foreground">{line}</p>)}
      <dl className="mt-2.5 divide-y divide-border border-y border-border">
        {isMoney(part) && part.rates.map((r) => <Row key={r.rate} label={`${fmtBillableHours(r.hours)} × ${fmtMoney(r.rate, part.currency)}`} value={fmtMoney(r.amount, part.currency)} />)}
        {isMoney(part) && part.expenses !== 0 && <Row label={t('budget.expenses')} value={fmtMoney(part.expenses, part.currency)} />}
        <Row label={t(isMoney(part) ? 'budget.usedTotal' : 'budget.billable')} value={isMoney(part) ? fmtMoney(part.used, part.currency) : fmtBillableHours(part.used)} strong />
        {part.forecast !== null && aheadHours && (
          <>
            <Row label={ahead} value={isMoney(part) && part.ratePerHour !== null ? `${aheadHours} × ${fmtMoney(part.ratePerHour, part.currency)}` : aheadHours} />
            <Row label={t(month ? 'budget.atMonthEnd' : 'budget.atEnd')} value={about(part.forecast, part)} strong />
          </>
        )}
      </dl>
    </section>
  );
}

/** An accepted change order: its document is for who may see money. */
function ChangeName({ change: c, linked }: { change: BudgetChange; linked: boolean }) {
  return <>{c.title} · {linked ? <Link to={quotePath(c.quoteId)} className="whitespace-nowrap font-mono text-xs text-primary hover:underline">{c.number}</Link> : <span className="whitespace-nowrap font-mono text-xs">{c.number}</span>}</>;
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h3 className="mb-1 text-[13px] font-medium">{title}</h3>
      <dl className="divide-y divide-border border-y border-border">{children}</dl>
    </section>
  );
}

function Row({ label, value, strong }: { label: ReactNode; value?: ReactNode; strong?: boolean }) {
  return (
    <div className={cn('flex items-baseline justify-between gap-4 py-1.5 text-[13px]', strong && 'font-medium')}>
      <dt className={cn('min-w-0', !strong && 'text-muted-foreground')}>{label}</dt>
      {value !== undefined && <dd className="shrink-0 text-right tabular-nums">{value}</dd>}
    </div>
  );
}
