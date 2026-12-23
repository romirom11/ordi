import { describe, expect, it } from 'vitest';
import { APP_WITH_MENU_MIN, ASSISTANT_DEFAULT_WIDTH, ASSISTANT_MAX_WIDTH, ASSISTANT_MIN_WIDTH, assistantLayout } from './layout';

describe('where the assistant sits', () => {
  it('fills a phone, lies over a tablet and stands beside the page on a desktop', () => {
    expect(assistantLayout(390, 400)).toEqual({ mode: 'full', width: 390 });
    expect(assistantLayout(820, 400)).toEqual({ mode: 'overlay', width: 420 });
    expect(assistantLayout(1440, 400)).toEqual({ mode: 'docked', width: 400 });
  });

  it('keeps the left menu on a laptop, however wide it was dragged', () => {
    for (const w of [1220, 1280, 1440, 1920]) {
      for (const preferred of [100, ASSISTANT_DEFAULT_WIDTH, 2000]) {
        const { width } = assistantLayout(w, preferred);
        expect(w - width, `${w} at ${preferred}`).toBeGreaterThanOrEqual(APP_WITH_MENU_MIN);
        expect(width).toBeGreaterThanOrEqual(ASSISTANT_MIN_WIDTH);
        expect(width).toBeLessThanOrEqual(ASSISTANT_MAX_WIDTH);
      }
    }
  });

  it('leaves the page a usable width on the narrowest window it docks in', () => {
    expect(1024 - assistantLayout(1024, 2000).width).toBe(640);
  });
});
