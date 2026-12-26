/**
 * Publishing by hand (plan 2026-12-24-004, U3): an approved publication that
 * is due shows in "To publish" with its approved text to copy; the link is
 * pasted there and it leaves the queue. One changed meanwhile is refused.
 */
import { test, expect } from '@playwright/test';
import { api, login } from './utils';

test('what is approved and due is copied, published and marked from the queue', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await login(page);
  const stamp = Date.now().toString(36).toUpperCase().replace(/[^A-Z]/g, '').slice(-3).padEnd(3, 'P');
  const types = await api<{ data: { id: string; requiresClient: boolean }[] }>(page, 'get', '/project-types');
  const project = await api<{ id: string }>(page, 'post', '/projects', { name: `Publish ${stamp}`, key: `P${stamp}`, projectTypeId: types.data.find((ty) => !ty.requiresClient)!.id });
  const brand = await api<{ accounts: { id: string }[] }>(page, 'post', '/content/brands', {
    projectId: project.id, name: `Publish ${stamp}`, color: '#2b8a3e', accounts: [{ networkId: 'cnet_linkedin', handle: `Publish ${stamp}`, url: 'https://www.linkedin.com/company/example/' }],
  });
  const approve = async (topic: string, at: Date) => {
    const item = await api<{ id: string; version: number }>(page, 'post', '/content/items', { accountId: brand.accounts[0]!.id, topic, publishAt: at.toISOString(), parts: [{ body: `${topic}, in full.` }] });
    const sent = await api<{ version: number }>(page, 'post', `/content/items/${item.id}/submit`, { version: item.version });
    const done = await api<{ version: number }>(page, 'post', `/content/items/${item.id}/approve`, { version: sent.version });
    return { id: item.id, version: done.version };
  };
  await approve(`Launch ${stamp}`, new Date(Date.now() - 3_600_000));
  const second = await approve(`Recap ${stamp}`, new Date(Date.now() - 1_800_000));
  await approve(`Next week ${stamp}`, new Date(Date.now() + 3 * 86_400_000));

  await page.goto('/content');
  await page.getByRole('tab', { name: 'To publish' }).click();
  const launch = page.getByRole('article', { name: `Launch ${stamp}` });
  await expect(launch.getByText('Overdue')).toBeVisible();
  await launch.getByRole('button', { name: 'Copy the text of part 1' }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`Launch ${stamp}, in full.`);
  await expect(launch.getByRole('button', { name: 'Open LinkedIn' })).toBeVisible();

  const done = launch.getByRole('button', { name: 'Mark as published' });
  await expect(done).toBeDisabled();
  await launch.getByLabel('Link to the published post').fill('https://www.linkedin.com/posts/example-1');
  await done.click();
  await expect(launch).toHaveCount(0);

  // The Inbox holds what waits for this person, and opens it here.
  await page.goto('/inbox');
  await page.getByRole('link', { name: new RegExp(`Recap ${stamp}`) }).click();
  await expect(page).toHaveURL(/\/content\/publish\?item=/);

  // Changed and approved again while it is open: the link typed for the old text does not carry over.
  const again = page.getByRole('article', { name: `Recap ${stamp}` });
  await again.getByLabel('Link to the published post').fill('https://www.linkedin.com/posts/example-old');
  const edited = await api<{ version: number }>(page, 'patch', `/content/items/${second.id}`, { version: second.version, parts: [{ body: `Recap ${stamp}, better.` }] });
  const resent = await api<{ version: number }>(page, 'post', `/content/items/${second.id}/submit`, { version: edited.version });
  // Nobody approves in the same moment: meanwhile it is not to be published, and leaves the queue.
  await expect(again).toHaveCount(0);
  second.version = (await api<{ version: number }>(page, 'post', `/content/items/${second.id}/approve`, { version: resent.version })).version;
  await expect(again.getByText('changed and approved again')).toBeVisible();
  await expect(again.getByText(`Recap ${stamp}, better.`)).toBeVisible();
  await expect(again.getByLabel('Link to the published post')).toHaveValue('');

  // Changed and approved between two reads of the queue: its card never leaves, and the link typed is still for the old text.
  await again.getByLabel('Link to the published post').fill('https://www.linkedin.com/posts/example-older');
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/content/publish-queue*', async (r) => { await held; await r.continue().catch(() => {}); });
  const changed = await api<{ version: number }>(page, 'patch', `/content/items/${second.id}`, { version: second.version, parts: [{ body: `Recap ${stamp}, best.` }] });
  const sentAgain = await api<{ version: number }>(page, 'post', `/content/items/${second.id}/submit`, { version: changed.version });
  second.version = (await api<{ version: number }>(page, 'post', `/content/items/${second.id}/approve`, { version: sentAgain.version })).version;
  await expect(again.getByLabel('Link to the published post')).toHaveValue('https://www.linkedin.com/posts/example-older');
  release();
  await expect(again.getByText(`Recap ${stamp}, best.`)).toBeVisible();
  await expect(again.getByLabel('Link to the published post')).toHaveValue('');
  await page.unroute('**/content/publish-queue*');

  // The other one is edited by somebody else while it is on the screen.
  const recap = page.getByRole('article', { name: `Recap ${stamp}` });
  await recap.getByLabel('Link to the published post').fill('https://www.linkedin.com/posts/example-2');
  await page.route('**/content/publish-queue*', (r) => r.abort());
  await api(page, 'patch', `/content/items/${second.id}`, { version: second.version, parts: [{ body: 'Other words.' }] });
  await recap.getByRole('button', { name: 'Mark as published' }).click();
  await expect(page.getByRole('alert').getByText('It changed since it was approved.')).toBeVisible();
  await page.unroute('**/content/publish-queue*');

  // The next days are folded under today's, and unfold by themselves once
  // nothing is left for today: wait for the edited one to leave the queue, or
  // the click could fold what has just opened.
  await expect(recap).toHaveCount(0);
  const later = page.getByRole('button', { name: /^Next 7 days/ });
  if (await later.getAttribute('aria-expanded') !== 'true') await later.click();
  await expect(page.getByRole('link', { name: new RegExp(`Next week ${stamp}`) })).toBeVisible();
});

test('a card left open turns to "publish it" when its time comes', async ({ page }) => {
  await login(page);
  const stamp = Date.now().toString(36).toUpperCase().replace(/[^A-Z]/g, '').slice(-3).padEnd(3, 'D');
  const types = await api<{ data: { id: string; requiresClient: boolean }[] }>(page, 'get', '/project-types');
  const project = await api<{ id: string }>(page, 'post', '/projects', { name: `Due ${stamp}`, key: `D${stamp}`, projectTypeId: types.data.find((ty) => !ty.requiresClient)!.id });
  const brand = await api<{ accounts: { id: string }[] }>(page, 'post', '/content/brands', { projectId: project.id, name: `Due ${stamp}`, accounts: [{ networkId: 'cnet_linkedin', handle: `Due ${stamp}` }] });
  const item = await api<{ id: string; version: number }>(page, 'post', '/content/items', { accountId: brand.accounts[0]!.id, topic: `Due ${stamp}`, publishAt: new Date(Date.now() + 3_600_000).toISOString(), parts: [{ body: 'Soon.' }] });
  const sent = await api<{ version: number }>(page, 'post', `/content/items/${item.id}/submit`, { version: item.version });
  await api(page, 'post', `/content/items/${item.id}/approve`, { version: sent.version });

  await page.clock.install();
  await page.goto(`/content?item=${item.id}`);
  const next = page.getByTestId('next-step');
  await expect(next).toContainText('It is published by hand');
  await page.clock.fastForward('01:01:00');
  await expect(next).toContainText('It is time to publish it');
});
