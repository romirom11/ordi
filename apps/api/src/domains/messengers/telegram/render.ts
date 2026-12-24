/**
 * An answer as Telegram's HTML (plan 2026-12-24-006, KTD9). What the Markdown
 * means and where a long answer is cut is in ../markdown.ts.
 */
import type { Line, OutboundText } from '../adapter';
import { piecesOf, plainOf, renderMarkdown, type Piece } from '../markdown';

/** Telegram takes 4096 UTF-16 units after it has read the tags; counted with them, a message is always under it. */
export const MESSAGE_LIMIT = 4096;

const escape = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const attribute = (text: string): string => escape(text).replace(/"/g, '&quot;');

function draw(content: readonly Piece[]): OutboundText {
  let html = '';
  for (const p of content) {
    const said = escape(p.text);
    // Telegram refuses an empty entity: a tag goes only around something to read.
    if (p.text.trim()) {
      const styled = `${p.styles.map((s) => `<${s}>`).join('')}${said}${[...p.styles].reverse().map((s) => `</${s}>`).join('')}`;
      html += p.href ? `<a href="${attribute(p.href)}">${styled}</a>` : styled;
    } else html += said;
  }
  return { html, plain: plainOf(content) };
}

export const composeTelegram = (lines: readonly Line[]): OutboundText => draw(piecesOf(lines));
export const renderTelegram = (markdown: string, appUrl: string): OutboundText[] => renderMarkdown(markdown, appUrl, { limit: MESSAGE_LIMIT, draw });
