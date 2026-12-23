import postcss from 'postcss';
import { expect, it } from 'vitest';
// @ts-expect-error a build plugin in plain JS, without types
import appFrame, { outsideFrame } from '../../postcss-app-frame.js';

const run = async (css: string) => (await postcss([appFrame()]).process(css, { from: undefined })).root;

it('measures a breakpoint by the frame inside it, and by the window outside', async () => {
  const root = await run('@media (min-width: 1024px) { .lg\\:flex { display: flex } }');
  const [media, container] = root.nodes as postcss.AtRule[];
  expect(media).toMatchObject({ name: 'media', params: '(min-width: 1024px)' });
  expect((media!.first as postcss.Rule).selector).toBe(outsideFrame('.lg\\:flex'));
  expect(container).toMatchObject({ name: 'container', params: 'app (min-width: 1024px)' });
  expect((container!.first as postcss.Rule).selector).toBe('.lg\\:flex');
});

it('takes the forms Tailwind writes, and leaves every other query alone', async () => {
  const names = async (params: string) => (await run(`@media ${params} { .a { color: red } }`)).nodes.map((n) => { const a = n as postcss.AtRule; return `${a.name} ${a.params}`; });
  expect(await names('not all and (min-width: 640px)')).toEqual(['media not all and (min-width: 640px)', 'container app not (min-width: 640px)']);
  expect(await names('(min-width: 640px) and (max-width: 900px)')).toHaveLength(2);
  for (const other of ['print', '(prefers-reduced-motion: reduce)', '(hover: hover)', '(max-height: 500px)']) expect(await names(other)).toEqual([`media ${other}`]);
});

it('keeps a pseudo-element last', () => {
  expect(outsideFrame('.a:hover::before')).toMatch(/^\.a:hover:not\(.*\)::before$/);
});
