/**
 * Why the assistant cannot take a message now, as the person reads it: in the
 * panel and in a messenger, in the same words.
 */
export type AssistantRefusalReason = 'no_permission' | 'assistant_off' | 'no_credential' | 'turn_limit' | 'cost_limit';

export const ASSISTANT_REFUSALS: Record<'en' | 'uk', Record<AssistantRefusalReason, string>> = {
  en: {
    no_permission: 'Your role no longer lets you use the assistant.',
    assistant_off: 'The assistant is off in this workspace. Someone who manages agents turns it on in Settings → Agents.',
    no_credential: 'No Claude access is connected. Someone who manages agents connects Claude in Settings → Agents.',
    turn_limit: 'You have used your {limit} assistant turns for this month.',
    cost_limit: 'You have used your ${limit} of assistant spend for this month.',
  },
  uk: {
    no_permission: 'Ваша роль більше не дозволяє користуватися асистентом.',
    assistant_off: 'Асистента вимкнено в цьому воркспейсі. Його вмикає той, хто керує агентами, у Налаштування → Агенти.',
    no_credential: 'Доступ до Claude не підключено. Його підключає той, хто керує агентами, у Налаштування → Агенти.',
    turn_limit: 'Ви використали свої {limit} звернень до асистента цього місяця.',
    cost_limit: 'Ви використали свої ${limit} витрат на асистента цього місяця.',
  },
};

export function assistantRefusalText(locale: string, refusal: { reason: string; message: string; limit?: number }): string {
  const words = ASSISTANT_REFUSALS[locale === 'uk' ? 'uk' : 'en'] as Record<string, string>;
  return (words[refusal.reason] ?? refusal.message).replace('{limit}', String(refusal.limit ?? ''));
}
