/**
 * Secrets people paste into a task: a password, an API key or a token in a
 * comment or the description. The values the platform knows (credentials,
 * project secrets) are redacted by value elsewhere; this catches the ones it
 * cannot know, by their shape, before the text goes to a model.
 *
 * Each likely secret is replaced with PASTED_SECRET_MARKER, and the rules of
 * engagement tell the agent what the marker means: use a project secret.
 *
 * The rules lean towards missing a secret over mangling ordinary text: task
 * refs, ULIDs, commit SHAs and UUIDs in prose, placeholders, error messages,
 * type annotations and prose that merely talks about passwords stay as they
 * are. An explicit label ("token: …", "API_KEY=…") is the exception: what
 * follows it is taken for a value even when it looks like an identifier.
 *
 * Query tokens in urls (`?token=…`, `&api_key=…`) are removed on purpose: a
 * share link or a signed download carries a real credential there as often
 * as not, and the link without it still says what it points to.
 *
 * The work per text is linear: every look past a match (the rest of the
 * line, the next line) is bounded by LOOKAHEAD, so a megabyte comment costs
 * a few regex passes, not a scan per match.
 */

export const PASTED_SECRET_MARKER = '[secret removed: use a project secret]';

/** How far past a match the rules look: the rest of a line, the next line. */
const LOOKAHEAD = 512;

export interface PastedSecret {
  kind: string;
  start: number;
  end: number;
}

type Finder = (text: string) => PastedSecret[];

const hasDigit = (s: string): boolean => /\d/.test(s);
const isPlainWord = (s: string): boolean => /^\p{L}+$/u.test(s);

// ── What is not a secret ──

/** Words that name or stand in for a secret rather than being one. */
const PLACEHOLDER_WORDS = new Set([
  'string', 'number', 'boolean', 'null', 'undefined', 'true', 'false', 'none', 'nil',
  'optional', 'redacted', 'hidden', 'secret', 'password', 'token', 'key',
  'yes', 'no', 'n/a', 'tbd', 'todo', 'env', 'same', 'see', 'ask', 'here', 'below', 'above',
  'changeme', 'example', 'placeholder',
]);

/** Error and status words: "password: invalid", "Пароль: невірний". */
const STATUS_WORDS = new Set([
  'invalid', 'incorrect', 'wrong', 'expired', 'required', 'missing', 'empty', 'unknown', 'unset', 'set',
  'valid', 'correct', 'weak', 'strong', 'locked', 'blocked', 'revoked', 'rejected', 'denied', 'failed',
  'mismatch', 'changed', 'reset', 'updated', 'rotated', 'forgotten', 'lost', 'leaked', 'compromised',
  'needed', 'provided', 'not', 'ok', 'okay', 'done', 'saved', 'sent', 'works', 'disabled', 'enabled',
  'невірний', 'невірна', 'невірне', 'невірно', 'неправильний', 'неправильна', 'неправильне', 'неправильно',
  'недійсний', 'недійсна', 'прострочений', 'прострочена', 'прострочено', 'застарів', 'застарілий',
  'змінено', 'скинуто', 'оновлено', 'відсутній', 'відсутня', 'порожній', 'порожня', 'потрібен', 'потрібна',
  "обов'язковий", 'обовʼязковий', "обов'язкове", 'слабкий', 'надійний', 'вірний', 'правильний',
  'заблоковано', 'заблокований', 'втрачено', 'не',
]);

/**
 * Whole placeholders, never prefixes: `$VAR`, `${VAR}`, `<your key>`, `%VAR%`,
 * `{{ secrets.X }}`, `***`, `[redacted]`, `process.env.X`. A value that merely
 * starts with `$`, `%` or `<` is a value.
 */
const PLACEHOLDER_SHAPES: RegExp[] = [
  /^\$(?:[A-Z_][A-Z0-9_]*|[a-z_][a-z0-9_]*)$/, // $VAR, $db_pass (one case: $ecretPass1 is a value)
  /^\$\{[A-Za-z_]\w*(?:[:?-][^{}\n]*)?\}$/, // ${VAR}, ${VAR:-default}
  /^<[^<>\n]+>$/, // <your password>
  /^%[A-Za-z_]\w*%$/, // %VAR%
  /^%[sdv]$/, // printf
  /^\{\{[^{}\n]+\}\}$/, // {{ secrets.X }}
  /^\{[A-Za-z_][\w.]*\}$/, // {password}
  /^\[[\p{L} _.'-]+\]$/u, // [redacted], [ask Olena]
  /^\([^()\n]*\)$/, // (see the vault): a remark, not a value
  /^(?:\*{2,}|x{3,}|X{3,}|•+|\.{3,}|…|-{3,})$/,
  /^(?:process\.env|import\.meta\.env|os\.environ|env)(?:\.[A-Za-z_]\w*|\[["']?[A-Za-z_]\w*["']?\])$/,
  /^os\.getenv\(["'][A-Za-z_]\w*["']\)$/,
];

const ENV_NAME = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;

/**
 * An environment variable named rather than a value: `DB_PASSWORD`,
 * `SECRET_STRIPE_TEST`. One with digits is a value (`REAL_PASSWORD_123`); in an
 * assignment (`PASSWORD=…`) only a name that says what it holds is a reference.
 */
function isEnvReference(value: string, assignment: boolean): boolean {
  if (!ENV_NAME.test(value) || hasDigit(value)) return false;
  if (!assignment) return true;
  return /^SECRET_|(?:^|_)(?:PASSWORD|PASSWD|PASS|PWD|TOKEN|KEY|SECRET)(?:_|$)/.test(value);
}

function isPlaceholder(value: string, assignment = false): boolean {
  if (PLACEHOLDER_SHAPES.some((re) => re.test(value))) return true;
  if (isEnvReference(value, assignment)) return true;
  return PLACEHOLDER_WORDS.has(value.toLowerCase());
}

const isStatusWord = (value: string): boolean => STATUS_WORDS.has(value.toLowerCase());

/** A type annotation from where the value starts: `string[]`, `string | null`, `Promise<string>`, `Optional[str]`. */
const TYPE_ATOM = String.raw`(?:readonly[ \t]+)?(?:[A-Za-z_][\w.]*(?:<[\w \t,|<>\[\].?]*>|\[[\w \t,|\[\].]*\])|string|number|boolean|bigint|null|undefined|any|unknown|never|void|object|str|int|float|bool|bytes|None|Date|Buffer|SecretStr)(?:\[\])*`;
const TYPE_EXPR = new RegExp(String.raw`^${TYPE_ATOM}(?:[ \t]*\|[ \t]*${TYPE_ATOM})*(?=[ \t]*(?:[;,)}=]|//|$))`);
const isTypeExpression = (lineFromValue: string): boolean => TYPE_EXPR.test(lineFromValue);

/** Identifiers that are not secrets on their own: commit SHAs, UUIDs, ULIDs. */
function isIdentifier(value: string): boolean {
  return /^[0-9a-f]{7,64}$/i.test(value)
    || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
    || isUlid(value);
}
const isUlid = (value: string): boolean => /^[0-9A-HJKMNP-TV-Z]{26}$/.test(value);

/** A value with the shape of a generated key or token, identifiers included. */
const hasTokenShape = (value: string): boolean =>
  value.length >= 16 && /^[A-Za-z0-9_\-.+/=~]+$/.test(value) && hasDigit(value) && /[A-Za-z]/.test(value);

/** A value that reads like a generated key or token, with nothing else to go on. */
const looksLikeToken = (value: string): boolean => hasTokenShape(value) && !isIdentifier(value) && !isPlaceholder(value);

/** Trailing punctuation that belongs to the sentence, not the value. */
const trimValue = (v: string): string => v.replace(/[.,;:)\]]+$/, '');

// ── Reading around a match, bounded ──

/** The rest of the line from `at`, at most LOOKAHEAD characters, without the line break. */
function lineFrom(text: string, at: number): string {
  const window = text.slice(at, at + LOOKAHEAD);
  const nl = window.search(/\r?\n/);
  return nl === -1 ? window : window.slice(0, nl);
}

/** Where the line after the one containing `at` starts, when `at` is at its end. */
function nextLineStart(text: string, at: number): number | null {
  if (text.startsWith('\r\n', at)) return at + 2;
  if (text[at] === '\n') return at + 1;
  return null;
}

// ── Labels people write before a secret ──
// No \b: it does not see Cyrillic letters as word characters.
const NOT_WORD_BEFORE = String.raw`(?<![\p{L}\p{N}_-])`;
/** The label ends here: `token_id` and `tokens` are other words. */
const LABEL_END = String.raw`(?![\p{L}\p{N}-]|_[\p{L}\p{N}])`;
const PASSWORD_LABEL = String.raw`(?:[A-Za-z0-9]+[_-])*(?:password|passwd|passphrase|pwd)|[A-Za-z0-9]+[_-]pass|парол(?:ь|я|і|ю|ем)`;
const PIN_LABEL = String.raw`pin(?:[ -]?code)?|пін(?:-?код)?|pin-код`;
const KEY_LABEL = String.raw`(?:[A-Za-z0-9]+[_-])*(?:secret|token|api[_-]?key|apikey|private[_-]?key|access[_-]?key|secret[_-]?key)|SECRET_[A-Z0-9_]+|(?:api|access|secret|private) key|(?:access|auth|api|bearer|refresh) token|client secret|ключ(?: api)?|токен`;

/**
 * `label [up to three words] separator`: "password:", "DB_PASSWORD=",
 * "**Password:**", "`password`:", "пароль від адмінки —", "the PIN is". The
 * value after it is read by readValue.
 */
const LABEL_HEAD = new RegExp(
  // Not the name inside `${DB_PASSWORD:-…}`; `__password__` is Markdown.
  NOT_WORD_BEFORE + String.raw`(?<!\$\{)_{0,2}`
  + String.raw`(?:(?<pw>${PASSWORD_LABEL})|(?<pin>${PIN_LABEL})|(?<key>${KEY_LABEL}))${LABEL_END}`
  + String.raw`(?<extra>(?:[ \t]+[\p{L}\p{N}_.@/-]+){0,3}?)`
  + String.raw`\??["'*_\x60]*(?:[ \t]*(?<assign>:=|[:=])|[ \t]+(?<word>is|was|це|—|–|-)(?=[ \t]))`,
  'giu',
);

interface Value {
  start: number;
  end: number;
  value: string;
  quoted: boolean;
  nextLine: boolean;
  /** The line from where the value starts, for type annotations. */
  line: string;
  /** What follows the value on its line. */
  after: string;
}

const QUOTES = '"\'`';
const BRACKETS: Record<string, string> = { '<': '>', '[': ']', '(': ')', '{': '}' };

/** The value at `at`: quoted (whole, spaces and all), bracketed, or one token. */
function readToken(text: string, at: number): Omit<Value, 'nextLine'> | null {
  const line = lineFrom(text, at);
  if (!line) return null;
  const open = line[0]!;
  if (QUOTES.includes(open)) {
    const close = line.indexOf(open, 1);
    if (close > 1) {
      return { start: at + 1, end: at + close, value: line.slice(1, close), quoted: true, line, after: line.slice(close + 1) };
    }
  }
  // `${VAR}`, `<your key>`, `[redacted]`, `{{ x }}`, `(see below)`: the whole bracket, for isPlaceholder.
  const closer = open === '$' && line[1] === '{' ? '}' : BRACKETS[open];
  if (closer) {
    const close = line.indexOf(closer === '}' && line.startsWith('{{') ? '}}' : closer, 1);
    if (close > 0) {
      const end = close + (closer === '}' && line.startsWith('{{') ? 2 : 1);
      return { start: at, end: at + end, value: line.slice(0, end), quoted: false, line, after: line.slice(end) };
    }
  }
  const raw = /^[^\s"'`]+/.exec(QUOTES.includes(open) ? line.slice(1) : line)?.[0] ?? '';
  // `**Fake-77**`: the emphasis stays, the value goes.
  const emphasis = /^([*_]{1,2})(?=[^*_])(.*[^*_])\1$/.exec(raw);
  const skip = (QUOTES.includes(open) ? 1 : 0) + (emphasis ? emphasis[1]!.length : 0);
  const value = trimValue(emphasis ? emphasis[2]! : raw);
  if (!value) return null;
  return { start: at + skip, end: at + skip + value.length, value, quoted: false, line, after: line.slice(skip + value.length) };
}

/** The value after a label's separator, on the same line or, after a colon at the line's end, on the next. */
function readValue(text: string, at: number, colon: boolean): Value | null {
  // Spaces, and a bold or italic marker that closes the label (`**Password:** x`).
  const lead = /^[ \t]*(?:[*_]+(?=[ \t\r\n]|$))?[ \t]*/.exec(text.slice(at, at + 64))![0];
  let p = at + lead.length;
  const next = nextLineStart(text, p);
  if (next === null && p < text.length) {
    const token = readToken(text, p);
    return token && { ...token, nextLine: false };
  }
  if (next === null || !colon) return null;
  // "password:" ends the line: the value is the next line, when that line is one value and nothing else.
  p = next + (/^[ \t]*/.exec(text.slice(next, next + 64))![0].length);
  const token = readToken(text, p);
  if (!token || !/^[\s*_]*$/.test(token.after)) return null;
  return { ...token, nextLine: true };
}

function acceptLabelled(g: Record<string, string | undefined>, v: Value): boolean {
  const value = v.value.trim();
  const assignment = g.assign === '=' || g.assign === ':=';
  if (!value || value === PASTED_SECRET_MARKER || isPlaceholder(value, assignment) || isStatusWord(value)) return false;
  if (!v.quoted && isTypeExpression(v.line)) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return false; // a url: where the secret is, not the secret (url passwords have their own rule)
  if (g.pin !== undefined) return /^\d{4,8}$/.test(value);
  if (g.key !== undefined) {
    if (!hasTokenShape(value) || isPlaceholder(value, assignment)) return false;
    // A sha or a uuid right after "token:" or "API_KEY=" is the token itself;
    // with words in between ("token id for the request:") it stays an identifier.
    // ULIDs are ordi's own ids and stay.
    return !isIdentifier(value) || (!g.extra && !isUlid(value));
  }
  // A password: anything quoted or after "password:" on its own, a value with
  // a digit or a symbol, never a word that just carries the sentence on.
  if (v.quoted) return value.length >= 3;
  if (value.length < 3) return false;
  if (/^(?:~|\.{1,2})?\/[\w./-]*$/.test(value)) return false; // PWD=/home/…, a path
  const plainWord = isPlainWord(value);
  if (v.nextLine) return !plainWord;
  const restOfLine = /^[\s.,;:!)\]*_]*$/.test(v.after);
  if (g.assign && !g.extra) return !plainWord || (value.length >= 4 && restOfLine);
  return !plainWord && value.length >= 6;
}

const findLabelled: Finder = (text) => {
  const found: PastedSecret[] = [];
  for (const m of text.matchAll(LABEL_HEAD)) {
    const g = m.groups ?? {};
    const at = (m.index ?? 0) + m[0].length;
    const v = readValue(text, at, g.assign === ':' || g.word === '—' || g.word === '–');
    if (!v) continue;
    // `?token=…&x=1` in a url: the parameter ends at the next one.
    const before = text[(m.index ?? 0) - 1];
    if ((before === '?' || before === '&') && g.assign === '=' && !v.quoted) {
      const cut = v.value.search(/[&#]/);
      if (cut > 0) { v.value = v.value.slice(0, cut); v.end = v.start + cut; v.after = ''; }
    }
    if (acceptLabelled(g, v)) found.push({ kind: 'labelled secret', start: v.start, end: v.end });
  }
  return found;
};

// ── Ukrainian credential lines without a separator ──
// "пароль Fake-Pass-77", "пароль від адмінки kotik2024",
// "логін-пароль: admin / Fake-Pass-77". Narrow on purpose: the value must
// read like a password, and the words before it must be plain words.

const UA_PASSWORD_HEAD = new RegExp(String.raw`${NOT_WORD_BEFORE}парол(?:ь|я)${LABEL_END}`, 'giu');
const UA_PAIR_HEAD = new RegExp(String.raw`${NOT_WORD_BEFORE}логін(?:[-/]|[ \t]+(?:і|та|\/)[ \t]+)пароль${LABEL_END}`, 'giu');
const UA_PREPOSITIONS = new Set(['від', 'до', 'для']);
/** "пароль від адмінки в 1Password": where the password is kept, not the password. */
const UA_SENTENCE_WORDS = new Set(['в', 'у', 'на', 'з', 'із', 'зі', 'через', 'є', 'не', 'вже', 'ще', 'та', 'і', 'й', 'або', 'чи']);

/** A bare value that can only be a password: no spaces, a digit or a symbol, long enough. */
function readsLikePassword(value: string): boolean {
  if (value.length < 6 || isPlainWord(value) || isPlaceholder(value) || isStatusWord(value) || isIdentifier(value)) return false;
  if (/^[A-Z]+-\d+$/.test(value)) return false; // a task ref
  if (/^\d+(?:[.,:/-]\d+)+$/.test(value)) return false; // a date, a time, a version
  return /^[^\s]+$/.test(value) && !/^[a-z][a-z0-9+.-]*:\/\//i.test(value) && !/^[\p{L}]+[.,;:!?]$/u.test(value);
}

const findUkrainianLines: Finder = (text) => {
  const found: PastedSecret[] = [];
  for (const m of text.matchAll(UA_PASSWORD_HEAD)) {
    const base = (m.index ?? 0) + m[0].length;
    // Walk the words: an optional "від/до/для" and up to three plain words, then the value.
    const tokens: RegExpExecArray[] = [];
    const word = /[ \t]+(\S+)/y;
    const line = lineFrom(text, base).slice(0, 200);
    for (let t = word.exec(line); t && tokens.length < 5; t = word.exec(line)) tokens.push(t);
    let i = 0;
    if (tokens[0] && UA_PREPOSITIONS.has(tokens[0][1]!.toLowerCase())) {
      i = 1;
      while (i < tokens.length && i <= 3 && /^[\p{L}\p{N}_.@/-]+$/u.test(tokens[i]![1]!) && !readsLikePassword(tokens[i]![1]!)) i++;
    }
    const t = tokens[i];
    if (!t || tokens.slice(0, i).some((w) => UA_SENTENCE_WORDS.has(w[1]!.toLowerCase()))) continue;
    const value = trimValue(t[1]!);
    if (!readsLikePassword(value)) continue;
    const start = base + t.index! + t[0].length - t[1]!.length;
    found.push({ kind: 'password line', start, end: start + value.length });
  }
  for (const m of text.matchAll(UA_PAIR_HEAD)) {
    const base = (m.index ?? 0) + m[0].length;
    const line = lineFrom(text, base);
    const pair = /^[*_]*[ \t]*(?:[:=—–-][*_]*[ \t]*)?["'`]?(?<login>[^\s/:"'`,]+)["'`]?[ \t]*(?<sep>[/:,]|[ \t])[ \t]*["'`]?(?<pw>[^\s"'`]+)/d.exec(line);
    if (!pair?.groups || UA_PREPOSITIONS.has(pair.groups.login!.toLowerCase())) continue;
    const value = trimValue(pair.groups.pw!);
    const explicit = pair.groups.sep !== ' ' && pair.groups.sep !== '\t';
    if (value.length < 3 || isPlaceholder(value) || isStatusWord(value) || (!explicit && isPlainWord(value))) continue;
    const start = base + pair.indices!.groups!.pw![0];
    found.push({ kind: 'login pair', start, end: start + value.length });
  }
  return found;
};

// ── Shapes that are secrets wherever they are ──

/** A regex rule: the whole match, or its `secret` group, when `accept` agrees. */
function regexFinder(kind: string, re: RegExp, accept?: (g: Record<string, string | undefined>) => boolean): Finder {
  return (text) => {
    const found: PastedSecret[] = [];
    for (const m of text.matchAll(re)) {
      const at = m.index ?? 0;
      if (accept && !accept({ ...(m.groups ?? {}), match: m[0] })) continue;
      const span = m.indices?.groups?.secret;
      let [start, end] = span ?? [at, at + m[0].length];
      if (span) end = start + trimValue(m[0].slice(start - at, end - at)).length;
      if (end > start) found.push({ kind, start, end });
    }
    return found;
  };
}

/** Provider prefixes, for keys that a line break cut in two. */
const KEY_PREFIX = String.raw`sk-(?:ant|proj|or|svcacct|admin)-|gh[pousr]_|github_pat_|glpat-|xox[abeoprs]-|(?:sk|rk)_(?:live|test)_|whsec_|npm_|AKIA|ASIA|AIza`;
const SPLIT_KEY_HEAD = new RegExp(String.raw`(?<![A-Za-z0-9_-])(?:${KEY_PREFIX})[A-Za-z0-9_-]*(?=[ \t]*\r?\n)`, 'g');
const MAX_KEY_LINES = 8;

/** A continuation line of a key: nothing but key characters, and not a word ("Thanks"). */
const isKeyContinuation = (line: string): boolean =>
  /^[A-Za-z0-9_\-+/=]{8,}$/.test(line) && (hasDigit(line) || /[-_+/=]/.test(line) || line.length >= 16);

/** "sk-ant-api03-AAAA" + line break + "BBBB…": the key and its continuation lines. */
const findSplitKeys: Finder = (text) => {
  const found: PastedSecret[] = [];
  for (const m of text.matchAll(SPLIT_KEY_HEAD)) {
    const start = m.index ?? 0;
    let end = start + m[0].length;
    for (let n = 0; n < MAX_KEY_LINES; n++) {
      const eol = end + (/^[ \t]*/.exec(text.slice(end, end + 64))![0].length);
      const next = nextLineStart(text, eol);
      if (next === null) break;
      const raw = lineFrom(text, next);
      const line = raw.trim();
      if (!isKeyContinuation(line)) break;
      end = next + raw.indexOf(line) + line.length;
    }
    if (end > start + m[0].length) found.push({ kind: 'split key', start, end });
  }
  return found;
};

const FINDERS: Finder[] = [
  // PEM private keys, the whole block (or the rest of the text if it was cut off).
  regexFinder('private key', /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g),
  // Provider key formats.
  regexFinder('api key', /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}/g, (g) => hasDigit(g.match ?? '')),
  regexFinder('github token', /(?<![A-Za-z0-9_])(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g),
  regexFinder('gitlab token', /(?<![A-Za-z0-9_])glpat-[A-Za-z0-9_-]{20,}/g),
  regexFinder('slack token', /(?<![A-Za-z0-9_])xox[abeoprs]-[A-Za-z0-9-]{10,}/g),
  regexFinder('aws key', /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![0-9A-Za-z])/g),
  regexFinder('google key', /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{30,}/g),
  regexFinder('stripe key', /(?<![A-Za-z0-9_])(?:(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{10,}|whsec_[0-9A-Za-z]{20,})/g),
  regexFinder('npm token', /(?<![A-Za-z0-9_])npm_[A-Za-z0-9]{30,}/g),
  regexFinder('jwt', /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{10,}/g),
  findSplitKeys,
  // Authorization headers and bare bearer tokens.
  regexFinder(
    'authorization header',
    /(?<![A-Za-z0-9_-])(?:proxy-)?authorization["']?\s*[:=]\s*["']?(?:bearer|basic|token|digest)\s+(?<secret>[^\s"',;]{8,})/gid,
    (g) => !isPlaceholder(trimValue(g.secret ?? '')),
  ),
  regexFinder('bearer token', /(?<![A-Za-z0-9_-])bearer\s+(?<secret>[A-Za-z0-9._~+/=-]{16,})/gid, (g) => looksLikeToken(g.secret ?? '')),
  // user:password@ in a url. Percent-encoded passwords (%40…) are values.
  regexFinder(
    'url password',
    /(?<![A-Za-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:(?<secret>[^\s@/]+)@/gid,
    (g) => !isPlaceholder(g.secret ?? ''),
  ),
  // "someone@example.com / their-password" handed over as a pair.
  regexFinder(
    'login pair',
    /(?<![A-Za-z0-9._%+:/-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}[ \t]*(?:\/|:)[ \t]*["'\x60]?(?<secret>[^\s"'\x60@]{8,})/gid,
    (g) => { const v = trimValue(g.secret ?? ''); return v.length >= 8 && hasDigit(v) && /[A-Za-z]/.test(v) && !isPlaceholder(v) && !isIdentifier(v); },
  ),
  findLabelled,
  findUkrainianLines,
];

/** Where the text holds what looks like a secret, in order, without overlaps. */
export function findPastedSecrets(text: string): PastedSecret[] {
  const found = FINDERS.flatMap((find) => find(text));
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
