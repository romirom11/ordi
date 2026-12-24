import { useEffect, type RefObject } from 'react';

/**
 * Brings an element into view once `token` is set, and keeps it there while
 * what stands above it in `within` still loads and pushes it down: until the
 * reader moves, or for three seconds. A new token does it again.
 */
export function useScrollInto(ref: RefObject<HTMLElement | null>, token: unknown, within: (el: HTMLElement) => Element | null | undefined = (el) => el.parentElement): void {
  useEffect(() => {
    const el = ref.current;
    const box = el && within(el);
    if (!token || !el || !box) return undefined;
    const follow = new ResizeObserver(() => el.scrollIntoView({ block: 'start' }));
    const stop = () => follow.disconnect();
    const timer = setTimeout(stop, 3000);
    const moves = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;
    follow.observe(box);
    for (const m of moves) window.addEventListener(m, stop, { once: true, passive: true });
    return () => { clearTimeout(timer); stop(); for (const m of moves) window.removeEventListener(m, stop); };
    // `within` only names a container of the same element.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);
}
