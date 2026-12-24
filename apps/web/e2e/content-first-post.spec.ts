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

  // The photos are picked here, before anything is saved; one is thought better of.
  const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const png = (name: string) => ({ name, mimeType: 'image/png', buffer: pixel });
  await composer.locator('input[type=file]').setInputFiles([png('storefront.png'), png('wrong.png'), png('counter.png')]);
  const picked = composer.getByTestId('composer-media').getByRole('listitem');
  await expect(picked).toHaveCount(3);
  await composer.getByRole('button', { name: 'Remove "wrong" from this publication' }).click();
  await expect(picked).toHaveCount(2);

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
  // They came along, in order, and one more is added right on the card.
  const media = card.getByTestId('item-media').getByRole('listitem');
  await expect(media).toHaveText([/storefront/, /counter/]);
  await expect(media.getByText('Draft')).toHaveCount(0);
  await card.locator('input[type=file]').setInputFiles([png('menu.png')]);
  await expect(media).toHaveText([/storefront/, /counter/, /menu/]);
  await card.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(card.getByTestId('snapshot-part-0')).toHaveText(`Our first post, ${stamp}.`);

  // The next one starts empty.
  await page.goto('/content');
  await page.getByRole('button', { name: 'New publication' }).click();
  await expect(composer.getByLabel('Part 1', { exact: true })).toHaveValue('');
  await expect(composer.getByTestId('composer-media')).toHaveCount(0);
});

test('files survive what goes wrong around them: a mixed paste, a reload, a failed upload, a slow one', async ({ page }) => {
  await login(page);
  const stamp = Date.now().toString(36).toUpperCase().replace(/[^A-Z]/g, '').slice(-4).padEnd(4, 'G');
  const types = await api<{ data: { id: string; requiresClient: boolean }[] }>(page, 'get', '/project-types');
  const project = await api<{ id: string }>(page, 'post', '/projects', { name: `Files ${stamp}`, key: `G${stamp}`, projectTypeId: types.data.find((ty) => !ty.requiresClient)!.id });
  const brand = await api<{ accounts: { id: string }[] }>(page, 'post', '/content/brands', { projectId: project.id, name: `Files ${stamp}`, accounts: [{ networkId: 'cnet_linkedin', handle: `Files ${stamp}` }] });
  const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const png = (name: string) => ({ name, mimeType: 'image/png', buffer: pixel });

  await page.goto('/content');
  await page.getByRole('button', { name: 'New publication' }).click();
  const composer = page.getByRole('dialog', { name: 'New publication' });
  const text = composer.getByLabel('Part 1', { exact: true });
  await text.fill(`Files ${stamp}`);
  const paste = (withText: boolean) => text.evaluate((el, t) => {
    const data = new DataTransfer();
    if (t) data.setData('text/plain', 'copied words');
    data.items.add(new File(['x'], 'pasted.png', { type: 'image/png' }));
    // False when the page took the paste for itself.
    return el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, withText);
  expect(await paste(true)).toBe(true);
  await expect(composer.getByTestId('composer-media')).toHaveCount(0);
  expect(await paste(false)).toBe(false);
  await expect(composer.getByTestId('composer-media').getByRole('listitem')).toHaveCount(1);

  // The text comes back after a reload; the files cannot, and are named.
  await page.reload();
  await page.getByRole('button', { name: 'New publication' }).click();
  await expect(composer.getByText('Add them again: pasted.png')).toBeVisible();
  await composer.getByRole('button', { name: 'Start over' }).click();
  await expect(composer.getByText('Add them again')).toHaveCount(0);
  await page.keyboard.press('Escape');

  const item = await api<{ id: string }>(page, 'post', '/content/items', { accountId: brand.accounts[0]!.id, topic: `Card ${stamp}`, parts: [{ body: 'Text' }] });
  await page.goto(`/content?item=${item.id}`);
  const card = page.getByRole('dialog', { name: `Card ${stamp}` });
  const media = card.getByTestId('item-media').getByRole('listitem');
  let n = 0;
  let release = () => {};
  const held = new Promise<void>((r) => { release = r; });
  await page.route('**/api/v1/attachments', async (route) => {
    n += 1;
    if (n === 1) await held;
    if (n === 2) return route.fulfill({ status: 413, contentType: 'application/json', body: JSON.stringify({ error: { code: 'too_large', message: 'Too large' } }) });
    return route.continue();
  });
  await card.locator('input[type=file]').setInputFiles([png('good.png'), png('bad.png')]);
  // While it is on its way nothing else on the card changes under it.
  await expect(card.getByLabel('Part 1', { exact: true })).not.toBeEditable();
  release();
  await expect(page.getByText(/bad\.png: /).first()).toBeVisible();
  await expect(media).toHaveText([/good/]);
  await expect(card.getByLabel('Part 1', { exact: true })).toBeEditable();
});
