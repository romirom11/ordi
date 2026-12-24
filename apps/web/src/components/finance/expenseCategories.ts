/** The expense categories: read by the expense form and list, the subscription form and Settings → Finance. */
import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api';

export interface ExpenseCategory { id: string; name: string; accountId?: string | null }

export function useExpenseCategories() {
  return useQuery({
    queryKey: ['expense-categories'],
    queryFn: () => api.get<{ data: ExpenseCategory[] }>('/expense-categories'),
  });
}
