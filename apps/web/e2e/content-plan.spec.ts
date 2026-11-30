/**
 * The content plan end to end (plan 2026-11-30-001, U3): a brand with an
 * account and a rubric, a thread drafted in the publication's card with the
 * brand's checks live as it is typed, submitted for review, approved in bulk
 * from the Inbox queue, its approved snapshot on the card, and marked
 * published against that snapshot.
 */
import { test, expect } from '@playwright/test';
import { login, api } from './utils';

/** Tomorrow at 10:00, as a datetime-local field takes it. */
function tomorrowAtTen(): string {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T10:00`;
}

test('a thread goes from draft through bulk approval in Inbox to its snapshot', async ({ page }) => {
  await login(page);
  const stamp = Date.now().toString(36).toUpperCase().replace(/[^A-Z]/g, '').slice(-3).padEnd(3, 'Q');

  // A brand that bans the em dash, with an X account and a rubric.
  const types = await api<{ data: { id: string; requiresClient: boolean }[] }>(page, 'get', '/project-types');
  const internal = types.data.find((ty) => !ty.requiresClient)!;
  const project = await api<{ id: string }>(page, 'post', '/projects', { name: `Content ${stamp}`, key: `C${stamp}`, projectTypeId: internal.id });
  const networks = await api<{ data: { id: string; kind: string }[] }>(page, 'get', '/content/networks');
  const x = networks.data.find((n) => n.kind === 'x')!;
  const brand = await api<{ id: string }>(page, 'post', '/content/brands', { projectId: project.id, name: `Ordi ${stamp}`, color: '#1f6feb', bannedSymbols: ['—'] });
  await api(page, 'post', `/content/brands/${brand.id}/accounts`, { networkId: x.id, handle: `@ordi_${stamp.toLowerCase()}` });
  await api(page, 'post', `/content/brands/${brand.id}/rubrics`, { name: 'Product', targetShare: 40 });

  // A new thread from the plan opens in its card.
  await page.goto('/content');
  await expect(page.getByTestId('content-month')).toBeVisible();
  await page.getByRole('button', { name: 'New publication' }).click();
  const dialog = page.getByRole('dialog', { name: 'New publication' });
  await dialog.locator('select').first().selectOption({ label: `Ordi ${stamp} · X · @ordi_${stamp.toLowerCase()}` });
  await dialog.locator('select').nth(1).selectOption('thread');
  await dialog.getByPlaceholder('What it is about, in a few words').fill('Launch thread');
  await dialog.getByRole('button', { name: 'Create' }).click();

  const card = page.getByRole('dialog', { name: 'Launch thread' });
  await expect(card).toBeVisible();
  await expect(page).toHaveURL(/[?&]item=/);

  // Two parts; the brand's ban shows under the part as it is typed.
  await card.getByLabel('Part 1', { exact: true }).fill('We are launching ordi content planning today.');
  await card.getByRole('button', { name: 'Add part' }).click();
  await card.getByLabel('Part 2', { exact: true }).fill('Approval is by a person — always.');
  await expect(card.getByText('Uses "—", which the brand bans.')).toBeVisible();
  await expect(card.getByTestId('part-counter-1')).toHaveText('33 / 280');
  // Fixing it clears the warning before anything is saved.
  await card.getByLabel('Part 2', { exact: true }).fill('Approval is by a person, always.');
  await expect(card.getByText('Uses "—", which the brand bans.')).toHaveCount(0);

  await card.locator('input[type="datetime-local"]').fill(tomorrowAtTen());
  await card.locator('label', { hasText: 'Rubric' }).locator('select').selectOption({ label: 'Product' });
  await card.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Saved', { exact: true }).first()).toBeVisible();

  await card.getByRole('button', { name: 'Submit for review' }).click();
  await expect(card.getByText('In review', { exact: true })).toBeVisible();
  const itemId = new URL(page.url()).searchParams.get('item')!;

  // The Inbox queue lists it with its whole text; approve it in bulk.
  await page.goto('/inbox');
  const queue = page.getByTestId('review-queue');
  await expect(queue.getByText('Approval is by a person, always.')).toBeVisible();
  await queue.getByRole('checkbox', { name: 'Select "Launch thread"' }).click();
  await queue.getByRole('button', { name: 'Approve selected (1)' }).click();
  await expect(page.getByTestId('review-result')).toContainText('Approved: Launch thread');
  // The answer stays after the approved item has left the queue, until it is dismissed.
  await expect(queue.getByText('Approval is by a person, always.')).toHaveCount(0);
  await expect(page.getByTestId('review-result')).toContainText('Approved: Launch thread');
  await page.getByTestId('review-result').getByRole('button', { name: 'Dismiss' }).click();
  await expect(page.getByTestId('review-result')).toHaveCount(0);

  // The card now carries the approved snapshot, part by part, with its hash.
  await page.goto(`/content?item=${itemId}`);
  const approved = page.getByRole('dialog', { name: 'Launch thread' });
  await expect(approved.getByText('Approved', { exact: true }).first()).toBeVisible();
  const snapshot = approved.getByRole('region', { name: 'Approved snapshot' });
  await expect(snapshot.getByTestId('snapshot-part-0')).toHaveText('We are launching ordi content planning today.');
  await expect(snapshot.getByTestId('snapshot-part-1')).toHaveText('Approval is by a person, always.');
  await expect(snapshot.getByRole('button', { name: 'Copy the text of part 2' })).toBeVisible();
  await expect(snapshot.getByText(/Hash: [0-9a-f]{64}/)).toBeVisible();

  // Marking it published sends the snapshot hash the dialog was opened on.
  await approved.getByRole('button', { name: 'Mark published' }).click();
  const publish = page.getByRole('dialog', { name: 'Mark published' });
  await publish.getByLabel('Link to the post').fill('https://x.com/ordi/status/1');
  await publish.getByRole('button', { name: 'Mark published' }).click();
  await expect(approved.getByText('Published', { exact: true }).first()).toBeVisible();
});
