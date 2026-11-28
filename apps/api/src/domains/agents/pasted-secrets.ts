/**
 * Secrets people paste into a task: a password, an API key or a token in a
 * comment or the description. The values the platform knows (credentials,
 * project secrets) are redacted by value elsewhere; this catches the ones it
 * cannot know, by their shape, before the text goes into an agent's brief.
 *
 * Each likely secret is replaced with PASTED_SECRET_MARKER, and the rules of
 * engagement tell the agent what the marker means: use a project secret.
 *
 * The rules lean towards missing a secret over mangling ordinary text: task
 * refs, ULIDs, commit SHAs, UUIDs and prose that merely talks about passwords
 * stay as they are.
 */

export const PASTED_SECRET_MARKER = '[secret removed: use a project secret]';

interface Rule {
  kind: string;
  re: RegExp;
  /** Whether the match (or its `secret` group) is a secret; all matches when absent. */
  accept?: (groups: Record<string, string | undefined>) => boolean;
}

const hasDigit = (s: string): boolean => /\d/.test(s);

/** Values that name or stand in for a secret rather than being one. */
const PLACEHOLDER_WORDS = new Set([
  'string', 'number', 'boolean', 'null', 'undefined', 'true', 'false', 'none', 'nil',
  'required', 'optional', 'empty', 'redacted', 'hidden', 'secret', 'password', 'token',
  'yes', 'no', 'n/a', 'tbd', 'todo', 'env', 'same', 'see', 'ask', 'here', 'below', 'above',
  'changeme', 'example', 'placeholder',
]);

function isPlaceholder(value: string): boolean {
  if (/^[$<{[%(]/.test(value)) return true; // $VAR, ${VAR}, <your key>, {{x}}, [redacted], %s
  if (/^(?:\*+|x+|•+|\.{3,}|…)$/i.test(value)) return true;
  if (/^(?:process\.)?env\.|^os\.environ/i.test(value)) return true;
  if (/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(value)) return true; // an environment variable name
  if (value.includes('://')) return true;
  return PLACEHOLDER_WORDS.has(value.toLowerCase());
}

/** Identifiers that are not secrets: commit SHAs, UUIDs, ULIDs. */
function isIdentifier(value: string): boolean {
  return /^[0-9a-f]{7,64}$/i.test(value)
    || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
    || /^[0-9A-HJKMNP-TV-Z]{26}$/.test(value);
}

/** A value that reads like a generated key or token. */
function looksLikeToken(value: string): boolean {
  return value.length >= 16 && /^[A-Za-z0-9_\-.+/=~]+$/.test(value) && hasDigit(value) && /[A-Za-z]/.test(value) && !isIdentifier(value) && !isPlaceholder(value);
}

/** Trailing punctuation that belongs to the sentence, not the value. */
const trimValue = (v: string): string => v.replace(/[.,;:)\]]+$/, '');

// ── Labels people write before a secret ──
// No \b: it does not see Cyrillic letters as word characters.
const NOT_WORD_BEFORE = String.raw`(?<![\p{L}\p{N}_-])`;
const PASSWORD_LABEL = String.raw`(?:[A-Za-z0-9]+[_-])*(?:password|passwd|passphrase|pwd)|[A-Za-z0-9]+[_-]pass|парол(?:ь|я|і|ю|ем)`;
const PIN_LABEL = String.raw`pin(?:[ -]?code)?|пін(?:-?код)?|pin-код`;
const KEY_LABEL = String.raw`(?:[A-Za-z0-9]+[_-])*(?:secret|token|api[_-]?key|apikey|private[_-]?key|access[_-]?key|secret[_-]?key)|SECRET_[A-Z0-9_]+|(?:api|access|secret|private) key|(?:access|auth|api|bearer|refresh) token|client secret|ключ(?: api)?|токен`;

/**
 * `label [up to three words] separator value`: "password: …", "DB_PASSWORD=…",
 * "пароль від адмінки — …", "the PIN is …".
 */
const LABELLED = new RegExp(
  NOT_WORD_BEFORE
  + String.raw`(?:(?<pw>${PASSWORD_LABEL})|(?<pin>${PIN_LABEL})|(?<key>${KEY_LABEL}))`
  + String.raw`(?<extra>(?:[ \t]+[\p{L}\p{N}_.@/-]+){0,3}?)`
  + String.raw`["'*_]*(?:[ \t]*(?<assign>:=|[:=])|[ \t]+(?<word>is|was|це|—|–|-)[ \t])`
  + String.raw`[*_]*[ \t]*["'\x60]?(?<secret>[^\s"'\x60]+)`,
  'giud',
);

function acceptLabelled(g: Record<string, string | undefined>): boolean {
  const value = trimValue(g.secret ?? '');
  if (!value || isPlaceholder(value)) return false;
  if (g.pin !== undefined) return /^\d{4,8}$/.test(value);
  if (g.key !== undefined) return looksLikeToken(value);
  // A password: anything after "password:" on its own, a value with a digit
  // or a symbol, never a word that just carries the sentence on.
  if (value.length < 3) return false;
  if (/^(?:~|\.{1,2})?\/[\w./-]*$/.test(value)) return false; // PWD=/home/…, a path
  const plainWord = /^\p{L}+$/u.test(value);
  if (g.assign && !g.extra) return !plainWord || (value.length >= 4 && g.rest !== undefined);
  return !plainWord && value.length >= 6;
}

const RULES: Rule[] = [
  // PEM private keys, the whole block (or the rest of the text if it was cut off).
  { kind: 'private key', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g },
  // Provider key formats.
  { kind: 'api key', re: /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}/g, accept: (g) => hasDigit(g.match ?? '') },
  { kind: 'github token', re: /(?<![A-Za-z0-9_])(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g },
  { kind: 'gitlab token', re: /(?<![A-Za-z0-9_])glpat-[A-Za-z0-9_-]{20,}/g },
  { kind: 'slack token', re: /(?<![A-Za-z0-9_])xox[abeoprs]-[A-Za-z0-9-]{10,}/g },
  { kind: 'aws key', re: /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![0-9A-Za-z])/g },
  { kind: 'google key', re: /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{30,}/g },
  { kind: 'stripe key', re: /(?<![A-Za-z0-9_])(?:(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{10,}|whsec_[0-9A-Za-z]{20,})/g },
  { kind: 'npm token', re: /(?<![A-Za-z0-9_])npm_[A-Za-z0-9]{30,}/g },
  { kind: 'jwt', re: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{10,}/g },
  // Authorization headers and bare bearer tokens.
  {
    kind: 'authorization header',
    re: /(?<![A-Za-z0-9_-])(?:proxy-)?authorization["']?\s*[:=]\s*["']?(?:bearer|basic|token|digest)\s+(?<secret>[^\s"',;]{8,})/gid,
    accept: (g) => !isPlaceholder(g.secret ?? ''),
  },
  { kind: 'bearer token', re: /(?<![A-Za-z0-9_-])bearer\s+(?<secret>[A-Za-z0-9._~+/=-]{16,})/gid, accept: (g) => looksLikeToken(g.secret ?? '') },
  // user:password@ in a url.
  {
    kind: 'url password',
    re: /(?<![A-Za-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:(?<secret>[^\s@/]+)@/gid,
    accept: (g) => !isPlaceholder(g.secret ?? ''),
  },
  // "someone@example.com / their-password" handed over as a pair.
  {
    kind: 'login pair',
    re: /(?<![A-Za-z0-9._%+:/-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}[ \t]*(?:\/|:)[ \t]*["'\x60]?(?<secret>[^\s"'\x60@]{8,})/gid,
    accept: (g) => { const v = trimValue(g.secret ?? ''); return v.length >= 8 && hasDigit(v) && /[A-Za-z]/.test(v) && !isPlaceholder(v) && !isIdentifier(v); },
  },
  { kind: 'labelled secret', re: LABELLED, accept: acceptLabelled },
];

export interface PastedSecret {
  kind: string;
  start: number;
  end: number;
}

/** Where the text holds what looks like a secret, in order, without overlaps. */
export function findPastedSecrets(text: string): PastedSecret[] {
  const found: PastedSecret[] = [];
  for (const rule of RULES) {
    rule.re.lastIndex = 0;
    for (const m of text.matchAll(rule.re)) {
      const at = m.index ?? 0;
      const lineEnd = text.indexOf('\n', at);
      const afterMatch = text.slice(at + m[0].length, lineEnd === -1 ? undefined : lineEnd);
      // `rest` is set only when nothing but punctuation follows the value on its line.
      const groups: Record<string, string | undefined> = {
        ...(m.groups ?? {}),
        match: m[0],
        rest: /^[\s.,;:!)\]]*$/.test(afterMatch) ? afterMatch : undefined,
      };
      if (rule.accept && !rule.accept(groups)) continue;
      const span = m.indices?.groups?.secret;
      let [start, end] = span ?? [at, at + m[0].length];
      if (span) end = start + trimValue(m[0].slice(start - at, end - at)).length;
      if (end > start) found.push({ kind: rule.kind, start, end });
    }
  }
  found.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: PastedSecret[] = [];
  for (const f of found) {
    const last = merged[merged.length - 1];
    if (last && f.start < last.end) last.end = Math.max(last.end, f.end);
    else merged.push({ ...f });
  }
  return merged;
}

/** The text with each likely secret replaced by PASTED_SECRET_MARKER. */
export function redactPastedSecrets(text: string): string {
  const found = findPastedSecrets(text);
  if (!found.length) return text;
  let out = '';
  let from = 0;
  for (const f of found) {
    out += text.slice(from, f.start) + PASTED_SECRET_MARKER;
    from = f.end;
  }
  return out + text.slice(from);
}
