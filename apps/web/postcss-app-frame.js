/**
 * Breakpoints measure the room the app has, not the window.
 *
 * With the assistant docked beside it, the app is narrower than the window by
 * the assistant's width, and every `sm:`, `lg:` or `min-[1100px]:` in a page
 * should act as it does on a window that narrow. So each width query is
 * written twice: as a container query on the app's frame, for what is inside
 * it (or in an overlay, while the assistant takes part of the screen), and as
 * the media query it was, for everything else – sign-in, public pages, menus.
 *
 * With the assistant closed the frame is as wide as the window, and both
 * forms say the same thing.
 */
import postcss from 'postcss';

/** What the two containers named `app` are (index.css). */
const FRAME = '.app-frame, :root[data-assistant-docked] .app-overlay';
const WIDTH_ONLY = /^(?:screen and |all and |not all and )?\(\s*(?:min|max)-width:\s*[\d.]+(?:px|rem|em)\s*\)(?:\s+and\s+\(\s*(?:min|max)-width:\s*[\d.]+(?:px|rem|em)\s*\))*$/;

/** The query a container takes: no media type, and Tailwind's `max-sm:` is `not all and (min-width: …)`. */
const containerQuery = (params) => params.replace(/^(not )?(?:screen|all) and /, (_, not) => not ?? '');

/** The selector outside the frame: `:not()` on its last compound, before any pseudo-element, adding no weight. */
export function outsideFrame(selector) {
  const not = `:not(:where(:is(${FRAME}) *))`;
  const at = selector.search(/::[a-z-]+(?:\([^)]*\))?$/);
  return at === -1 ? selector + not : selector.slice(0, at) + not + selector.slice(at);
}

export default function appFrame() {
  return {
    postcssPlugin: 'ordi-app-frame',
    OnceExit(root) {
      root.walkAtRules('media', (media) => {
        if (!WIDTH_ONLY.test(media.params.trim())) return;
        const container = postcss.atRule({ name: 'container', params: `app ${containerQuery(media.params.trim())}`, source: media.source });
        container.append(media.nodes.map((n) => n.clone()));
        media.walkRules((rule) => { rule.selectors = rule.selectors.map(outsideFrame); });
        media.after(container);
      });
    },
  };
}
appFrame.postcss = true;
