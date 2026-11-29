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
