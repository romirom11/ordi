/** What a Finance list says when its data did not load (queryState.ts), or not all of it is for this person. */
import { AlertTriangle, RotateCw } from 'lucide-react';
import { extendDict, useT } from '../../lib/i18n';
import { Button, cn } from '../ui';

extendDict({
  en: { 'finance.payrollHidden': 'Payroll is not shown here and is not in the totals: you have no access to costs.' },
  uk: { 'finance.payrollHidden': 'Зарплати тут не показано й не враховано в підсумках: у вас немає доступу до собівартості.' },
});

/** Payroll was left out of a list and its totals. */
export function PayrollHidden() {
  const t = useT();
  return <p className="text-xs text-muted-foreground">{t('finance.payrollHidden')}</p>;
}

/**
 * A first load that failed. Deliberately not an empty state: "no invoices" or
 * a 0 total would be a claim about the business the app cannot make.
 */
export function LoadFailed({ onRetry, retrying, compact }: { onRetry: () => void; retrying: boolean; compact?: boolean }) {
  const t = useT();
  return (
    <div role="alert" className={cn('flex flex-col items-center justify-center gap-1.5 text-center', compact ? 'px-4 py-6' : 'rounded-xl border border-border py-12')}>
      <AlertTriangle size={18} className="text-warning" aria-hidden />
      <p className="text-sm font-medium">{t('finance.loadFailed', 'Couldn’t load this data')}</p>
      <p className="max-w-sm text-[13px] text-muted-foreground">{t('finance.loadFailedHint', 'Check your connection and try again.')}</p>
      <Button size="sm" variant="outline" className="mt-2" onClick={onRetry} disabled={retrying}>
        <RotateCw size={13} className={cn(retrying && 'animate-spin')} /> {t('common.retry', 'Retry')}
      </Button>
    </div>
  );
}

/** A refetch failed; what is on screen is the last data that did load. */
export function StaleNotice({ onRetry, retrying, className }: { onRetry: () => void; retrying: boolean; className?: string }) {
  const t = useT();
  return (
    <div role="status" className={cn('flex items-center gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-1.5 text-xs', className)}>
      <AlertTriangle size={13} className="shrink-0 text-warning" aria-hidden />
      <span className="min-w-0 flex-1">{t('finance.staleData', 'Couldn’t refresh – showing the last loaded data.')}</span>
      <Button size="xs" variant="ghost" onClick={onRetry} disabled={retrying}>
        <RotateCw size={12} className={cn(retrying && 'animate-spin')} /> {t('common.retry', 'Retry')}
      </Button>
    </div>
  );
}
