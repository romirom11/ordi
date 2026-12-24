/**
 * An answer as Slack's mrkdwn (docs.slack.dev/messaging/formatting-message-text).
 * What the Markdown means and where a long answer is cut is in ../markdown.ts.
 *
 * Slack reads only three characters as control: & < >. Escaped, a text cannot
 * mention anybody or pose as a link. The marks of its styles have no escape:
 * a pair that would style a text is broken with a character nobody sees.
 */
import type { Line, OutboundText } from '../adapter';
import { piecesOf, plainOf, renderMarkdown, type Piece, type Style } from '../markdown';

/** Slack asks to keep a text under 4000 characters, and may cut a longer one in two. */
export const MESSAGE_LIMIT = 3900;

const escape = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const MARK: Record<Exclude<Style, 'pre'>, string> = { b: '*', i: '_', s: '~', code: '`' };
/** An opening mark with a closing one behind it on the same line. */
const PAIR = /(?<![\p{L}\p{N}])([*_~`])(?=[^\s](?:[^\n]*?[^\s])??\1(?![\p{L}\p{N}]))/gu;
const ADDRESS = /https?:\/\/[^\s<>]*[^\s<>.,;:!?)\]}'"»]/g;
const link = (href: string, label?: string): string => {
  const to = escape(href).replace(/\|/g, '%7C');
  return label === undefined ? `<${to}>` : `<${to}|${label}>`;
};

const unstyled = (text: string): string => escape(text.replace(PAIR, '$1\u200B'));
/** Text as it is, its addresses made links: Slack is told not to look for any itself. */
function said(text: string): string {
  let out = '';
  let at = 0;
  for (const m of text.matchAll(ADDRESS)) {
    out += unstyled(text.slice(at, m.index)) + link(m[0]);
    at = m.index + m[0].length;
  }
  return out + unstyled(text.slice(at));
}

const isWord = (c: string | undefined): boolean => !!c && /[\p{L}\p{N}]/u.test(c);

function draw(content: readonly Piece[]): OutboundText {
  let html = '';
  content.forEach((p, i) => {
    const [, before = '', core = '', after = ''] = /^(\s*)([\s\S]*?)(\s*)$/.exec(p.text)!;
    if (!core) { html += p.text; return; }
    if (p.styles.includes('pre')) {
      // Its first line may be indented.
      html += p.text.includes('```') ? escape(p.text) : `\`\`\`\n${escape(p.text)}\n\`\`\``;
      return;
    }
    const code = p.styles.includes('code');
    // A style holds only when nothing of a word touches its marks, and its own mark is not inside.
    const alone = !(!before && isWord([...(content[i - 1]?.text ?? '')].at(-1))) && !(!after && isWord([...(content[i + 1]?.text ?? '')][0]));
    const marks = alone ? p.styles.flatMap((s) => (s === 'pre' || core.includes(MARK[s]) || core.includes('\n') ? [] : [MARK[s]])) : [];
    const words = code && marks.length ? escape(core) : p.href ? unstyled(core) : said(core);
    const inside = p.href ? link(p.href, core === p.href ? undefined : words.replace(/\s+/g, ' ')) : words;
    html += `${before}${marks.join('')}${inside}${[...marks].reverse().join('')}${after}`;
  });
  return { html, plain: plainOf(content) };
}

export const composeSlack = (lines: readonly Line[]): OutboundText => draw(piecesOf(lines));
export const renderSlack = (markdown: string, appUrl: string): OutboundText[] => renderMarkdown(markdown, appUrl, { limit: MESSAGE_LIMIT, draw });
