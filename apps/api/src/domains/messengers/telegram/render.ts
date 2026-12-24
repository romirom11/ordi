/**
 * An answer's Markdown as Telegram's HTML (plan 2026-12-24-006, KTD9): bold,
 * italic, strikethrough, code, links; headings as bold lines, lists and
 * tables as lines. Everything else is text, escaped.
 *
 * The answer becomes a flat run of styled pieces first and is cut there, so a
 * message never ends inside a tag: each one opens and closes its own.
 */
import type { Line, OutboundText } from '../adapter';

/** Telegram takes 4096 UTF-16 units after it has read the tags; counted with them, a message is always under it. */
export const MESSAGE_LIMIT = 4096;

type Style = 'b' | 'i' | 's' | 'code' | 'pre';
interface Piece { text: string; styles: readonly Style[]; href: string | null }

const escape = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const attribute = (text: string): string => escape(text).replace(/"/g, '&quot;');

/** The address a link leads to, or null when it is not one a messenger may open. */
function safeHref(raw: string, appUrl: string): string | null {
  const target = raw.trim();
  try {
    const url = target.startsWith('/') && !target.startsWith('//') ? new URL(`${appUrl.replace(/\/+$/, '')}${target}`) : new URL(target);
    return ['https:', 'http:', 'mailto:'].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * One token of inline Markdown at a time. A link's address may hold one level
 * of brackets. Emphasis needs a character against its marks, so "2 * 3" and
 * snake_case stay as they are.
 */
const INLINE = new RegExp([
  '\\\\([\\\\`*_{}\\[\\]()#+\\-.!~|>])', // 1: an escaped character
  '(`+)([^`]|[^`][\\s\\S]*?[^`])\\2(?!`)', // 2, 3: code
  '!?\\[((?:[^\\[\\]\\\\]|\\\\.|\\[[^\\[\\]]*\\])*)\\]\\(\\s*<?((?:[^\\s()<>]|\\([^\\s()]*\\))*)>?(?:\\s+"[^"]*")?\\s*\\)', // 4, 5: a link or an image
  '\\*\\*(?=\\S)([\\s\\S]*?\\S)\\*\\*(?!\\*)', // 6: bold
  '(?<![\\p{L}\\p{N}_])__(?=\\S)([\\s\\S]*?\\S)__(?![\\p{L}\\p{N}_])', // 7: bold
  '~~(?=\\S)([\\s\\S]*?\\S)~~', // 8: struck
  '\\*(?=[^\\s*])([^*]*?[^\\s*])\\*(?!\\*)', // 9: italic
  '(?<![\\p{L}\\p{N}_])_(?=[^\\s_])([^_]*?[^\\s_])_(?![\\p{L}\\p{N}_])', // 10: italic
  '<(https?:\\/\\/[^\\s<>]+)>', // 11: a bare address in brackets
].join('|'), 'gu');

function inline(text: string, styles: readonly Style[], href: string | null, appUrl: string, depth = 0): Piece[] {
  const out: Piece[] = [];
  const plain = (t: string) => { if (t) out.push({ text: t, styles, href }); };
  if (depth > 6) { plain(text); return out; }
  const within = (t: string, style: Style) => out.push(...inline(t, styles.includes(style) ? styles : [...styles, style], href, appUrl, depth + 1));
  let at = 0;
  for (const m of text.matchAll(INLINE)) {
    plain(text.slice(at, m.index));
    at = m.index + m[0].length;
    const bold = m[6] ?? m[7];
    const italic = m[9] ?? m[10];
    if (m[1] !== undefined) plain(m[1]);
    else if (m[3] !== undefined) out.push({ text: m[3], styles: ['code'], href: null });
    else if (m[5] !== undefined) out.push(...inline(m[4]?.trim() ? m[4] : m[5], styles, safeHref(m[5], appUrl) ?? href, appUrl, depth + 1));
    else if (bold !== undefined) within(bold, 'b');
    else if (m[8] !== undefined) within(m[8], 's');
    else if (italic !== undefined) within(italic, 'i');
    else if (m[11] !== undefined) out.push({ text: m[11], styles, href: safeHref(m[11], appUrl) ?? href });
  }
  plain(text.slice(at));
  return out;
}

const isTableRule = (line: string): boolean => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line);
const cells = (line: string): string[] => line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim());
const bare = (text: string): Piece => ({ text, styles: [], href: null });

/** The whole answer as pieces: blocks become lines. */
function pieces(markdown: string, appUrl: string): Piece[] {
  const out: Piece[] = [];
  const line = (content: Piece[]) => out.push(...content, bare('\n'));
  const say = (text: string, styles: readonly Style[] = []) => inline(text, styles, null, appUrl);
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]!;
    const fence = /^\s*(`{3,}|~{3,})/.exec(raw);
    if (fence) {
      const body: string[] = [];
      for (i += 1; i < lines.length && !lines[i]!.trim().startsWith(fence[1]!); i += 1) body.push(lines[i]!);
      if (body.length) line([{ text: body.join('\n'), styles: ['pre'], href: null }]);
      continue;
    }
    const heading = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(raw);
    if (heading) { line(say(heading[1]!, ['b'])); continue; }
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(raw)) { line([]); continue; }
    if (raw.includes('|') && lines[i + 1] !== undefined && isTableRule(lines[i + 1]!)) {
      // A phone has no room for columns: each row is a line, its cells named by the heading.
      const head = cells(raw);
      for (i += 2; i < lines.length && lines[i]!.includes('|'); i += 1) {
        const said = cells(lines[i]!).flatMap((cell, n) => {
          if (!cell) return [];
          if (n === 0) return say(cell, ['b']);
          return [bare(', '), ...(head[n] ? say(`${head[n]}: `) : []), ...say(cell)];
        });
        line([bare('• '), ...said]);
      }
      i -= 1;
      continue;
    }
    const item = /^(\s*)(?:[-*+]|(\d{1,9})[.)])\s+(?:\[([ xX])\]\s+)?(.*)$/.exec(raw);
    if (item) {
      const indent = '  '.repeat(Math.min(4, Math.floor(item[1]!.replace(/\t/g, '  ').length / 2)));
      const mark = item[3] !== undefined ? (item[3] === ' ' ? '☐ ' : '☑ ') : item[2] ? `${item[2]}. ` : '• ';
      line([bare(`${indent}${mark}`), ...say(item[4]!)]);
      continue;
    }
    const quote = /^\s{0,3}>\s?(.*)$/.exec(raw);
    line(quote ? say(quote[1]!, ['i']) : say(raw.trimEnd()));
  }
  return out;
}

function render(content: readonly Piece[]): OutboundText {
  let html = '';
  let plain = '';
  for (const p of content) {
    const said = escape(p.text);
    // Telegram refuses an empty entity: a tag goes only around something to read.
    if (p.text.trim()) {
      const styled = `${p.styles.map((s) => `<${s}>`).join('')}${said}${[...p.styles].reverse().map((s) => `</${s}>`).join('')}`;
      html += p.href ? `<a href="${attribute(p.href)}">${styled}</a>` : styled;
    } else html += said;
    plain += p.text;
  }
  // The addresses a plain message would otherwise lose, each once.
  const links = [...new Set(content.flatMap((p) => (p.href && p.text.trim() ? [p.href] : [])))].filter((href) => !plain.includes(href));
  return { html, plain: links.length ? `${plain}\n\n${links.join('\n')}` : plain };
}

/** ordi's own lines: what stands in them is text, whatever it looks like. */
export function composeTelegram(lines: readonly Line[]): OutboundText {
  return render(lines.flatMap((line, i): Piece[] => [
    ...(i ? [bare('\n')] : []),
    ...line.map((span) => ({ text: span.text, styles: [...(span.bold ? ['b' as const] : []), ...(span.italic ? ['i' as const] : [])], href: span.href ?? null })),
  ]));
}

/** Joins neighbours of one style, and drops blank lines beyond one and at the ends. */
function tidy(content: readonly Piece[]): Piece[] {
  const out: Piece[] = [];
  for (const p of content) {
    const last = out.at(-1);
    if (last && last.href === p.href && last.styles.join() === p.styles.join()) last.text += p.text;
    else out.push({ ...p });
  }
  for (const p of out) if (!p.styles.includes('pre')) p.text = p.text.replace(/\n{3,}/g, '\n\n');
  while (out.length && !out[0]!.text.trim()) out.shift();
  while (out.length && !out.at(-1)!.text.trim()) out.pop();
  if (!out.length) return out;
  // Its first line may be indented: only the empty lines before it go.
  out[0]!.text = out[0]!.text.replace(/^(?:[^\S\n]*\n)+/, '');
  out.at(-1)!.text = out.at(-1)!.text.trimEnd();
  return out.filter((p) => p.text);
}

/**
 * Where to end a message within the first `max` units: after a paragraph, a
 * line or a word, never inside a character. `joined`: something stands before
 * the text in this message, so taking none of it is fine too.
 */
function cutAt(text: string, max: number, joined: boolean): number {
  if (text.length <= max) return text.length;
  const head = text.slice(0, max);
  for (const mark of ['\n\n', '\n', ' ']) {
    const at = head.lastIndexOf(mark);
    // A cut near the start wastes the message: a rougher one further on is better.
    if (at > (joined ? 0 : max / 2)) return at + mark.length;
  }
  if (joined) return 0;
  const code = text.charCodeAt(max - 1);
  return code >= 0xd800 && code <= 0xdbff ? max - 1 : max;
}

/** The answer as messages, each a complete one under Telegram's limit. */
export function renderTelegram(markdown: string, appUrl: string): OutboundText[] {
  const out: OutboundText[] = [];
  let part: Piece[] = [];
  const size = (content: Piece[]) => { const r = render(content); return Math.max(r.html.length, r.plain.length); };
  const flush = () => {
    const content = tidy(part);
    if (content.length) out.push(render(content));
    part = [];
  };
  const queue = tidy(pieces(markdown, appUrl));
  while (queue.length) {
    const next = queue.shift()!;
    if (size([...part, next]) <= MESSAGE_LIMIT) { part.push(next); continue; }
    // As much of it as fits here: found by halving, since escaping makes a text longer than it reads.
    let low = 0;
    let high = next.text.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (size([...part, { ...next, text: next.text.slice(0, mid) }]) <= MESSAGE_LIMIT) low = mid;
      else high = mid - 1;
    }
    const at = cutAt(next.text, low, part.length > 0);
    if (at > 0) {
      part.push({ ...next, text: next.text.slice(0, at) });
      queue.unshift({ ...next, text: next.text.slice(at) });
    } else if (part.length) queue.unshift(next);
    // An address so long that nothing fits beside it: the words without it.
    else queue.unshift({ ...next, href: null });
    flush();
  }
  flush();
  return out;
}
