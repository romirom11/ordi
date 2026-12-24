import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api';

export interface FinanceCompany { id: string; name: string; defaultCurrency?: string }

/** The clients a document can be made out to. */
export function useCompanies() {
  // The default page is the 50 newest companies – a picker needs all of them.
  return useQuery({ queryKey: ['companies', 'finance'], queryFn: () => api.get<{ data: FinanceCompany[] }>('/companies?limit=200') });
}
