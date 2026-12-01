/**
 * The workspace time zone is set in Settings → Workspace. It used to have no
 * field anywhere: the digest setting named "the workspace time zone" with no
 * way to change it. Now it is chosen there, and the digest hint links to it.
 */
import { test, expect } from '@playwright/test';
import { login, api } from './utils';

test('the workspace time zone is chosen in settings and the digest follows it', async ({ page }) => {
  await login(page);
  try {
    await page.goto('/settings/workspace');
    await page.getByLabel('Time zone', { exact: true }).selectOption('Europe/Warsaw');
    const save = page.getByRole('button', { name: 'Save', exact: true });
    await save.click();
    // Save shows only while something is unsaved.
    await expect(save).toHaveCount(0);

    await page.goto('/settings/content');
    await expect(page.getByText('In the workspace time zone, Europe/Warsaw.')).toBeVisible();
    await page.getByRole('link', { name: 'Change it' }).click();
    await expect(page).toHaveURL(/\/settings\/workspace$/);
    await expect(page.getByLabel('Time zone', { exact: true })).toHaveValue('Europe/Warsaw');
  } finally {
    // The rest of the suite plans in the seeded zone.
    await api(page, 'patch', '/settings/workspace', { timezone: 'Europe/Kyiv' });
  }
});
