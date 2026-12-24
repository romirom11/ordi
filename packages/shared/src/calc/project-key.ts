/**
 * The key a project gets when nobody typed one: the new-project dialog's
 * suggestion, and the one a project made from a won deal starts with. Keys
 * are 2 to 5 letters A-Z, so a Cyrillic name is romanized first.
 */
const TRANSLIT: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'h', ґ: 'g', д: 'd', е: 'e', є: 'ye', ж: 'zh', з: 'z',
  и: 'y', і: 'i', ї: 'yi', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p',
  р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh',
  щ: 'shch', ю: 'yu', я: 'ya', ы: 'y', э: 'e', ё: 'e', ь: '', ъ: '',
};

function romanize(value: string): string {
  return value.replace(/[Ѐ-ӿ]/g, (ch) => {
    const lower = ch.toLowerCase();
    const mapped = TRANSLIT[lower] ?? '';
    return ch === lower ? mapped : mapped.toUpperCase();
  });
}

/** Suggest a project key from the name: initials for multi-word, first 3 letters otherwise; '' when it has too few letters. */
export function deriveProjectKey(name: string): string {
  const words = romanize(name).toUpperCase().replace(/[^A-Z0-9\s]/gi, ' ').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '';
  const k = (words.length === 1 ? words[0]!.slice(0, 3) : words.map((w) => w[0]!).join('').slice(0, 5))
    .replace(/[^A-Z]/g, '');
  return k.length >= 2 ? k : '';
}

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** The first key no live project has: from one of the names in turn, else one of those with letters added. */
export function freeProjectKey(names: readonly string[], taken: ReadonlySet<string>): string {
  const bases = [...new Set([...names.map(deriveProjectKey).filter(Boolean), 'PRJ'])];
  const free = bases.find((k) => !taken.has(k));
  if (free) return free;
  for (const base of bases) {
    for (const a of LETTERS) if (!taken.has(base.slice(0, 4) + a)) return base.slice(0, 4) + a;
    for (const a of LETTERS) for (const b of LETTERS) if (!taken.has(base.slice(0, 3) + a + b)) return base.slice(0, 3) + a + b;
  }
  return bases[0]!;
}
