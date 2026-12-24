/**
 * One publication for several networks (plan 2026-12-24-004, U4): written
 * once, changed for one network, previewed, saved as linked publications,
 * and later text copied to the version still being written.
 */
import { test, expect } from '@playwright/test';
import { api, login } from './utils';

test('one text becomes a publication on each network, each with its own version', async ({ page }) => {
  await login(page);
  const stamp = Date.now().toString(36).toUpperCase().replace(/[^A-Z]/g, '').slice(-3).padEnd(3, 'N');
  const types = await api<{ data: { id: string; requiresClient: boolean }[] }>(page, 'get', '/project-types');
  const project = await api<{ id: string }>(page, 'post', '/projects', { name: `Networks ${stamp}`, key: `N${stamp}`, projectTypeId: types.data.find((ty) => !ty.requiresClient)!.id });
  await api(page, 'post', '/content/brands', {
    projectId: project.id, name: `Nets ${stamp}`, color: '#7048e8',
    accounts: [{ networkId: 'cnet_linkedin', handle: `Nets ${stamp}` }, { networkId: 'cnet_x', handle: `@nets_${stamp.toLowerCase()}` }],
  });
  const x = `@nets_${stamp.toLowerCase()}`;
  const long = `We moved the whole ${stamp} team to a four-day week. ${'Here is what changed for the people and for the clients. '.repeat(6)}`.trim();

  await page.goto('/content');
  await page.getByRole('button', { name: 'New publication' }).click();
  const composer = page.getByRole('dialog', { name: 'New publication' });
  await composer.getByRole('button', { name: 'Account', exact: true }).click();
  await page.getByRole('menuitemradio', { name: new RegExp(`Nets ${stamp} · Nets`) }).click();
  await composer.getByLabel('Part 1', { exact: true }).fill(long);

  // The other network starts with the same text, and its own limit.
  await composer.getByRole('button', { name: 'Publish on another account too' }).click();
  await page.getByRole('menuitem', { name: new RegExp(x) }).click();
  await expect(composer.getByText(`Same text as Nets ${stamp}.`)).toBeVisible();
  await expect(composer.getByLabel('Part 1', { exact: true })).toHaveValue(long);
  await expect(composer.getByRole('tab', { name: new RegExp(`${x} needs changes`) })).toHaveAttribute('aria-selected', 'true');
  await composer.getByLabel('Part 1', { exact: true }).fill(`${stamp}: four days a week now.`);
  await expect(composer.getByText('This account has its own text.')).toBeVisible();

  // LinkedIn keeps the long one, folded in its preview.
  await composer.getByRole('tab', { name: new RegExp(`^Nets ${stamp}`) }).click();
  await expect(composer.getByLabel('Part 1', { exact: true })).toHaveValue(long);
  await composer.getByRole('button', { name: 'Preview' }).click();
  await expect(composer.getByTestId('preview-rest')).toContainText('for the clients');
  await composer.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByRole('status').getByText('Publications created: 2')).toBeVisible();

  // The card lists the other version and opens it.
  const first = page.getByRole('dialog').filter({ has: page.getByTestId('item-siblings') });
  const strip = first.getByTestId('item-siblings');
  await expect(strip.getByRole('link', { name: new RegExp(`${x}.*Draft`) })).toBeVisible();

  // A new text here goes to the other version only when asked.
  await first.getByLabel('Part 1', { exact: true }).fill(`${stamp}, short for both.`);
  await expect(strip.getByRole('button', { name: 'Copy text to…' })).toBeDisabled();
  await first.getByRole('button', { name: 'Save', exact: true }).click();
  await strip.getByRole('button', { name: 'Copy text to…' }).click();
  await page.getByRole('dialog', { name: 'Copy this text to other versions' }).getByRole('button', { name: 'Copy the text' }).click();
  await expect(page.getByRole('status').getByText('Versions with the new text: 1')).toBeVisible();
  await expect(strip.getByRole('button', { name: 'Copy text to…' })).toHaveCount(0);
  await strip.getByRole('link', { name: new RegExp(x) }).click();
  await expect(page.getByRole('dialog', { name: new RegExp(`${stamp}, short`) }).getByLabel('Part 1', { exact: true })).toHaveValue(`${stamp}, short for both.`);
});
