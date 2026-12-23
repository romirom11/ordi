/**
 * Money in more than one currency. ordi has no exchange rates, so amounts in
 * different currencies are never added together: totals are kept per currency
 * and shown one under the other.
 */
import { cn, fmtMoney } from '../ui';

export interface CurrencyAmount { currency: string; amount: number }

/** Σ per currency, biggest first; currencies that add up to nothing are left out. */
export function sumByCurrency(rows: Iterable<{ currency?: string | null; amount: number | string | null | undefined }>): CurrencyAmount[] {
  const cents = new Map<string, number>();
  for (const r of rows) {
    if (!r.currency) continue;
    cents.set(r.currency, (cents.get(r.currency) ?? 0) + Math.round(Number(r.amount ?? 0) * 100));
  }
  return [...cents].filter(([, c]) => c !== 0).map(([currency, c]) => ({ currency, amount: c / 100 }))
    .sort((a, b) => b.amount - a.amount);
}

/** The amounts, one line per currency; `empty` when there are none. */
export function Money({ amounts, empty = '–', className, lineClassName }: {
  amounts: CurrencyAmount[]; empty?: string; className?: string; lineClassName?: (amount: number) => string | undefined;
}) {
  if (!amounts.length) return <span className={className}>{empty}</span>;
  return (
    <span className={cn('flex flex-col tabular-nums', className)}>
      {amounts.map((a) => <span key={a.currency} className={cn('whitespace-nowrap', lineClassName?.(a.amount))}>{fmtMoney(a.amount, a.currency)}</span>)}
    </span>
  );
}
