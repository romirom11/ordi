/**
 * ordi publishing to a Telegram channel by itself (plan 2026-12-24-004, U5),
 * against e2e/fake-telegram.ts: a person connects the channel on the brand
 * card, publishes an approved post, and settles one Telegram never answered.
 */
import { test, expect } from '@playwright/test';
import { api, login } from './utils';

test('a channel is connected, and a post goes out, is tried again, and is settled when nobody can tell', async ({ page }) => {
  await login(page);
  const stamp = Date.now().toString(36).toUpperCase().replace(/[^A-Z]/g, '').slice(-3).padEnd(3, 'T');
  const types = await api<{ data: { id: string; requiresClient: boolean }[] }>(page, 'get', '/project-types');
  const project = await api<{ id: string }>(page, 'post', '/projects', { name: `Channel ${stamp}`, key: `T${stamp}`, projectTypeId: types.data.find((ty) => !ty.requiresClient)!.id });
  const brand = await api<{ id: string; accounts: { id: string }[] }>(page, 'post', '/content/brands', {
    projectId: project.id, name: `Channel ${stamp}`, color: '#2b8a3e', accounts: [{ networkId: 'cnet_telegram', handle: '@e2e_news' }],
  });
  const approve = async (topic: string, text: string) => {
    const item = await api<{ id: string; version: number }>(page, 'post', '/content/items', { accountId: brand.accounts[0]!.id, topic, publishAt: new Date(Date.now() + 1_800_000).toISOString(), parts: [{ body: text }] });
    const sent = await api<{ version: number }>(page, 'post', `/content/items/${item.id}/submit`, { version: item.version });
    await api(page, 'post', `/content/items/${item.id}/approve`, { version: sent.version });
    return item.id;
  };
  const early = await approve(`Early ${stamp}`, 'Approved before the channel');

  await page.goto(`/content/brands/${brand.id}`);
  await page.getByRole('button', { name: 'Connect the channel, so ordi publishes by itself' }).click();
  const dialog = page.getByRole('dialog', { name: 'Automatic publishing to Telegram' });
  await expect(dialog.getByLabel(/^Channel/)).toHaveValue('@e2e_news');
  await dialog.getByLabel(/^Bot token/).fill(`123456789:${'e'.repeat(35)}`);
  await dialog.getByLabel(/^Channel/).fill('@somebody_else');
  await dialog.getByRole('button', { name: 'Check and connect' }).click();
  await expect(dialog.getByRole('alert')).toBeVisible();
  await dialog.getByLabel(/^Channel/).fill('@e2e_news');
  await dialog.getByRole('button', { name: 'Check and connect' }).click();
  await expect(page.getByText('ordi publishes to E2E News by itself')).toBeVisible();

  // Approved before: waits for a word, and one click sends it.
  await page.goto(`/content?item=${early}`);
  const status = page.getByTestId('delivery');
  await expect(status).toHaveAttribute('data-state', 'manual');
  const publishNow = async () => {
    await status.getByRole('button', { name: /Publish now|Try again/ }).click();
    await page.getByRole('dialog', { name: 'Publish it now?' }).getByRole('button', { name: 'Publish now' }).click();
  };
  await publishNow();
  await expect(page.getByRole('link', { name: /Published: https:\/\/t\.me\/e2e_news\/\d+/ })).toBeVisible();
  await expect(status).toHaveCount(0);

  // Approved after: ordi's to send, so no text to post by hand; refused once, then sent.
  const second = await approve(`Second ${stamp}`, `refused ${stamp}`);
  await page.goto('/content/publish');
  const row = page.getByRole('article', { name: `Second ${stamp}` });
  await expect(row.getByTestId('delivery')).toHaveAttribute('data-state', 'scheduled');
  await expect(row.getByLabel('Link to the published post')).toHaveCount(0);
  await page.goto(`/content?item=${second}`);
  await publishNow();
  await expect(status).toHaveAttribute('data-state', 'failed');
  await expect(status.getByText(/may no longer post in the channel/)).toBeVisible();
  await publishNow();
  await expect(page.getByRole('link', { name: /Published: https:\/\/t\.me\// })).toBeVisible();

  // Telegram never answered: no retry on offer, only what is in the channel.
  const third = await approve(`Third ${stamp}`, `no answer ${stamp}`);
  await page.goto(`/content?item=${third}`);
  await publishNow();
  await expect(status).toHaveAttribute('data-state', 'unknown');
  await expect(status.getByRole('button', { name: /Publish now|Try again/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Mark published' })).toHaveCount(0);
  await expect(status.getByRole('button', { name: 'It is there' })).toBeDisabled();
  await status.getByLabel('Link to the message').fill('https://t.me/e2e_news/77');
  await status.getByRole('button', { name: 'It is there' }).click();
  await expect(page.getByRole('link', { name: 'Published: https://t.me/e2e_news/77' })).toBeVisible();
});
