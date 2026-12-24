import { describe, expect, it } from 'vitest';
import { TAX_PER_LINE, documentItems, sharedTax, type FormLine } from './documentItems';

const line = (id: string, taxRateId: string | null): FormLine => ({ id, description: id, quantity: '1', unitPrice: '10', taxRateId });

describe('the tax of a document\'s lines', () => {
  it('is one field while the lines share it', () => {
    expect(sharedTax([line('a', 'vat'), line('b', 'vat')])).toBe('vat');
    expect(sharedTax([line('a', null), line('b', null)])).toBe('');
  });

  it('stays with each line when they differ, also with a line that has none', () => {
    const lines = [line('a', 'vat20'), line('b', 'vat7'), line('c', null)];
    expect(sharedTax(lines)).toBe(TAX_PER_LINE);
    expect(sharedTax([line('a', 'vat20'), line('b', null)])).toBe(TAX_PER_LINE);
    const edited = [{ ...lines[0]!, unitPrice: '15' }, ...lines.slice(1), { description: 'New', quantity: '1', unitPrice: '5', taxRateId: null }];
    expect(documentItems(edited, TAX_PER_LINE).map((i) => i.taxRateId)).toEqual(['vat20', 'vat7', null, null]);
  });

  it('is set on every line when the person picks one', () => {
    const lines = [line('a', 'vat20'), line('b', 'vat7')];
    expect(documentItems(lines, 'vat7').map((i) => i.taxRateId)).toEqual(['vat7', 'vat7']);
    expect(documentItems(lines, '').map((i) => i.taxRateId)).toEqual([null, null]);
  });
});
