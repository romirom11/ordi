/**
 * The month calendar on a phone. Its day is about 50px wide there, and the
 * publication cards used to spill out of it: times and status badges ran
 * over the next days and over each other. A day too narrow for a card now
 * shows a bar per publication, named for screen readers, and "+n" for what
 * does not fit; a wide day keeps its cards.
 */
import { test, expect, type Page } from '@playwright/test';
import { login, api } from './utils';

const PHONE = { width: 420, height: 900 };
const DESKTOP = { width: 1280, height: 900 };
/** A month of its own, far from the days the other specs plan on. */
const MONTH = '/content?date=2031-03-15';
const DAY = '2031-03-12';

async function seedDay(page: Page) {
  const stamp = Date.now().toString(36).toUpperCase().replace(/[^A-Z]/g, '').slice(-3).padEnd(3, 'N');
  const types = await api<{ data: { id: string; requiresClient: boolean }[] }>(page, 'get', '/project-types');
  const internal = types.data.find((ty) => !ty.requiresClient)!;
  const project = await api<{ id: string }>(page, 'post', '/projects', { name: `Narrow ${stamp}`, key: `N${stamp}`, projectTypeId: internal.id });
  const networks = await api<{ data: { id: string; kind: string }[] }>(page, 'get', '/content/networks');
  const x = networks.data.find((n) => n.kind === 'x')!;
  const brand = await api<{ id: string }>(page, 'post', '/content/brands', { projectId: project.id, name: `Narrow ${stamp}`, color: '#e8590c' });
  const account = await api<{ id: string }>(page, 'post', `/content/brands/${brand.id}/accounts`, { networkId: x.id, handle: `@narrow_${stamp.toLowerCase()}` });
  const titles = ['Spring launch teaser', 'Customer story with a long title', 'Weekly changelog', 'Evening recap'];
  for (const [i, topic] of titles.entries()) {
    const [y, m, d] = DAY.split('-').map(Number) as [number, number, number];
    await api(page, 'post', '/content/items', {
      accountId: account.id, topic, publishAt: new Date(y, m - 1, d, 9 + i * 2).toISOString(), parts: [{ body: `${topic}.` }],
    });
  }
  return titles;
}

test('on a phone a day shows bars that stay inside it, and "+n" lists the whole day', async ({ page }) => {
  await login(page);
  const titles = await seedDay(page);

  await page.setViewportSize(PHONE);
  await page.goto(MONTH);
  const month = page.getByTestId('content-month');
  await expect(month).toHaveAttribute('data-narrow', 'true');
  const day = month.locator(`[data-day="${DAY}"]`);

  // Four publications: two bars and "+2", all inside the day.
  await expect(day.getByTestId('content-bar')).toHaveCount(2);
  await expect(day.getByTestId('content-chip')).toHaveCount(0);
  const escaped = await day.evaluate((cell) => {
    const c = cell.getBoundingClientRect();
    return [...cell.querySelectorAll('*')].filter((el) => {
      const b = el.getBoundingClientRect();
      return b.width > 0 && (b.left < c.left - 0.5 || b.right > c.right + 0.5);
    }).length;
  });
  expect(escaped).toBe(0);

  // A bar is a button named for its time, account, title and status, big enough to tap.
  const first = day.getByRole('button', { name: new RegExp(`${titles[0]}, Draft`) });
  await expect(first).toBeVisible();
  // Polled: the page scales in when it opens, and is a little smaller until then.
  await expect.poll(async () => (await first.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(28);
  await first.click();
  await expect(page.getByRole('dialog', { name: titles[0] })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: titles[0] })).toHaveCount(0);

  // "+2" opens the whole day; a row opens its publication.
  const more = day.getByRole('button', { name: /^\+2: all 4 publications on / });
  await expect(more).toHaveText('+2');
  await more.click();
  const menu = page.getByRole('menu');
  await expect(menu.getByRole('menuitem')).toHaveCount(4);
  await menu.getByRole('menuitem', { name: new RegExp(titles[3]!) }).click();
  await expect(page.getByRole('dialog', { name: titles[3] })).toBeVisible();
  await page.keyboard.press('Escape');

  // A wide screen keeps the cards.
  await page.setViewportSize(DESKTOP);
  await expect(month).not.toHaveAttribute('data-narrow', 'true');
  await expect(day.getByTestId('content-chip')).toHaveCount(4);
  await expect(day.getByTestId('content-bar')).toHaveCount(0);
});
