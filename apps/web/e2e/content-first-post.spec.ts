/**
 * A first post without setting anything up beforehand (plan 2026-12-24-004,
 * U1): the guided start names a brand, its channel and a project of its own,
 * the composer opens with the cursor in the text and every other field
 * filled in, and the post goes to review and is approved from its card.
 */
import { test, expect } from '@playwright/test';
import { login, api } from './utils';

test('a new brand writes its first post and gets it approved', async ({ page }) => {
  await login(page);
  const stamp = Date.now().toString(36).toUpperCase().replace(/[^A-Z]/g, '').slice(-4).padEnd(4, 'F');
  const brand = `First ${stamp}`;

  // The Brands tab has the same start; the plan offers it by itself while there is no brand at all.
  await page.goto('/content/brands');
  await page.getByRole('button', { name: 'New brand' }).first().click();
  const start = page.getByRole('dialog', { name: 'New brand' });
  await start.getByLabel('Brand name').fill(brand);
  await start.getByRole('radio', { name: 'Telegram' }).click();
  await start.getByLabel('Handle or link on Telegram').fill(`https://t.me/first_${stamp.toLowerCase()}`);
  await start.getByRole('button', { name: 'Project', exact: true }).click();
  await page.getByRole('menuitemradio', { name: `New project "${brand}"` }).click();
  await start.getByRole('button', { name: 'Create brand' }).click();
  await expect(page.getByRole('dialog', { name: brand })).toBeVisible();

  // Its account and general rubric came with it.
  const made = (await api<{ data: any[] }>(page, 'get', '/content/brands')).data.find((b) => b.name === brand);
  expect(made.accounts).toEqual([expect.objectContaining({ handle: `@first_${stamp.toLowerCase()}` })]);
  expect(made.rubrics).toEqual([expect.objectContaining({ name: 'General' })]);

  await page.goto('/content');
  await page.getByRole('button', { name: 'New publication' }).click();
  const composer = page.getByRole('dialog', { name: 'New publication' });
  // The cursor is in the text, the details are folded.
  await expect(composer.getByLabel('Part 1', { exact: true })).toBeFocused();
  await expect(composer.getByLabel('Topic')).toHaveCount(0);
  await composer.getByRole('button', { name: 'Account', exact: true }).click();
  await page.getByRole('menuitemradio', { name: new RegExp(brand) }).click();
  await expect(composer.getByRole('button', { name: /^Details/ })).toContainText('Post · General');
  await expect(composer.getByRole('button', { name: 'Submit for review' })).toBeDisabled();
  await composer.getByLabel('Part 1', { exact: true }).fill(`Our first post, ${stamp}.`);

  // Closed by mistake, the text is still there, after a reload too.
  await page.keyboard.press('Escape');
  await expect(composer).toHaveCount(0);
  await page.reload();
  await page.getByRole('button', { name: 'New publication' }).click();
  await expect(composer.getByLabel('Part 1', { exact: true })).toHaveValue(`Our first post, ${stamp}.`);
  // With the account it was written for, not the one used last.
  await expect(composer.getByRole('button', { name: 'Account', exact: true })).toContainText(`@first_${stamp.toLowerCase()}`);

  // A date the field refuses stops both buttons.
  const date = composer.getByLabel('Publish at').first();
  await date.fill('31.02.2027');
  await composer.getByRole('button', { name: 'Submit for review' }).click();
  await expect(composer).toBeVisible();
  await date.fill('2027-02-26');
  await date.press('Enter');
  await composer.getByRole('button', { name: 'Submit for review' }).click();

  const card = page.getByRole('dialog', { name: `Our first post, ${stamp}.` });
  await expect(card.getByText('In review', { exact: true })).toBeVisible();
  await card.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(card.getByTestId('snapshot-part-0')).toHaveText(`Our first post, ${stamp}.`);

  // The next one starts empty.
  await page.goto('/content');
  await page.getByRole('button', { name: 'New publication' }).click();
  await expect(composer.getByLabel('Part 1', { exact: true })).toHaveValue('');
});
