/**
 * What a change to a recurring invoice's lines comes to. The MCP tool makes
 * the change with this and the approval card reads it out with this, so a
 * person approves the lines ordi will really bill.
 */
export interface RecurringLine { description: string; quantity: number; unitPrice: number; taxRateId?: string | null }
interface Rate { id: string; name: string; ratePercent: string | number }

/** A tax rate by its id, name or percent ("20", "20%"). */
export function findTaxRate<T extends Rate>(rates: T[], ref: string): T | undefined {
  const wanted = ref.trim().toLowerCase();
  const percent = wanted.replace('%', '').trim();
  return rates.find((r) => r.id === ref.trim())
    ?? rates.find((r) => r.name.trim().toLowerCase() === wanted)
    ?? (percent === '' ? undefined : rates.find((r) => Number(percent) === Number(r.ratePercent)));
}

/**
 * The lines after a change. `taxRateId` goes on every line; left undefined, new
 * lines keep the rate the old ones shared. Null when the old ones differed:
 * nothing then says which rate the new lines take.
 */
export function changedRecurringLines(
  current: RecurringLine[],
  change: { items?: { description: string; quantity?: number; unitPrice: number }[]; taxRateId?: string | null },
): RecurringLine[] | null {
  if (!change.items && change.taxRateId === undefined) return current;
  const had = [...new Set(current.map((l) => l.taxRateId ?? null))];
  if (change.taxRateId === undefined && had.length > 1) return null;
  const taxRateId = change.taxRateId === undefined ? had[0] ?? null : change.taxRateId;
  return (change.items ?? current).map((l) => ({ description: l.description, quantity: l.quantity ?? 1, unitPrice: l.unitPrice, taxRateId }));
}
