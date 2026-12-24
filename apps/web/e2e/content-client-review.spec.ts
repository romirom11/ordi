/**
 * Client approval by link (plan 2026-12-24-004, U6): the team makes a link,
 * a visitor without an account approves one post and returns another, the
 * cards say it was through the link, and a link turned off stops opening.
 */
import { test, expect } from '@playwright/test';
import { api, login } from './utils';

test('a client approves and returns posts from a link, without an account', async ({ page, browser }) => {
  await login(page);
  const stamp = Date.now().toString(36).toUpperCase().replace(/[^A-Z]/g, '').slice(-3).padEnd(3, 'R');
  const types = await api<{ data: { id: string; requiresClient: boolean }[] }>(page, 'get', '/project-types');
  const project = await api<{ id: string }>(page, 'post', '/projects', { name: `Client ${stamp}`, key: `R${stamp}`, projectTypeId: types.data.find((ty) => !ty.requiresClient)!.id });
  const brand = await api<{ id: string; accounts: { id: string }[] }>(page, 'post', '/content/brands', {
    projectId: project.id, name: `Client ${stamp}`, color: '#7c3aed', accounts: [{ networkId: 'cnet_linkedin', handle: 'Acme' }],
  });
  // The dialog asks for the brand only when there is more than one.
  await api(page, 'post', '/content/brands', { projectId: project.id, name: `Second ${stamp}`, accounts: [{ networkId: 'cnet_x', handle: '@second' }] });
  const inReview = async (topic: string, text: string) => {
    const item = await api<{ id: string; version: number }>(page, 'post', '/content/items', { accountId: brand.accounts[0]!.id, topic, publishAt: new Date(Date.now() + 86_400_000).toISOString(), parts: [{ body: text }] });
    await api(page, 'post', `/content/items/${item.id}/submit`, { version: item.version });
    return item.id;
  };
  const good = await inReview(`Good ${stamp}`, 'We open on Saturday.');
  const long = await inReview(`Long ${stamp}`, 'A text the client wants shorter.');
  await inReview(`Kept ${stamp}`, 'Not for the client yet.');

  await page.goto('/content');
  await page.getByRole('button', { name: 'Client approval' }).click();
  const dialog = page.getByRole('dialog', { name: 'Client approval' });
  await dialog.getByRole('combobox', { name: /^Brand/ }).selectOption(brand.id);
  await dialog.getByRole('checkbox', { name: `Kept ${stamp}` }).click();
  await dialog.getByLabel(/^Who it is for/).fill('Olha');
  await dialog.getByRole('button', { name: 'Create link' }).click();
  const row = dialog.getByTestId('review-link');
  await expect(row).toHaveAttribute('data-state', 'open');
  await expect(row).toContainText('not opened yet');
  const url = await row.getByRole('textbox').inputValue();
  expect(url).toMatch(/\/r\/[\w-]{20,}$/);

  // Somebody with no session.
  const visitor = await (await browser.newContext()).newPage();
  await visitor.goto(new URL(url).pathname);
  const posts = visitor.getByTestId('review-post');
  await expect(posts).toHaveCount(2);
  await expect(visitor.getByText('Not for the client yet.')).toHaveCount(0);
  await expect(visitor.getByText(`Good ${stamp}`)).toHaveCount(0);
  await visitor.getByLabel('Your name (optional)').fill('Olha');
  await posts.filter({ hasText: 'We open on Saturday.' }).getByRole('button', { name: 'Approve' }).click();
  await expect(posts).toHaveCount(1);
  await expect(visitor.getByTestId('review-answered')).toContainText('You approved this post');

  // The team corrects the other one meanwhile: the old text cannot be decided on.
  const now = await api<{ version: number }>(page, 'get', `/content/items/${long}`);
  const back = await api<{ version: number }>(page, 'post', `/content/items/${long}/return`, { version: now.version, comment: 'A typo' });
  const edited = await api<{ version: number }>(page, 'patch', `/content/items/${long}`, { version: back.version, parts: [{ body: 'A corrected text.' }] });
  await api(page, 'post', `/content/items/${long}/submit`, { version: edited.version });
  await posts.getByRole('button', { name: 'Approve' }).click();
  await expect(posts.getByText('This post changed while the page was open')).toBeVisible();
  await expect(posts).toContainText('A corrected text.');
  await expect(posts.getByRole('button', { name: 'Approve' })).toBeDisabled();
  await posts.getByRole('button', { name: 'I have read it' }).click();
  await posts.getByRole('button', { name: 'Ask for changes' }).click();
  await posts.getByLabel('What to change').fill('Shorter, please');
  await posts.getByRole('button', { name: 'Send' }).click();
  await expect(visitor.getByText('Nothing waits for you')).toBeVisible();

  await page.goto(`/content?item=${good}`);
  await expect(page.getByText(/Approved by Olha \(via client link\)/)).toBeVisible();
  await page.goto(`/content?item=${long}`);
  await expect(page.getByText('Shorter, please')).toBeVisible();
  await expect(page.getByText('Olha (via client link)')).toBeVisible();

  await page.goto('/content');
  await page.getByRole('button', { name: 'Client approval' }).click();
  await dialog.getByRole('combobox', { name: /^Brand/ }).selectOption(brand.id);
  await row.getByRole('button', { name: 'Turn off' }).click();
  await page.getByRole('dialog', { name: 'Turn off this link?' }).getByRole('button', { name: 'Turn off' }).click();
  await expect(row).toHaveAttribute('data-state', 'revoked');
  await visitor.reload();
  await expect(visitor.getByText(/This link does not work/)).toBeVisible();
});
