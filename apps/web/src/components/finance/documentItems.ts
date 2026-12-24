/** The lines of an invoice or a quote as its form edits them, and as it sends them. */
export interface FormLine { id?: string; description: string; quantity: string; unitPrice: string; taxRateId: string | null }
export interface DocumentItem { id?: string; description: string; quantity: number; unitPrice: number; taxRateId: string | null; position: number }

/** The form's one tax field when the lines do not share a rate: each keeps its own. */
export const TAX_PER_LINE = 'per-line';

/** What the tax field shows for these lines: their rate, '' for no tax, or TAX_PER_LINE. */
export function sharedTax(lines: FormLine[]): string {
  const rates = new Set(lines.map((l) => l.taxRateId ?? ''));
  return rates.size > 1 ? TAX_PER_LINE : [...rates][0] ?? '';
}

export function documentItems(lines: FormLine[], tax: string): DocumentItem[] {
  return lines.map((l, i) => ({
    // The line an edit keeps, so the hours billed on it stay with it.
    ...(l.id ? { id: l.id } : {}),
    description: l.description.trim(), quantity: Number(l.quantity || 0), unitPrice: Number(l.unitPrice || 0),
    taxRateId: tax === TAX_PER_LINE ? l.taxRateId : tax || null, position: (i + 1) * 1000,
  }));
}
