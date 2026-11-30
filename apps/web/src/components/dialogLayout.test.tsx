/**
 * Dialogs get their inner spacing from DialogBody and DialogFooter, not from
 * classes each dialog writes for itself – that is how ~80 dialogs had drifted
 * into half a dozen paddings, one of them none at all. The render tests pin
 * what the parts produce; the source scan keeps a dialog from padding itself
 * again.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DialogBody, DialogFooter } from './overlays';

describe('DialogBody', () => {
  it('pads its content and renders a form only when it submits', () => {
    const div = renderToStaticMarkup(<DialogBody><p>a</p></DialogBody>);
    expect(div).toMatch(/^<div class="px-4 pb-4 pt-1 space-y-3">/);
    const form = renderToStaticMarkup(<DialogBody onSubmit={() => {}}><p>a</p></DialogBody>);
    expect(form).toMatch(/^<form class="px-4 pb-4 pt-1 space-y-3">/);
  });

  it('scrolls when asked and takes layout classes without losing its padding', () => {
    const html = renderToStaticMarkup(<DialogBody scroll space="none" className="grid gap-6">x</DialogBody>);
    expect(html).toContain('class="px-4 pb-4 pt-1 max-h-[70vh] overflow-y-auto grid gap-6"');
  });
});

describe('DialogFooter', () => {
  it('right-aligns its actions and puts `start` at the far left', () => {
    const html = renderToStaticMarkup(<DialogFooter start={<span>hint</span>}><button>ok</button></DialogFooter>);
    expect(html).toBe('<div class="flex items-center justify-end gap-2 pt-1"><div class="mr-auto flex min-w-0 items-center gap-2"><span>hint</span></div><button>ok</button></div>');
  });

  it('becomes a bordered bar when divided', () => {
    expect(renderToStaticMarkup(<DialogFooter divided>x</DialogFooter>)).toContain('border-t border-border px-4 py-3');
  });
});

// Being moved to DialogBody in a follow-up, after a parallel change to them lands.
const PENDING = ['pages/Content.tsx', 'components/content/', 'components/crm/SocialTouches.tsx'];

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx$/.test(name) && !/\.test\.tsx$/.test(name) ? [path] : [];
  });
}

const SRC = join(__dirname, '..');
const PADDING = /(?:^|\s)-?(?:p|px|py|pt|pb|pl|pr)-\S+/;

describe('dialog sources', () => {
  const files = sources(SRC)
    .map((path) => ({ rel: relative(SRC, path), text: readFileSync(path, 'utf8') }))
    .filter(({ rel }) => !PENDING.some((p) => rel.startsWith(p)));

  it('never pad a DialogBody or set its spacing through className', () => {
    const offenders = files.flatMap(({ rel, text }) =>
      [...text.matchAll(/<DialogBody\b[^>]*?className="([^"]*)"/g)]
        .filter((m) => PADDING.test(` ${m[1]}`) || /\bspace-y-/.test(m[1]!))
        .map((m) => `${rel}: ${m[1]}`));
    expect(offenders).toEqual([]);
  });

  it('never pad the content of a Dialog by hand', () => {
    const offenders = files.flatMap(({ rel, text }) =>
      [...text.matchAll(/<Dialog\b(?!Body|Footer)/g)].flatMap((m) => {
        const after = text.slice(tagEnd(text, m.index)).trimStart();
        if (!/^<(div|form)\b/.test(after)) return [];
        const cls = /\sclassName="([^"]*)"/.exec(after.slice(0, tagEnd(after, 0)))?.[1] ?? '';
        return PADDING.test(` ${cls}`) ? [`${rel}: ${cls}`] : [];
      }));
    expect(offenders).toEqual([]);
  });
});

/** The index just past the `>` that ends the JSX opening tag starting at `from`. */
function tagEnd(text: string, from: number): number {
  let depth = 0;
  let quote = '';
  for (let i = from + 1; i < text.length; i++) {
    const c = text[i]!;
    if (quote) { if (c === quote && text[i - 1] !== '\\') quote = ''; continue; }
    if (c === '"' || c === "'" || (depth > 0 && c === '`')) quote = c;
    else if (c === '{') depth++;
    else if (c === '}') depth--;
    else if (c === '>' && depth === 0) return i + 1;
  }
  return text.length;
}
