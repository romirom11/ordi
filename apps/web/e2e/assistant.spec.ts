/**
 * The ordi assistant end to end (plan 2026-11-28-001, U5): the shortcut
 * opens the panel, a message becomes a turn the in-process worker runs on a
 * scripted runtime (fake-runtime.ts), and the answer shows in the panel.
 */
import { test, expect } from '@playwright/test';
import { api, login } from './utils';

test('the shortcut opens the assistant, and a message gets its answer', async ({ page }) => {
  await login(page);
  // Claude access and the assistant on, as someone who manages agents sets them up.
  const creds = await api<{ data: unknown[] }>(page, 'get', '/agent-credentials');
  if (!creds.data.length) {
    await api(page, 'post', '/agent-credentials', { provider: 'anthropic', kind: 'api_key', label: 'E2E key', secret: 'sk-ant-e2e-not-a-real-key-0000' });
  }
  await api(page, 'patch', '/assistant/settings', { enabled: true });

  await page.goto('/');
  // The shell's shortcuts listen once it is up.
  await expect(page.getByRole('link', { name: 'Projects', exact: true })).toBeVisible();
  await page.keyboard.press('ControlOrMeta+j');
  const panel = page.getByRole('complementary', { name: 'Assistant' });
  await expect(panel).toBeVisible();
  const composer = panel.getByRole('textbox', { name: 'Assistant' });
  await composer.fill('Hello from the e2e suite');
  await composer.press('Enter');

  await expect(panel.getByText('Hello from the e2e suite', { exact: true })).toBeVisible();
  await expect(panel.getByText('I heard: Hello from the e2e suite')).toBeVisible({ timeout: 30_000 });
  // The first exchange names the conversation.
  await expect(panel.getByRole('heading', { name: 'About Hello from the e2e suite' })).toBeVisible({ timeout: 15_000 });

  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
});

test('in the command palette, Enter still opens the best match; asking the assistant is the last row', async ({ page }) => {
  await login(page);
  await api(page, 'patch', '/assistant/settings', { enabled: true });
  await page.goto('/');
  await expect(page.getByRole('link', { name: 'Projects', exact: true })).toBeVisible();
  await page.keyboard.press('ControlOrMeta+k');
  const box = page.getByRole('combobox', { name: 'Search' });
  await box.fill('Projects');
  const options = page.getByRole('option');
  await expect(options.last()).toContainText('Ask the assistant');
  await expect(options.first()).toHaveAttribute('aria-selected', 'true');
  await expect(options.first()).toContainText('Projects');
  await box.press('Enter');
  await expect(page).toHaveURL(/\/projects$/);
  await expect(page.getByRole('complementary', { name: 'Assistant' })).toHaveCount(0);

  // With nothing else matching, the Ask row is the one Enter takes.
  await page.keyboard.press('ControlOrMeta+k');
  await page.getByRole('combobox', { name: 'Search' }).fill('zz');
  await expect(page.getByRole('option')).toHaveCount(1);
  await page.getByRole('combobox', { name: 'Search' }).press('Enter');
  await expect(page.getByRole('complementary', { name: 'Assistant' })).toBeVisible();
  await expect(page.getByRole('complementary', { name: 'Assistant' }).getByRole('textbox', { name: 'Assistant' })).toHaveValue('zz');
});
