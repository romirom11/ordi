/**
 * A project's tasks in one click: pinned and recent projects in the left
 * menu, the task count on a project's row, and the command palette.
 */
import { test, expect, type Page } from '@playwright/test';
import { api, login } from './utils';

const menu = (page: Page) => page.locator('#nav-group-projects');
const names = (page: Page) => menu(page).getByRole('link').allTextContents();

async function project(page: Page, name: string, key: string): Promise<string> {
  const types = await api<{ data: Array<{ id: string; requiresClient: boolean }> }>(page, 'get', '/project-types');
  const typeId = types.data.find((t) => !t.requiresClient)!.id;
  return (await api<{ id: string }>(page, 'post', '/projects', { name, key, projectTypeId: typeId })).id;
}

test('pinned and recent projects open where the person left them, the first time on tasks', async ({ page }) => {
  await login(page);
  const suffix = Date.now().toString(36).slice(-3).toUpperCase().replace(/[^A-Z]/g, 'X');
  const [first, second] = [`Harbour ${suffix}`, `Meadow ${suffix}`];
  const a = await project(page, first, `H${suffix}`);
  const b = await project(page, second, `M${suffix}`);
  await page.goto('/projects');

  // Pin the first from its row, open the second's tasks from its count.
  const row = (name: string) => page.locator('.row-enter').filter({ hasText: name });
  await row(first).hover();
  await row(first).getByRole('button', { name: 'Pin to the menu' }).click();
  await expect(menu(page).getByRole('link', { name: first })).toBeVisible();
  await row(second).getByRole('link', { name: /^Open tasks/ }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${b}\\?section=tasks$`));
  // Now it is a recent one, below the pins, and the current row.
  await expect(menu(page).getByRole('link', { name: second })).toHaveAttribute('aria-current', 'page');

  await menu(page).getByRole('link', { name: first }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${a}\\?section=tasks$`));
  await page.getByRole('main').getByRole('button', { name: 'Plan' }).click();
  await menu(page).getByRole('link', { name: second }).click();
  await menu(page).getByRole('link', { name: first }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${a}\\?section=plan$`));

  // Pinned from the project's own header, then moved to the top; it survives a reload.
  await menu(page).getByRole('link', { name: second }).click();
  await page.getByRole('main').getByRole('button', { name: 'Pin to the menu' }).click();
  await expect(page.getByRole('main').getByRole('button', { name: 'Unpin from the menu' })).toHaveAttribute('aria-pressed', 'true');
  await menu(page).getByRole('link', { name: second }).click({ button: 'right' });
  await page.getByRole('menu').getByText('Move up').click();
  const order = async () => (await names(page)).filter((n) => n === first || n === second);
  await expect.poll(order).toEqual([second, first]);
  await page.reload();
  await expect.poll(order).toEqual([second, first]);

  // The project's own address is still its overview.
  await page.goto(`/projects/${a}`);
  await expect(page.getByRole('main').getByRole('button', { name: 'Overview' })).toHaveClass(/font-medium/);

  // The palette offers the tasks under the project.
  await page.keyboard.press('ControlOrMeta+k');
  await page.keyboard.type(first);
  await page.getByRole('option', { name: new RegExp(`${first}.*Tasks`) }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${a}\\?section=tasks$`));

  // Leave the shared workspace as it was: a deleted project leaves the menu by itself.
  await api(page, 'delete', `/projects/${a}`);
  await api(page, 'delete', `/projects/${b}`);
  await page.reload();
  await expect.poll(order).toEqual([]);
});
