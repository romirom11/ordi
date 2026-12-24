/** The assistant's Markdown as Telegram messages (plan 2026-12-24-006, KTD9): tags that always match, nothing of the text read as markup, parts Telegram takes. */
import { describe, expect, it } from 'vitest';
import { renderTelegram } from '../domains/messengers/telegram/render';

const APP = 'https://ordi.example.test';
const one = (md: string) => { const parts = renderTelegram(md, APP); expect(parts).toHaveLength(1); return parts[0]!; };

/** Every tag closed in the reverse order it was opened, and only tags Telegram knows. */
function balanced(html: string): boolean {
  const open: string[] = [];
  for (const [, close, name] of html.matchAll(/<(\/?)([a-z]+)(?:\s[^>]*)?>/g)) {
    if (!['b', 'i', 's', 'u', 'code', 'pre', 'a', 'blockquote'].includes(name!)) return false;
    if (!close) open.push(name!);
    else if (open.pop() !== name) return false;
  }
  return !open.length;
}

describe('one message', () => {
  it('draws what Telegram can', () => {
    const { html } = one('**bold** and *it* and `a < b` and [WEB-1](/projects/WEB/1)');
    expect(html).toContain('<b>bold</b>');
    expect(html).toContain('<i>it</i>');
    expect(html).toContain('<code>a &lt; b</code>');
    expect(html).toContain(`<a href="${APP}/projects/WEB/1">WEB-1</a>`);
  });

  it('keeps the text\'s own angle brackets and ampersands as text', () => {
    const { html, plain } = one('R&D <b>not bold</b> <script>x</script> 1 < 2');
    expect(html).not.toMatch(/<script|<b>not/);
    expect(html).toContain('R&amp;D');
    expect(plain).toContain('R&D');
    expect(plain).toContain('1 < 2');
  });

  it('links to the web only: another scheme stays words', () => {
    for (const url of ['javascript:alert(1)', 'tg://resolve?domain=x', 'data:text/html,x']) {
      expect(one(`[press](${url})`).html).not.toContain('href');
    }
    expect(one('[x](https://a.test/?q="><b>)').html).not.toContain('"><b>');
  });

  it('writes a heading, a list and a table without markup Telegram refuses', () => {
    const { html, plain } = one('# Today\n\n1. First\n2. Second\n   - inner\n\n| Task | Who |\n|---|---|\n| WEB-1 | Ann |');
    expect(balanced(html)).toBe(true);
    expect(plain).toMatch(/Today[\s\S]*1\. First[\s\S]*2\. Second[\s\S]*inner/);
    expect(plain).toContain('WEB-1');
    expect(plain).toContain('Ann');
    expect(html).not.toContain('|---|');
  });
});

describe('a long answer', () => {
  const LIMIT = 4096;
  const check = (md: string) => {
    const parts = renderTelegram(md, APP);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) {
      expect(p.html.length).toBeLessThanOrEqual(LIMIT);
      expect(p.plain.length).toBeLessThanOrEqual(LIMIT);
      expect(p.plain.trim()).not.toBe('');
      expect(balanced(p.html), p.html.slice(0, 200)).toBe(true);
      // No half of an emoji at either end.
      expect(p.plain).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
    }
    return parts;
  };

  it('is cut between blocks, with nothing lost', () => {
    const words = Array.from({ length: 1500 }, (_, i) => `word${i}`);
    const md = Array.from({ length: 30 }, (_, i) => words.slice(i * 50, i * 50 + 50).join(' ')).join('\n\n');
    expect(check(md).map((p) => p.plain).join(' ').split(/\s+/)).toEqual(words);
  });

  it('is cut inside bold, code and one endless word, with the tags closed and opened again', () => {
    check(`**${'bold words '.repeat(900)}**`);
    check(`\`\`\`\n${'const a = 1 < 2;\n'.repeat(500)}\`\`\``);
    check('🙂'.repeat(5000));
    check('&'.repeat(6000));
  });
});
