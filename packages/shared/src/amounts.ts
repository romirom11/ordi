/**
 * Taking amounts of money out of what a model reads (plan 2026-12-24-006,
 * KD7). A turn of a messenger conversation reads no amounts while "Show
 * amounts in messengers" is off: the finance tools are not in its catalog,
 * and every other tool's result passes through `withoutAmounts` before the
 * model sees it (packages/mcp/src/restrictions.ts, the one place).
 *
 * What goes:
 * - a field whose name says money (a deal's `amount`, an entry's
 *   `hourlyRate`), whatever tool returns it and however deep;
 * - a custom field that holds a number, or whose key says money: what a
 *   workspace named "size" or "obsyah" may well be a budget;
 * - for sentences ordi composes itself (a suggestion's reasons, an error),
 *   the amount inside the sentence.
 *
 * What stays is a budget of hours (`hours: { budget: 120 }`), and what a
 * person typed as text: a note, a task, a page. Cutting
 * figures out of those would break ordinary work ("change the price on the
 * page to $20"), and a model that writes the text back would write the hole
 * back too.
 */

/** Words of a field name that say its value is money. */
const MONEY_WORDS = new Set([
  'amount', 'amounts', 'price', 'prices', 'cost', 'costs', 'salary', 'salaries', 'compensation', 'wage', 'wages', 'budget', 'budgets',
  'revenue', 'profit', 'margin', 'turnover', 'receivable', 'receivables', 'payable', 'payables', 'outstanding', 'owed', 'owing', 'unpaid', 'debt',
  'rate', 'rates', 'fee', 'fees', 'usd', 'eur', 'uah', 'subtotal', 'mrr', 'arr', 'money', 'income', 'expense', 'expenses', 'invoiced', 'billed',
  // What people name a budget field, spelled the way a custom field key allows.
  'biudzhet', 'byudzhet', 'byudjet', 'budzhet', 'suma', 'tsina', 'cina', 'vartist', 'stavka', 'zarplata', 'oplata',
]);

/** Next to a `currency`, these are money too; alone they usually count things. */
const MONEY_BESIDE_CURRENCY = new Set(['total', 'totals', 'value', 'sum', 'balance', 'open', 'won', 'lost', 'overdue', 'paid', 'due', 'weighted', 'forecast']);

/** Names that carry a money word and hold no money. */
const NOT_MONEY = /^(?:.*_)?(?:rate_limit(?:s|ed)?|success_rate|acceptance_rate|completion_rate|win_rate)$/;

const wordsOf = (key: string): string[] => key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/** Whether a field of this name holds money. */
export function isMoneyKey(key: string, besideCurrency = false): boolean {
  const words = wordsOf(key);
  if (NOT_MONEY.test(words.join('_'))) return false;
  return words.some((w) => MONEY_WORDS.has(w) || (besideCurrency && MONEY_BESIDE_CURRENCY.has(w)));
}

/** A currency code reads as a word, too: these three do more often than not in front of a number. */
const WORDS_TOO = new Set(['ALL', 'TRY', 'TOP']);
/** Written small, these are words more often than money, on either side of a number: "top 10", "3 pen tests", "php 8". */
const WORDS_WHEN_SMALL = new Set(['ALL', 'AMD', 'ANG', 'BAM', 'BOB', 'COP', 'CUP', 'CVE', 'GEL', 'LAK', 'MAD', 'MOP', 'MUR', 'PEN', 'PHP', 'RON', 'SOS', 'TOP', 'TRY']);
/** …unless the number itself is written as money is: 73,310 or 12.50. */
const LIKE_MONEY = /\d[\s.,'’\u00A0\u202F]\d{3}(?!\d)|\d[.,]\d{2}$/;
const CODES: ReadonlySet<string> = new Set(
  (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.('currency')
  ?? ['USD', 'EUR', 'UAH', 'GBP', 'PLN', 'CHF', 'CAD', 'AUD', 'CZK', 'SEK', 'NOK', 'DKK', 'JPY'],
);
const SYMBOL = '[$€£¥₴₽₺₹₸₾₪₩]';
const NUMBER = "\\d(?:[\\d\\s.,'’\\u00A0\\u202F]*\\d)?";
const WORD = '(?:грн|гривень|гривні|гривня|євро|доларів|долари|долара|злотих|euros?|dollars?|hryvnias?)';
const IN_TEXT = new RegExp(
  `(?:${SYMBOL}|(?<![\\p{L}\\d])([A-Z]{3}))\\s?-?${NUMBER}(?:\\s?[kKmM](?!\\p{L}))?|(?<![\\p{L}\\d])-?${NUMBER}\\s?(?:[kKmM]\\s?)?(?:${SYMBOL}|([A-Z]{3})(?![\\p{L}\\d])|${WORD}(?!\\p{L}))`,
  'giu',
);

/** What stands for an amount taken out of a sentence. */
export const AMOUNT_HIDDEN = '[amount hidden]';

const PART_OF_AMOUNT = new RegExp(`(?<![\\p{L}\\d])${NUMBER}\\s(of|з|із)\\s\\[amount hidden\\]`, 'gu');

/** A sentence with every amount in it replaced: "12 000 EUR", "500 eur", "$20", "300 грн". */
export function textWithoutAmounts(text: string): string {
  let out = '';
  let kept = 0;
  IN_TEXT.lastIndex = 0;
  for (let m = IN_TEXT.exec(text); m; m = IN_TEXT.exec(text)) {
    const [found, before, after] = m;
    if ((before && !isCode(before, found, true)) || (after && !isCode(after, found, false))) {
      // An ordinary word beside a number: what is on its other side may still be an amount ("for 500 eur").
      IN_TEXT.lastIndex = m.index + (before ? before.length : found.length - after!.length);
      continue;
    }
    out += text.slice(kept, m.index) + AMOUNT_HIDDEN;
    kept = m.index + found.length;
  }
  out += text.slice(kept);
  // "12 000 of 20 000 EUR used": the currency is said once, for both.
  return kept ? out.replace(PART_OF_AMOUNT, `${AMOUNT_HIDDEN} $1 ${AMOUNT_HIDDEN}`) : out;
}

/** Whether three letters beside a number are its currency, in whatever case they were typed. */
function isCode(letters: string, found: string, inFront: boolean): boolean {
  const code = letters.toUpperCase();
  if (!CODES.has(code)) return false;
  if (letters === code) return !(inFront && WORDS_TOO.has(code));
  return !WORDS_WHEN_SMALL.has(code) || LIKE_MONEY.test(found.replace(letters, '').trim());
}

export interface WithoutAmounts { value: unknown; removed: number }

/**
 * The value with every amount gone, and how many were. A field is dropped,
 * not blanked: a mark in its place could be written back as the new value.
 * `sentences`: the strings are ordi's own sentences, and lose their amounts too.
 */
export function withoutAmounts(value: unknown, opts: { sentences?: boolean } = {}): WithoutAmounts {
  let removed = 0;
  const hasFigure = (v: unknown): boolean => typeof v === 'number' || typeof v === 'bigint' || (typeof v === 'string' && /\d/.test(v));
  const walk = (v: unknown, money: boolean, ofHours = false): unknown => {
    if (typeof v === 'string' && opts.sentences) {
      const clean = textWithoutAmounts(v);
      if (clean !== v) removed += 1;
      return clean;
    }
    if (Array.isArray(v)) {
      const kept = v.filter((item) => { const drop = money && hasFigure(item); if (drop) removed += 1; return !drop; });
      return kept.map((item) => walk(item, money));
    }
    if (!v || typeof v !== 'object') return v;
    const entries = Object.entries(v as Record<string, unknown>);
    const besideCurrency = entries.some(([k, x]) => typeof x === 'string' && wordsOf(k).at(-1) === 'currency');
    const formKey = (v as { key?: unknown }).key;
    const out: Record<string, unknown> = {};
    for (const [key, item] of entries) {
      if (/^custom_?fields$/i.test(key) && item && typeof item === 'object' && !Array.isArray(item)) {
        out[key] = customFields(item as Record<string, unknown>);
        continue;
      }
      // A form's field says in `key` what its `value` is: { key: 'budget', value: '12000' }.
      const says = (isMoneyKey(key, besideCurrency) && !(ofHours && key === 'budget')) || (key === 'value' && typeof formKey === 'string' && isMoneyKey(formKey));
      // Under a money name, a number whatever its own name: receivables: { total, overdue }.
      if ((says || (money && typeof item !== 'string')) && hasFigure(item)) { removed += 1; continue; }
      if (says && item === null) continue;
      out[key] = walk(item, money || (says && typeof item === 'object'), key === 'hours');
    }
    return out;
  };
  const customFields = (fields: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(fields)) {
      const amount = typeof item === 'number' || (isMoneyKey(key) && item !== null && typeof item !== 'boolean')
        || (typeof item === 'string' && textWithoutAmounts(item) !== item);
      if (amount) removed += 1;
      else out[key] = item;
    }
    return out;
  };
  return { value: walk(value, false), removed };
}

/** Text that begins as JSON does. A tool's error does not: "[domain_rule] Not enough …" is a sentence with its code in front. */
export const beginsAsJson = (text: string): boolean => /^\s*[{[]/.test(text) && !/^\[[a-z_]+\] /.test(text);

/**
 * The same for a tool's result as text: JSON by its fields, anything else as
 * a sentence. JSON that does not parse, cut short somewhere, is left out
 * whole: read as a sentence, its fields would pass.
 */
export function resultTextWithoutAmounts(text: string, opts: { sentences?: boolean } = {}): { text: string; removed: number } {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { parsed = undefined; }
  if (parsed === undefined && beginsAsJson(text)) return { text: AMOUNT_HIDDEN, removed: 1 };
  if (parsed === undefined || typeof parsed !== 'object' || parsed === null) {
    const clean = textWithoutAmounts(text);
    return { text: clean, removed: clean === text ? 0 : 1 };
  }
  const { value, removed } = withoutAmounts(parsed, opts);
  return { text: JSON.stringify(value), removed };
}
