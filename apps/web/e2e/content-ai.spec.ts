/**
 * AI in the content editor (plan 2026-12-24-004, U2), on the scripted
 * runtime (fake-runtime.ts): a draft from a few words, a shorter text, and
 * the rule that matters – the person's text changes only when they say so.
 */
import { test, expect } from '@playwright/test';
import { api, login } from './utils';

test('a suggestion waits beside the text until it is used, and can be undone', async ({ page }) => {
  await login(page);
  const creds = await api<{ data: unknown[] }>(page, 'get', '/agent-credentials');
  if (!creds.data.length) {
    await api(page, 'post', '/agent-credentials', { provider: 'anthropic', kind: 'api_key', label: 'E2E key', secret: 'sk-ant-e2e-not-a-real-key-0000' });
  }
  await api(page, 'patch', '/assistant/settings', { enabled: true });
  const stamp = Date.now().toString(36).toUpperCase().replace(/[^A-Z]/g, '').slice(-3).padEnd(3, 'W');
  const types = await api<{ data: { id: string; requiresClient: boolean }[] }>(page, 'get', '/project-types');
  const project = await api<{ id: string }>(page, 'post', '/projects', { name: `Writing ${stamp}`, key: `W${stamp}`, projectTypeId: types.data.find((ty) => !ty.requiresClient)!.id });
  const brand = await api<{ accounts: { id: string }[] }>(page, 'post', '/content/brands', {
    projectId: project.id, name: `Writing ${stamp}`, color: '#1864ab', accounts: [{ networkId: 'cnet_x', handle: `@writing_${stamp.toLowerCase()}` }, { networkId: 'cnet_telegram', handle: `Channel ${stamp}` }],
  });

  // A draft from a few words, in the composer.
  await page.goto('/content');
  await page.getByRole('button', { name: 'New publication' }).click();
  const composer = page.getByRole('dialog', { name: 'New publication' });
  await composer.getByRole('button', { name: 'Account', exact: true }).click();
  await page.getByRole('menuitemradio', { name: new RegExp(`@writing_${stamp.toLowerCase()}`) }).click();
  await composer.getByRole('button', { name: 'Write a draft' }).click();
  await composer.getByLabel('What is it about? A few words are enough.').fill('sales calls');
  await composer.getByRole('button', { name: 'Write', exact: true }).click();
  const suggestion = composer.getByTestId('suggestion');
  await expect(suggestion).toContainText('A post about sales calls.', { timeout: 30_000 });
  await expect(composer.getByLabel('Part 1', { exact: true })).toHaveValue('');
  await suggestion.getByRole('button', { name: 'Use this text' }).click();
  await expect(composer.getByLabel('Part 1', { exact: true })).toHaveValue('A post about sales calls.');
  await expect(composer.getByLabel('Part 2', { exact: true })).toHaveValue('Its second part.');
  await expect(composer.getByRole('button', { name: /^Details/ })).toContainText('Thread');
  await composer.getByRole('button', { name: 'Undo' }).click();
  await expect(composer.getByLabel('Part 1', { exact: true })).toHaveValue('');
  await expect(composer.getByLabel('Part 2', { exact: true })).toHaveCount(0);
  await expect(composer.getByRole('button', { name: /^Details/ })).toContainText('Post');

  // What was asked for one account is not offered to another.
  await composer.getByRole('button', { name: 'Write a draft' }).click();
  await composer.getByLabel('What is it about? A few words are enough.').fill('hiring');
  await composer.getByRole('button', { name: 'Write', exact: true }).click();
  await expect(suggestion).toContainText('A post about hiring.', { timeout: 30_000 });
  await composer.getByRole('button', { name: 'Account', exact: true }).click();
  await page.getByRole('menuitemradio', { name: new RegExp(`Channel ${stamp}`) }).click();
  await expect(suggestion).toHaveCount(0);
  await page.keyboard.press('Escape');

  // A shorter text, on a card.
  const text = 'We listened to a thousand calls. The best managers ask first. Then they wait.';
  const item = await api<{ id: string }>(page, 'post', '/content/items', { accountId: brand.accounts[0]!.id, topic: `Calls ${stamp}`, parts: [{ body: text }] });
  await page.goto(`/content?item=${item.id}`);
  const card = page.getByRole('dialog', { name: `Calls ${stamp}` });
  await card.getByRole('button', { name: 'Shorten' }).click();
  await expect(card.getByTestId('suggestion')).toContainText('We listened to a thousand calls', { timeout: 30_000 });
  await expect(card.getByLabel('Part 1', { exact: true })).toHaveValue(text);
  // Changed meanwhile: the card says what using it would replace.
  await card.getByLabel('Part 1', { exact: true }).fill(`${text} Always.`);
  await expect(card.getByText('You changed the text since you asked.', { exact: false })).toBeVisible();
  await card.getByRole('button', { name: 'Use this text' }).click();
  await expect(card.getByLabel('Part 1', { exact: true })).toHaveValue('We listened to a thousand calls.');
  // Unsaved: the publication itself is as it was.
  expect((await api<{ parts: { body: string }[] }>(page, 'get', `/content/items/${item.id}`)).parts[0]!.body).toBe(text);
  await card.getByRole('button', { name: 'Undo' }).click();
  await expect(card.getByLabel('Part 1', { exact: true })).toHaveValue(`${text} Always.`);

  // With the assistant off the editor is what it was, and whoever can turn it on is told where.
  await api(page, 'patch', '/assistant/settings', { enabled: false });
  await page.reload();
  await expect(card.getByLabel('Part 1', { exact: true })).toHaveValue(text);
  await expect(card.getByRole('button', { name: 'Shorten' })).toHaveCount(0);
  await expect(card.getByRole('link', { name: 'Settings, Agents' })).toBeVisible();
  await api(page, 'patch', '/assistant/settings', { enabled: true });
});
