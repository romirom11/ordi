/**
 * How the assistant sits beside the page: docked in a column of its own that
 * the page makes room for, over the right of the page where there is no room,
 * or the whole screen on a phone.
 */
export type AssistantMode = 'docked' | 'overlay' | 'full';

export const ASSISTANT_MIN_WIDTH = 320;
export const ASSISTANT_DEFAULT_WIDTH = 400;
export const ASSISTANT_MAX_WIDTH = 720;
const OVERLAY_WIDTH = 420;
/** Docked from here up. The app behind it keeps at least DOCKED_APP_MIN. */
const DOCK_FROM = 1024;
const DOCKED_APP_MIN = 640;
/** The app's width at which the left menu still stands beside the page with its names; under it, as icons (Shell). */
export const APP_WITH_MENU_MIN = 900;
const PHONE_BELOW = 640;

/**
 * The mode and width for a window this wide. `preferred` is the width the
 * person dragged to; it gives way so that the left menu stays, on a window
 * wide enough for both, and never comes and goes while dragging.
 */
export function assistantLayout(windowWidth: number, preferred: number): { mode: AssistantMode; width: number } {
  if (windowWidth < PHONE_BELOW) return { mode: 'full', width: windowWidth };
  if (windowWidth < DOCK_FROM) return { mode: 'overlay', width: Math.min(OVERLAY_WIDTH, windowWidth - 16) };
  const app = windowWidth >= APP_WITH_MENU_MIN + ASSISTANT_MIN_WIDTH ? APP_WITH_MENU_MIN : DOCKED_APP_MIN;
  const max = Math.min(ASSISTANT_MAX_WIDTH, windowWidth - app);
  return { mode: 'docked', width: Math.round(Math.min(max, Math.max(ASSISTANT_MIN_WIDTH, preferred))) };
}
