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
 * type annotations, code (`password: req.body.password`, `z.string().min(8)`)
 * and prose that merely talks about passwords stay as they are. An explicit
 * label ("token: …", "API_KEY=…") is the exception: what follows it is taken
 * for a value even when it looks like an identifier.
 *
 * Query tokens in urls (`?token=…`, `&api_key=…`) are removed on purpose: a
 * share link or a signed download carries a real credential there as often
 * as not, and the link without it still says what it points to.
 *
 * The work per text is linear. Every look past a match (the rest of the
 * line, the next line) is bounded by LOOKAHEAD, no regex here has two
 * unbounded quantifiers that can share a character, and type annotations are
 * read by a tokenizer rather than a regex. As a guard against the next rule
 * that gets this wrong, a line longer than LINE_CAP is read only by the
 * provider-key rules (findPastedSecrets). The timing tests feed every rule
 * runs of every quantified character after every label, up to 1 MB.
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

/** Error and status words: "password: invalid", "Пароль: невірний". Apostrophes are compared as `'`. */
const STATUS_WORDS = new Set([
  'invalid', 'incorrect', 'wrong', 'expired', 'required', 'missing', 'empty', 'unknown', 'unset', 'set',
  'valid', 'correct', 'weak', 'strong', 'locked', 'blocked', 'revoked', 'rejected', 'denied', 'failed',
  'mismatch', 'changed', 'reset', 'updated', 'rotated', 'forgotten', 'lost', 'leaked', 'compromised',
  'needed', 'provided', 'not', 'ok', 'okay', 'done', 'saved', 'sent', 'works', 'disabled', 'enabled',
  'невірний', 'невірна', 'невірне', 'невірно', 'неправильний', 'неправильна', 'неправильне', 'неправильно',
  'недійсний', 'недійсна', 'прострочений', 'прострочена', 'прострочено', 'застарів', 'застарілий',
  'змінено', 'скинуто', 'оновлено', 'відсутній', 'відсутня', 'порожній', 'порожня', 'потрібен', 'потрібна',
  "обов'язковий", "обов'язкова", "обов'язкове", 'слабкий', 'надійний', 'вірний', 'правильний',
  'заблоковано', 'заблокований', 'втрачено', 'не',
]);

/** YAML tags that stand where a value would: Ansible Vault, CloudFormation, Home Assistant. */
const YAML_TAG = /^!(?:vault|Ref|Sub|GetAtt|ImportValue|Join|Select|Split|FindInMap|Base64|GetAZs|Cidr|If|Equals|Not|And|Or|Condition|secret|env_var|include|reference|unsafe|encrypted\/[\w-]+)$/;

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
  /^\$\{\{[^{}\n]+\}\}$/, // ${{ secrets.X }} in GitHub Actions
  /^\{[A-Za-z_][\w.]*\}$/, // {password}
  /^\[[\p{L} _.'-]+\]$/u, // [redacted], [ask Olena]
  /^\([^()\n]*\)$/, // (see the vault): a remark, not a value
  /^(?:\*{2,}|x{3,}|X{3,}|•+|\.{3,}|…|-{3,})$/,
  /^(?:process\.env|import\.meta\.env|os\.environ|env)(?:\.[A-Za-z_]\w*|\[["']?[A-Za-z_]\w*["']?\])$/,
  /^os\.getenv\(["'][A-Za-z_]\w*["']\)$/,
  /^ENC\[[A-Z0-9_]+,[^\]\n]*\]$/, // sops: the value is already encrypted
  YAML_TAG,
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

const isStatusWord = (value: string): boolean => STATUS_WORDS.has(value.toLowerCase().replace(/[’ʼ`]/g, "'"));

/** `ORD-57`: a task ref, not a password. */
const isTaskRef = (value: string): boolean => /^[A-Z][A-Z0-9]*-\d+$/.test(value);
/** `v2.0-beta`, `1.4.2`: a version. */
const isVersion = (value: string): boolean => /^v?\d+(?:\.\d+)+(?:[-+][0-9A-Za-z.]+)?$/.test(value);
/** `olena@kdn.agency`, `kdn.agency`: where to log in, not the password. */
const isAddress = (value: string): boolean =>
  /^[\w.+-]+@[\w-]+(?:\.[\w-]+)+$/.test(value) || /^(?:[a-z0-9-]+\.)+[a-z]{2,}$/i.test(value);

/** Names that are types on their own; any other name is a type only with `<…>` or `[…]` after it. */
const TYPE_NAMES = new Set([
  'string', 'number', 'boolean', 'bigint', 'null', 'undefined', 'any', 'unknown', 'never', 'void', 'object',
  'str', 'int', 'float', 'bool', 'bytes', 'None', 'Date', 'Buffer', 'SecretStr',
]);
const TYPE_NAME = /[A-Za-z_][\w.]*/y;
/** What may stand inside `<…>` and `[…]` of a type: names, spaces, `,`, `|`, `.`, `?` and nested brackets. */
const TYPE_INNER = /[\w \t,|.?]/;

/** Where the bracket opened at `at` closes, plus one; -1 when it does not close as a type would. */
function closeTypeBracket(s: string, at: number): number {
  const stack: string[] = [];
  for (let i = at; i < s.length; i++) {
    const c = s[i]!;
    if (c === '<' || c === '[') stack.push(c === '<' ? '>' : ']');
    else if (c === '>' || c === ']') {
      if (stack.pop() !== c) return -1;
      if (!stack.length) return i + 1;
    } else if (!TYPE_INNER.test(c)) return -1;
  }
  return -1;
}

/**
 * A type annotation from where the value starts: `string[]`, `string | null`,
 * `Promise<string>`, `Optional[str]`, followed by `;`, `,`, `)`, `}`, `=`, a
 * comment or the line's end. A tokenizer rather than a regex: each character
 * is looked at once, so no input can make it backtrack.
 */
function isTypeExpression(s: string): boolean {
  let i = 0;
  const spaces = (): void => { while (s[i] === ' ' || s[i] === '\t') i++; };
  const atom = (): boolean => {
    if (s.startsWith('readonly', i) && (s[i + 8] === ' ' || s[i + 8] === '\t')) { i += 8; spaces(); }
    TYPE_NAME.lastIndex = i;
    const name = TYPE_NAME.exec(s)?.[0];
    if (!name) return false;
    i += name.length;
    if (s[i] === '<' || s[i] === '[') {
      const end = closeTypeBracket(s, i);
      if (end < 0) return false;
      i = end;
    } else if (!TYPE_NAMES.has(name)) return false;
    while (s[i] === '[' && s[i + 1] === ']') i += 2;
    return true;
  };
  if (!atom()) return false;
  for (;;) {
    const before = i;
    spaces();
    if (s[i] !== '|') { i = before; break; }
    i++;
    spaces();
    if (!atom()) return false;
  }
  spaces();
  return i === s.length || ';,)}='.includes(s[i]!) || s.startsWith('//', i);
}

/**
 * Code where a value would be: `req.body.password`, `this.password`,
 * `z.string().min(8)`, `faker.internet.password()`, `{ type: String, required: true }`,
 * `[required, minLength(8)]`, and `hashedPassword,` in an object literal.
 * A password in code is a quoted string; these are expressions.
 */
function looksLikeCode(value: string, after: string): boolean {
  // Member access: identifiers joined by dots, no digits (`Fake.Pass.42` is a value).
  if (!hasDigit(value) && /^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)+$/.test(value)) return true;
  // A call: `z.string().min(8)`, `Joi.string().required()`, and `hash(password,` whose arguments go on
  // past a space. `Fake(Pw)42` closes its bracket and goes on: a value.
  if (/^[A-Za-z_$][\w$]*(?:(?:\??\.|::)[A-Za-z_$][\w$]*)*\(/.test(value)
    && (value.endsWith(')') || value.split('(').length > value.split(')').length)) return true;
  // Subscripts and paths that a quote cut short: `request.form["password"]`, `$_POST['password']`,
  // `std::env::var("PASSWORD")`. The token stops at the quote, so it ends in the open bracket.
  if (/^[A-Za-z_$][\w$]*(?:(?:\??\.|::)[A-Za-z_$][\w$]*)*[[(]$/.test(value)) return true;
  // A template interpolation: `${user.password}`, `${btoa(user + ':' + pass)}`. A whole `${VAR}` is a placeholder.
  if (/^\$\{[^{}\n]*\}$/.test(value)) return true;
  // An object or array literal.
  if (/^[[{]/.test(value) && /[,:]/.test(value)) return true;
  // An identifier ending a property or an argument: `password: hashedPassword,`.
  if (/^(?:[a-z]+(?:[A-Z][a-z]+)+|[a-z]+(?:_[a-z]+)+)$/.test(value) && /^[ \t]*[,;)}]/.test(after)) return true;
  return false;
}

/** `PasswordHash`, `SecretValue`: a PascalCase name with no digit or symbol is a type, not a value. */
const isPascalCaseName = (value: string): boolean => /^[A-Z][a-z]+(?:[A-Z][a-z]+)+$/.test(value);

/** Identifiers that are not secrets on their own: commit SHAs, UUIDs, ULIDs. */
function isIdentifier(value: string): boolean {
  return /^[0-9a-f]{7,64}$/i.test(value)
    || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
    || isUlid(value);
}
export const isUlid = (value: string): boolean => /^[0-9A-HJKMNP-TV-Z]{26}$/.test(value);

/** A value with the shape of a generated key or token, identifiers included. */
const hasTokenShape = (value: string): boolean =>
  value.length >= 16 && /^[A-Za-z0-9_\-.+/=~]+$/.test(value) && hasDigit(value) && /[A-Za-z]/.test(value);

/** A value that reads like a generated key or token, with nothing else to go on. */
const looksLikeToken = (value: string): boolean => hasTokenShape(value) && !isIdentifier(value) && !isPlaceholder(value);

/**
 * Trailing punctuation that belongs to the sentence, not the value: `.,;:`,
 * and a `)` or `]` that closes nothing in the value (`min(8)` keeps its own).
 */
function trimValue(v: string): string {
  let open = 0;
  let closed = 0;
  let openSquare = 0;
  let closedSquare = 0;
  for (const c of v) {
    if (c === '(') open++;
    else if (c === ')') closed++;
    else if (c === '[') openSquare++;
    else if (c === ']') closedSquare++;
  }
  let end = v.length;
  while (end > 0) {
    const c = v[end - 1]!;
    if ('.,;:'.includes(c)) end--;
    else if (c === ')' && closed > open) { end--; closed--; }
    else if (c === ']' && closedSquare > openSquare) { end--; closedSquare--; }
    else break;
  }
  return v.slice(0, end);
}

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
/** `pass:` and `pw:` are labels only on their own, right before `:` or `=`. */
const SHORT_LABELS = new Set(['pass', 'pw']);
const PASSWORD_LABEL = String.raw`(?:[A-Za-z0-9]+[_-])*(?:password|passwd|passphrase|pwd)|[A-Za-z0-9]+[_-]pass|passcode|pass|pw|парол(?:ь|я|і|ю|ем)`;
const PIN_LABEL = String.raw`pin(?:[ -]?code)?|пін(?:-?код)?|pin-код`;
const KEY_LABEL = String.raw`(?:[A-Za-z0-9]+[_-])*(?:secret|token|api[_-]?key|apikey|private[_-]?key|access[_-]?key|secret[_-]?key)|SECRET_[A-Z0-9_]+|(?:api|access|secret|private) key|(?:access|auth|api|bearer|refresh) token|client secret|ключ(?: api)?|токен`;

/**
 * `label [a remark] [up to six words] separator`: "password:", "DB_PASSWORD=",
 * "**Password:**", "`password`:", "password (prod):", "password for the prod
 * database:", "пароль від адмінки —", "the PIN is". The value after it is
 * read by readValue.
 */
const LABEL_HEAD = new RegExp(
  // Not the name inside `${DB_PASSWORD:-…}`; `__password__` is Markdown.
  NOT_WORD_BEFORE + String.raw`(?<!\$\{)_{0,2}`
  + String.raw`(?:(?<pw>${PASSWORD_LABEL})|(?<pin>${PIN_LABEL})|(?<key>${KEY_LABEL}))${LABEL_END}`
  // Each extra word starts after a space or is a `(remark)`: the two cannot take the same character.
  // The last word and the closing marks both take `_` (`password a___y`), so both are capped: an
  // uncapped pair backtracks over every split of a run, quadratic in its length.
  + String.raw`(?<extra>(?:[ \t]*\([^()\n]{1,40}\)|[ \t]+[\p{L}\p{N}_.@/-]{1,64}){0,6}?)`
  + String.raw`\??["'*_\x60]{0,4}(?:[ \t]*(?<assign>:=|[:=])|[ \t]+(?<word>is|was|це|—|–|-)(?=[ \t]))`,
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
  // `${VAR}`, `<your key>`, `[redacted]`, `{{ x }}`, `${{ secrets.X }}`, `(see below)`: the whole
  // bracket, for isPlaceholder. A `{{` closes on `}}`, with or without the `$` before it.
  const single = open === '$' && line[1] === '{' ? '}' : BRACKETS[open];
  if (single) {
    const closer = line.startsWith('{{') || line.startsWith('${{') ? '}}' : single;
    const close = line.indexOf(closer, 1);
    if (close > 0) {
      const end = close + closer.length;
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

/** What a value must not be, whatever the label: a placeholder, a status, a type, code, a ref, a version, a url. */
function isOrdinaryValue(v: Omit<Value, 'nextLine'>, assignment: boolean): boolean {
  const value = v.value.trim();
  if (!value || value.includes(PASTED_SECRET_MARKER) || isPlaceholder(value, assignment) || isStatusWord(value)) return true;
  if (isTaskRef(value) || isVersion(value)) return true;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return true; // a url: where the secret is, not the secret (url passwords have their own rule)
  if (v.quoted) return false;
  if (isLengthRule(value, v.after)) return true;
  return isPascalCaseName(value) || isTypeExpression(v.line) || looksLikeCode(value, v.after);
}

/**
 * A length or a range, as a password policy states it: "12-character
 * minimum", "8-64 characters", "12 chars max". A count with no unit after it
 * ("password: 123456") stays a value.
 */
function isLengthRule(value: string, after: string): boolean {
  const m = /^\d{1,3}(?:[-–]\d{1,3})?(?:-?(characters?|chars?))?$/i.exec(value);
  return !!m && (!!m[1] || /^[\s-]*(?:characters?|chars?|minimum|maximum|min|max|long)\b/i.test(after));
}

function acceptLabelled(g: Record<string, string | undefined>, v: Value, member: boolean): boolean {
  const value = v.value.trim();
  const assignment = g.assign === '=' || g.assign === ':=';
  if (isOrdinaryValue(v, assignment)) return false;
  // `this.password = hashed;`: in code a literal password is quoted, anything else is an expression.
  if (member && !v.quoted && /^[A-Za-z_$][\w$]*$/.test(value)) return false;
  if (g.pin !== undefined) return /^\d{4,8}$/.test(value);
  if (g.key !== undefined) {
    if (!hasTokenShape(value)) return false;
    // A sha or a uuid right after "token:" or "API_KEY=" is the token itself;
    // with words in between ("token id for the request:") it stays an identifier.
    // ULIDs are ordi's own ids and stay.
    return !isIdentifier(value) || (!g.extra && !isUlid(value));
  }
  // `pass:` and `pw:` only right before their separator, and never before a word or a count ("Pass: 125").
  if (SHORT_LABELS.has(g.pw!.toLowerCase()) && (!g.assign || g.extra || (!v.quoted && isPlainWord(value)) || /^\d{1,5}$/.test(value))) return false;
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
    const before = text[(m.index ?? 0) - 1];
    // `?token=…&x=1` in a url: the parameter ends at the next one.
    if ((before === '?' || before === '&') && g.assign === '=' && !v.quoted) {
      const cut = v.value.search(/[&#]/);
      if (cut > 0) { v.value = v.value.slice(0, cut); v.end = v.start + cut; v.after = ''; }
    }
    if (acceptLabelled(g, v, before === '.')) found.push({ kind: 'labelled secret', start: v.start, end: v.end });
  }
  return found;
};

// ── Command lines ──
// `--password=X`, `--password X`, `--api-token X`; `mysql -pX`, `curl -u user:X`, `sshpass -p 'X'`.

const CLI_PASSWORD = String.raw`password|passwd|passphrase|pass|pwd`;
const CLI_KEY = String.raw`token|secret|api[-_]?key|apikey|access[-_]?key|secret[-_]?key|private[-_]?key`;
/** A long flag at the start of an argument; `--no-password` and `--password-file` are not followed by a value. */
const CLI_FLAG = new RegExp(
  String.raw`(?<![^\s"'\x60(])--(?!no-)(?:[A-Za-z0-9]+[-_])*(?:(?<pw>${CLI_PASSWORD})|(?<key>${CLI_KEY}))(?<sep>=|[ \t]+)(?=[^\s-])`,
  'gi',
);

/** A command, then within the same command line the flag whose value is a password. */
const COMMAND_FLAGS: RegExp[] = [
  // mysql takes the password glued to -p; `-p db` asks for it and names the database.
  /(?<![\w-])(?:mysql|mysqldump|mysqladmin|mariadb|mariadb-dump)(?![\w-])[^\n|;&]{0,300}?[ \t]-p(?=[^\s-])/g,
  /(?<![\w-])sshpass(?![\w-])[^\n|;&]{0,300}?[ \t]-p(?:[ \t]+)?(?=[^\s-])/g,
];
const CURL_USER = /(?<![\w-])curl(?![\w-])[^\n|;&]{0,300}?[ \t](?:-u|--user)(?:[ \t]+|=)(?=[^\s-])/g;

function acceptCommandValue(v: Omit<Value, 'nextLine'>, key: boolean, spaced: boolean): boolean {
  const value = v.value.trim();
  if (isOrdinaryValue(v, true) || value.length < 3) return false;
  if (key) return hasTokenShape(value) && !isUlid(value);
  // `--password X` with a space: in prose ("use the --password flag") only a value with a digit or a symbol.
  return v.quoted || !spaced || !isPlainWord(value);
}

const findCommandLines: Finder = (text) => {
  const found: PastedSecret[] = [];
  for (const m of text.matchAll(CLI_FLAG)) {
    const v = readToken(text, (m.index ?? 0) + m[0].length);
    const g = m.groups ?? {};
    if (v && acceptCommandValue(v, g.key !== undefined, g.sep !== '=')) found.push({ kind: 'command-line secret', start: v.start, end: v.end });
  }
  for (const re of COMMAND_FLAGS) {
    for (const m of text.matchAll(re)) {
      const v = readToken(text, (m.index ?? 0) + m[0].length);
      if (v && acceptCommandValue(v, false, false)) found.push({ kind: 'command-line secret', start: v.start, end: v.end });
    }
  }
  for (const m of text.matchAll(CURL_USER)) {
    const v = readToken(text, (m.index ?? 0) + m[0].length);
    const colon = v ? v.value.indexOf(':') : -1;
    if (!v || colon < 1) continue;
    const secret = { ...v, start: v.start + colon + 1, value: v.value.slice(colon + 1), quoted: false };
    if (secret.value && !isOrdinaryValue(secret, true)) found.push({ kind: 'command-line secret', start: secret.start, end: v.end });
  }
  return found;
};

// ── Markdown credential tables ──
// | Service | Login | Password |
// |---------|-------|----------|
// | Admin   | admin | Fake-77  |

const HEADER_LABEL = new RegExp(String.raw`^(?:(?<pw>${PASSWORD_LABEL})|(?<pin>${PIN_LABEL})|(?<key>${KEY_LABEL}))$`, 'iu');

interface Cell { start: number; end: number }

/** The cells of a table row starting at `at`, by offset in the text; null when the line is not a row. */
function tableCells(text: string, at: number, end: number): Cell[] | null {
  let i = at;
  while (i < end && (text[i] === ' ' || text[i] === '\t')) i++;
  if (text[i] !== '|') return null;
  const cells: Cell[] = [];
  let from = i + 1;
  for (i = from; i < end; i++) {
    if (text[i] === '\\') { i++; continue; }
    if (text[i] === '|') { cells.push({ start: from, end: i }); from = i + 1; }
  }
  if (text.slice(from, end).trim()) cells.push({ start: from, end });
  return cells;
}

/** A cell's text without the spaces, emphasis and code ticks around it, by offset. */
function cellValue(text: string, c: Cell): Cell {
  let { start, end } = c;
  while (start < end && /[\s*_`]/.test(text[start]!)) start++;
  while (end > start && /[\s*_`]/.test(text[end - 1]!)) end--;
  return { start, end };
}

/** Words that open a cell saying where the password is: "see 1Password", "ask Olena", "in the vault". */
const REFERENCE_WORDS = new Set(['see', 'ask', 'in', 'use', 'check', 'from', 'stored', 'via', 'див.', 'дивись', 'див', 'питай', 'спитай', 'запитай', 'у', 'в']);
const PASSWORD_MANAGER = /^(?:1Password|Bitwarden|LastPass|KeePass(?:XC)?|Dashlane|Vaultwarden)$/i;

/** A cell that points to the password rather than holding it. */
function isCellReference(value: string): boolean {
  if (PASSWORD_MANAGER.test(value)) return true;
  const space = value.search(/[ \t]/);
  if (space < 0) return false;
  const first = value.slice(0, space).toLowerCase();
  return REFERENCE_WORDS.has(first) || PLACEHOLDER_WORDS.has(first) || isStatusWord(first);
}

const findTables: Finder = (text) => {
  const found: PastedSecret[] = [];
  const lines: Cell[] = [];
  for (let at = 0; at <= text.length;) {
    const nl = text.indexOf('\n', at);
    const end = nl === -1 ? text.length : nl;
    lines.push({ start: at, end: text[end - 1] === '\r' ? end - 1 : end });
    if (nl === -1) break;
    at = nl + 1;
  }
  for (let l = 0; l + 1 < lines.length; l++) {
    const header = tableCells(text, lines[l]!.start, lines[l]!.end);
    if (!header) continue;
    const rule = tableCells(text, lines[l + 1]!.start, lines[l + 1]!.end);
    if (!rule || !rule.every((c) => /^\s*:?-+:?\s*$/.test(text.slice(c.start, c.end)))) continue;
    const columns: { index: number; kind: 'pw' | 'pin' | 'key' }[] = [];
    header.forEach((c, index) => {
      const v = cellValue(text, c);
      const g = HEADER_LABEL.exec(text.slice(v.start, v.end).replace(/:$/, ''))?.groups;
      if (g) columns.push({ index, kind: g.pin !== undefined ? 'pin' : g.key !== undefined ? 'key' : 'pw' });
    });
    if (!columns.length) continue;
    // The columns are in index order: a row reads only the columns it has, so the work is the
    // size of the rows, not columns × rows (a wide header over many short rows).
    let r = l + 2;
    for (; r < lines.length; r++) {
      const row = tableCells(text, lines[r]!.start, lines[r]!.end);
      if (!row) break;
      for (const { index, kind } of columns) {
        if (index >= row.length) break;
        const { start, end } = cellValue(text, row[index]!);
        const value = text.slice(start, end);
        const v = { start, end, value, quoted: false, line: value, after: '' };
        if (value.length < 3 || isOrdinaryValue(v, false) || isCellReference(value)) continue;
        if (kind === 'pin' ? !/^\d{4,8}$/.test(value) : kind === 'key' ? !hasTokenShape(value) : false) continue;
        found.push({ kind: 'table secret', start, end });
      }
    }
    l = r - 1;
  }
  return found;
};

// ── Ukrainian credential lines without a separator ──
// "пароль Fake-Pass-77", "пароль від адмінки kotik2024",
// "логін-пароль: admin / Fake-Pass-77". Narrow on purpose: the value must
// read like a password, and the words before it must be plain words.

const UA_PASSWORD_HEAD = new RegExp(String.raw`${NOT_WORD_BEFORE}парол(?:ь|я)${LABEL_END}`, 'giu');
const UA_PIN = new RegExp(String.raw`${NOT_WORD_BEFORE}(?:пін-?код|pin-код|пін)[ \t]+(?<secret>\d{4,8})(?![\p{L}\p{N}])`, 'giud');
/**
 * A login and a password as a pair: "логін-пароль admin Fake-77", and after
 * a label that says it is credentials, "creds: admin/Fake-77", "доступи: admin / Fake-77".
 */
const PAIR_HEAD = new RegExp(
  String.raw`${NOT_WORD_BEFORE}(?:(?<ua>логін(?:[-/]|[ \t]+(?:і|та|\/)[ \t]+)пароль)|(?<cred>creds|credentials?|доступи|доступ))${LABEL_END}`
  + String.raw`[*_\x60]*(?<colon>[ \t]*[:=—–-])?`,
  'giu',
);
/** Labels whose pair may have a plain word for a password: they cannot mean anything else. */
const PAIR_ONLY_LABELS = new Set(['creds', 'доступи']);
const UA_PREPOSITIONS = new Set(['від', 'до', 'для']);
/** "пароль від адмінки в 1Password": where the password is kept, not the password. */
const UA_SENTENCE_WORDS = new Set(['в', 'у', 'на', 'з', 'із', 'зі', 'через', 'є', 'не', 'вже', 'ще', 'та', 'і', 'й', 'або', 'чи']);

/** A bare value that can only be a password: no spaces, a digit or a symbol, long enough. */
function readsLikePassword(value: string): boolean {
  if (value.length < 6 || isPlainWord(value) || isPlaceholder(value) || isStatusWord(value) || isIdentifier(value)) return false;
  if (isTaskRef(value) || isVersion(value) || isAddress(value)) return false;
  if (/^\d+(?:[.,:/-]\d+)+$/.test(value)) return false; // a date, a time
  return /^[^\s]+$/.test(value) && !/^[a-z][a-z0-9+.-]*:\/\//i.test(value) && !/^[\p{L}]+[.,;:!?]$/u.test(value);
}

const findUkrainianLines: Finder = (text) => {
  const found: PastedSecret[] = [];
  for (const m of text.matchAll(UA_PASSWORD_HEAD)) {
    const base = (m.index ?? 0) + m[0].length;
    // Walk the words: an optional "від/до/для" and up to three plain words,
    // past an email or a domain ("від пошти olena@kdn.agency"), then the value.
    const tokens: RegExpExecArray[] = [];
    const word = /[ \t]+(\S+)/y;
    const line = lineFrom(text, base).slice(0, 200);
    for (let t = word.exec(line); t && tokens.length < 7; t = word.exec(line)) tokens.push(t);
    const tok = (i: number): string => tokens[i]![1]!;
    let i = 0;
    if (tokens[0] && UA_PREPOSITIONS.has(tok(0).toLowerCase())) {
      i = 1;
      while (i < tokens.length && i <= 3 && /^[\p{L}\p{N}_.@/-]+$/u.test(tok(i)) && !readsLikePassword(tok(i)) && !isAddress(trimValue(tok(i)))) i++;
    }
    while (i < tokens.length && isAddress(trimValue(tok(i)))) i++;
    const t = tokens[i];
    if (!t || tokens.slice(0, i).some((w) => UA_SENTENCE_WORDS.has(w[1]!.toLowerCase()))) continue;
    const value = trimValue(t[1]!);
    if (!readsLikePassword(value)) continue;
    const start = base + t.index! + t[0].length - t[1]!.length;
    found.push({ kind: 'password line', start, end: start + value.length });
  }
  for (const m of text.matchAll(UA_PIN)) {
    const [start, end] = m.indices!.groups!.secret!;
    found.push({ kind: 'pin line', start, end });
  }
  for (const m of text.matchAll(PAIR_HEAD)) {
    const g = m.groups ?? {};
    // "credentials" in a sentence is not a label: it takes a separator.
    if (g.cred && !g.colon) continue;
    const base = (m.index ?? 0) + m[0].length;
    const line = lineFrom(text, base);
    // One alternative per separator: spaces around `/`, `:` or `,`, or spaces alone, never both from the same run.
    const pair = /^[*_]*[ \t]*(?:[:=—–-][*_]*[ \t]*)?["'`]?(?<login>[^\s/:"'`,]+)["'`]?(?:[ \t]*(?<sep>[/:,])|[ \t])[ \t]*["'`]?(?<pw>[^\s"'`]+)/d.exec(line);
    if (!pair?.groups || UA_PREPOSITIONS.has(pair.groups.login!.toLowerCase())) continue;
    const value = trimValue(pair.groups.pw!);
    const sep = pair.groups.sep;
    if (g.cred && sep !== '/' && sep !== ':') continue;
    const plainAllowed = g.ua ? sep !== undefined : PAIR_ONLY_LABELS.has(g.cred!.toLowerCase());
    if (value.length < 3 || isPlaceholder(value) || isStatusWord(value) || isTaskRef(value) || (!plainAllowed && isPlainWord(value))) continue;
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
/** A split head has at least 8 key characters after its prefix: `AKIA` alone or `npm_` ends a line in prose and in `.env` files. */
const SPLIT_KEY_HEAD = new RegExp(String.raw`(?<![A-Za-z0-9_-])(?:${KEY_PREFIX})[A-Za-z0-9_-]{8,}(?=[ \t]*\r?\n)`, 'g');
const MAX_KEY_LINES = 8;

/**
 * A continuation line of a key: nothing but key characters with `=` only as
 * padding at the end, not a word ("Thanks"), and not the next `.env` line
 * (`AWS_SECRET_ACCESS_KEY=`, `NODE_ENV=development`).
 */
const isKeyContinuation = (line: string): boolean =>
  /^[A-Za-z0-9_\-+/]{8,}={0,2}$/.test(line)
  && !/^[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+=/.test(line)
  && (hasDigit(line) || /[-_+/=]/.test(line) || line.length >= 16);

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

// ── PEM private keys ──

/** A BEGIN line on its own: `-----BEGIN … PRIVATE KEY-----` in a sentence is someone talking about the format. */
const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----(?=[ \t]*\r?\n)/g;
const PEM_END = /^-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;
const PEM_BODY = /^[A-Za-z0-9+/=]+$/;
/** `Proc-Type: 4,ENCRYPTED`, `DEK-Info: …`, `Version: …`, and the blank line after them. */
const PEM_HEADER = /^[A-Za-z][A-Za-z0-9-]*:[ \t]/;

/** The whole line from `at`, without its line break. Each caller moves past it, so every character is read once. */
function wholeLine(text: string, at: number): string {
  const nl = text.indexOf('\n', at);
  const line = text.slice(at, nl === -1 ? text.length : nl);
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

/**
 * The block from BEGIN to END. A block cut off before its END ends at its last
 * base64 line, so a BEGIN line with prose after it takes nothing but itself and
 * the key lines; a BEGIN line not followed by a key line is not a key.
 */
const findPemKeys: Finder = (text) => {
  const found: PastedSecret[] = [];
  for (const m of text.matchAll(PEM_BEGIN)) {
    const start = m.index ?? 0;
    let p = (m.index ?? 0) + m[0].length;
    let end = -1;
    let body = false;
    let headers = false;
    for (;;) {
      const eol = text.indexOf('\n', p);
      if (eol === -1) break;
      const next = eol + 1;
      const raw = wholeLine(text, next);
      const line = raw.trim();
      const close = PEM_END.exec(line);
      if (close) {
        if (body) end = next + raw.indexOf(line) + close[0].length;
        break;
      }
      if (line && PEM_BODY.test(line)) { body = true; end = next + raw.indexOf(line) + line.length; }
      else if (!body && PEM_HEADER.test(line)) headers = true;
      else if (!body && headers && !line) { /* the blank line between the headers and the key */ }
      else break;
      p = next + raw.length;
    }
    if (body && end > start) found.push({ kind: 'private key', start, end });
  }
  return found;
};

/**
 * Provider key formats: a fixed prefix, then one character class. They are the
 * only rules that run on a line longer than LINE_CAP (see findPastedSecrets).
 */
const PROVIDER_FINDERS: Finder[] = [
  regexFinder('api key', /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}/g, (g) => hasDigit(g.match ?? '')),
  regexFinder('github token', /(?<![A-Za-z0-9_])(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g),
  regexFinder('gitlab token', /(?<![A-Za-z0-9_])glpat-[A-Za-z0-9_-]{20,}/g),
  regexFinder('slack token', /(?<![A-Za-z0-9_])xox[abeoprs]-[A-Za-z0-9-]{10,}/g),
  regexFinder('aws key', /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![0-9A-Za-z])/g),
  regexFinder('google key', /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{30,}/g),
  regexFinder('stripe key', /(?<![A-Za-z0-9_])(?:(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{10,}|whsec_[0-9A-Za-z]{20,})/g),
  regexFinder('npm token', /(?<![A-Za-z0-9_])npm_[A-Za-z0-9]{30,}/g),
  regexFinder('sendgrid key', /(?<![A-Za-z0-9_-])SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g),
  // A Telegram bot token: the bot's id, a colon, 35 characters.
  regexFinder('telegram bot token', /(?<![\w:-])\d{8,10}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g, (g) => /[A-Za-z]/.test(g.match ?? '')),
  // Webhook urls carry their credential in the path; the host stays, so the text still says what it was.
  regexFinder('slack webhook', /hooks\.slack\.com\/(?:services|workflows|triggers)\/(?<secret>[A-Za-z0-9_/-]{16,})/gd),
  regexFinder('discord webhook', /discord(?:app)?\.com\/api\/webhooks\/(?<secret>\d{5,}\/[A-Za-z0-9_-]{20,})/gd),
  regexFinder('jwt', /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{10,}/g),
];

const FINDERS: Finder[] = [
  ...PROVIDER_FINDERS,
  findPemKeys,
  findSplitKeys,
  // Authorization headers and bare bearer tokens.
  regexFinder(
    'authorization header',
    /(?<![A-Za-z0-9_-])(?:proxy-)?authorization["']?\s*[:=]\s*["']?(?:bearer|basic|token|digest)\s+(?<secret>[^\s"',;]{8,})/gid,
    // `Basic ${btoa(user + ':' + pass)}`: an expression that builds the header, not a token.
    (g) => {
      const v = trimValue(g.secret ?? '');
      return !isPlaceholder(v) && !v.startsWith('${') && !v.includes('(');
    },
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
    (g) => {
      const v = trimValue(g.secret ?? '');
      return v.length >= 8 && hasDigit(v) && /[A-Za-z]/.test(v) && !isPlaceholder(v) && !isIdentifier(v) && !isTaskRef(v);
    },
  ),
  findLabelled,
  findCommandLines,
  findTables,
  findUkrainianLines,
];

/**
 * Lines longer than this are read by PROVIDER_FINDERS alone. Ordinary task
 * text (prose, `.env` files, code, tables) has lines well under it; a longer
 * one is minified code, a data dump or a run of one character.
 */
const LINE_CAP = 4096;

/** The rules over `[from, to)` of the text, with offsets in the whole text. */
function runFinders(finders: Finder[], text: string, from: number, to: number, out: PastedSecret[]): void {
  if (to <= from) return;
  const part = from === 0 && to === text.length ? text : text.slice(from, to);
  for (const find of finders) {
    for (const f of find(part)) out.push({ kind: f.kind, start: f.start + from, end: f.end + from });
  }
}

/**
 * Where the text holds what looks like a secret, in order, without overlaps.
 *
 * The guard against super-linear rules: every rule's work is bounded by the
 * line it reads. The text is cut into runs of consecutive lines of at most
 * LINE_CAP characters, and all the rules read each run, so the rules that span
 * lines (PEM blocks, split keys, a value on the line after its label, tables)
 * see what they need. A rule that backtracks within a line therefore costs at
 * most LINE_CAP² per line, whatever the text's length. A longer line is read
 * only by the provider-key rules, which start at a fixed prefix and take one
 * character class, and so are linear on any input.
 */
export function findPastedSecrets(text: string): PastedSecret[] {
  const found: PastedSecret[] = [];
  let runStart = 0;
  for (let at = 0; at < text.length;) {
    const nl = text.indexOf('\n', at);
    const end = nl === -1 ? text.length : nl;
    if (end - at > LINE_CAP) {
      runFinders(FINDERS, text, runStart, at, found);
      runFinders(PROVIDER_FINDERS, text, at, end, found);
      runStart = end;
    }
    at = end + 1;
  }
  runFinders(FINDERS, text, runStart, text.length, found);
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
