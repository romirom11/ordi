/**
 * The editor's checks on a publication's text (plan 2026-11-30-001, KD9):
 * each part against the network's character limit, and the whole text
 * against what the brand card bans. The web editor and the API (and through
 * it the MCP write tools) run this one function, so a person and an agent
 * see the same warnings. Warnings never block saving: a person decides at
 * review.
 */

export type ContentTextWarningKind = 'too_long' | 'banned_symbol' | 'banned_word' | 'never_mention';

export interface ContentTextWarning {
  kind: ContentTextWarningKind;
  /** The part it is about, counted from 0 as in the parts array. */
  part: number;
  /** The offending text as the part has it: the banned symbol or word, or for too_long the part's length. */
  text: string;
  /** too_long: the part's length and the network's limit, in Unicode code points. */
  length?: number;
  limit?: number;
  /** One sentence for a person or an agent, naming the part from 1. */
  message: string;
}

export interface ContentTextNetwork {
  name?: string;
  /** Characters per part; null: no limit. */
  charLimit: number | null;
}

export interface ContentTextBrand {
  bannedSymbols?: readonly string[];
  bannedWords?: readonly string[];
  neverMention?: readonly string[];
}

/** A part's length as networks count it: Unicode code points, so an emoji or a Cyrillic letter is one. */
export function contentTextLength(text: string): number {
  let n = 0;
  for (const _ of text) n += 1;
  return n;
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const WORDLIKE = /^[\p{L}\p{N}_]/u;
const WORDLIKE_END = /[\p{L}\p{N}_]$/u;

/**
 * A term matched case-insensitively. A term that begins and ends with a
 * letter or digit is matched as a whole word, so "AI" does not flag "said";
 * one that does not ("C++", "#ad") is matched wherever it appears.
 */
function termPattern(term: string): RegExp {
  const before = WORDLIKE.test(term) ? '(?<![\\p{L}\\p{N}_])' : '';
  const after = WORDLIKE_END.test(term) ? '(?![\\p{L}\\p{N}_])' : '';
  return new RegExp(`${before}${escapeRegExp(term)}${after}`, 'iu');
}

const terms = (xs: readonly string[] | undefined): string[] =>
  [...new Set((xs ?? []).map((x) => x.trim()).filter(Boolean))];

/**
 * Every warning the text earns, part by part in order: its length first, then
 * banned symbols (matched literally), banned words, and things never to mention.
 * One warning per term per part, quoting the text as the part writes it.
 */
export function checkContentText(
  parts: ReadonlyArray<{ body: string }>,
  network: ContentTextNetwork | null | undefined,
  brand: ContentTextBrand | null | undefined,
): ContentTextWarning[] {
  const out: ContentTextWarning[] = [];
  const symbols = terms(brand?.bannedSymbols);
  const words = terms(brand?.bannedWords).map((t) => ({ t, re: termPattern(t) }));
  const never = terms(brand?.neverMention).map((t) => ({ t, re: termPattern(t) }));
  const limit = network?.charLimit ?? null;
  const where = network?.name ? `${network.name} allows` : 'the network allows';
  parts.forEach(({ body }, part) => {
    const n = part + 1;
    const length = contentTextLength(body);
    if (limit !== null && length > limit) {
      out.push({ kind: 'too_long', part, text: String(length), length, limit, message: `Part ${n} has ${length} characters; ${where} ${limit}.` });
    }
    for (const s of symbols) {
      if (body.includes(s)) out.push({ kind: 'banned_symbol', part, text: s, message: `Part ${n} uses "${s}", which the brand bans.` });
    }
    for (const { re } of words) {
      const m = re.exec(body);
      if (m) out.push({ kind: 'banned_word', part, text: m[0], message: `Part ${n} uses the banned word "${m[0]}".` });
    }
    for (const { re } of never) {
      const m = re.exec(body);
      if (m) out.push({ kind: 'never_mention', part, text: m[0], message: `Part ${n} mentions "${m[0]}", which the brand never mentions.` });
    }
  });
  return out;
}

/**
 * JSON with object keys sorted at every level, so one value has one text –
 * what the approval snapshot's hash is taken over (KD7). Arrays keep their
 * order; undefined members are dropped, as JSON.stringify drops them.
 */
export function canonicalJson(value: unknown): string {
  const norm = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(norm);
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      const o = v as Record<string, unknown>;
      return Object.fromEntries(Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => [k, norm(o[k])]));
    }
    return v;
  };
  return JSON.stringify(norm(value));
}
