/** The fields of the payment dialog, as typed. */
export interface PaymentFields { amount: string; received: string; date: string; method: string; notes: string }

/**
 * What a correction sends: only the fields the person changed, against what
 * the dialog opened with. Someone may have corrected the payment since, and
 * saving a note must not put the old amount back.
 */
export function paymentCorrection(opened: PaymentFields, now: PaymentFields, invoiceCurrency: string, payIn: string | null): Record<string, unknown> {
  const changed = (key: keyof PaymentFields) => now[key].trim() !== opened[key].trim();
  return {
    ...(changed('amount') ? { amount: Number(now.amount), currency: invoiceCurrency } : {}),
    ...(payIn && changed('received') ? { received: Number(now.received) > 0 ? { amount: Number(now.received), currency: payIn } : null } : {}),
    ...(changed('date') ? { date: now.date } : {}),
    ...(changed('method') ? { method: now.method } : {}),
    ...(changed('notes') ? { notes: now.notes.trim() } : {}),
  };
}
