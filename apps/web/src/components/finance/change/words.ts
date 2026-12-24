/** A quote's screens, in the words of a change order where they differ. */
import './i18n';

type T = (key: string, fallback?: string) => string;

/** `quote.sendTitle` of a change order is `change.sendTitle`; a line that fits both is said once. */
export const wordsOf = (kind: string | null | undefined, t: T): T =>
  kind !== 'change_order' ? t : (key, fallback) => (key.startsWith('quote.') ? t(key.replace('quote.', 'change.'), t(key, fallback)) : t(key, fallback));

export const fill = (text: string, values: Record<string, string | number>): string => text.replace(/\{(\w+)\}/g, (_, k: string) => String(values[k] ?? ''));
