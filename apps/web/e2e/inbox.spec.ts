/**
 * The Inbox as one short column: the review queue's posts are rows that open
 * in place, a post is ticked or approved only after it was opened, a strip
 * under the header jumps to a section, a section folds and stays folded, and a
 * section of seven rows or more shows five and keeps the rest behind "Show N
 * more".
 */
import { test, expect, type Page } from '@playwright/test';
import { api, login, wholeReviewQueue } from './utils';

const stampOf = (pad: string) => Date.now().toString(36).toUpperCase().replace(/[^A-Z]/g, '').slice(-3).padEnd(3, pad);

interface Item { id: string; version: number }

/** A brand of its own project with one account, so a post can go to review. */
async function brandAccount(page: Page, name: string, key: string): Promise<string> {
  const types = await api<{ data: { id: string; requiresClient: boolean }[] }>(page, 'get', '/project-types');
  const project = await api<{ id: string }>(page, 'post', '/projects', { name, key, projectTypeId: types.data.find((ty) => !ty.requiresClient)!.id });
  const brand = await api<{ accounts: { id: string }[] }>(page, 'post', '/content/brands', {
    projectId: project.id, name, color: '#1f6feb', accounts: [{ networkId: 'cnet_linkedin', handle: name, url: 'https://www.linkedin.com/company/example/' }],
  });
  return brand.accounts[0]!.id;
}

async function inReview(page: Page, accountId: string, topic: string, at: Date, parts: string[]): Promise<Item> {
  const item = await api<Item>(page, 'post', '/content/items', { accountId, topic, publishAt: at.toISOString(), parts: parts.map((body) => ({ body })) });
  const sent = await api<{ version: number }>(page, 'post', `/content/items/${item.id}/submit`, { version: item.version });
  return { id: item.id, version: sent.version };
}

const inDays = (n: number) => new Date(Date.now() + n * 86_400_000);
const row = (page: Page, topic: string) => page.getByTestId('review-row').filter({ hasText: topic });

test('a post is ticked only after it was opened, and a post that changed has to be opened again', async ({ page }) => {
  await login(page);
  const stamp = stampOf('T');
  const account = await brandAccount(page, `Tick ${stamp}`, `T${stamp}`);
  const first = await inReview(page, account, `Pricing ${stamp}`, inDays(2), [`Pricing ${stamp}: the text as it was sent.`]);
  const second = await inReview(page, account, `Hiring ${stamp}`, inDays(3), [`Hiring ${stamp}, in full.`]);

  await page.goto('/inbox');
  await wholeReviewQueue(page);
  const queue = page.getByTestId('review-queue');
  const pricing = row(page, `Pricing ${stamp}`);
  const tick = pricing.getByRole('checkbox', { name: `Select "Pricing ${stamp}"` });

  // A row says what the post is, and not its text: unread, it cannot be ticked.
  await expect(pricing).toBeVisible();
  await expect(queue.getByText(`Pricing ${stamp}: the text as it was sent.`)).toHaveCount(0);
  await expect(tick).toBeDisabled();
  await expect(queue.getByRole('button', { name: 'Approve selected (0)' })).toBeDisabled();

  // Opened, it shows the whole text, and may be ticked. Closed again, it keeps its tick.
  await pricing.getByRole('button', { name: new RegExp(`Pricing ${stamp}`), expanded: false }).click();
  await expect(pricing.getByText(`Pricing ${stamp}: the text as it was sent.`)).toBeVisible();
  await expect(pricing.getByRole('link', { name: 'Open in the content plan' })).toHaveAttribute('href', `/content?item=${first.id}`);
  await tick.click();
  await expect(tick).toBeChecked();
  await expect(queue.getByRole('button', { name: 'Approve selected (1)' })).toBeEnabled();
  await pricing.getByRole('button', { name: new RegExp(`Pricing ${stamp}`), expanded: true }).click();
  await expect(pricing.getByText(`Pricing ${stamp}: the text as it was sent.`)).toHaveCount(0);
  await expect(tick).toBeChecked();

  // Its text changes while it waits, and nothing tells the page: approving is refused, since that text was never read.
  // The queue's reload is held here, as on a slow connection: the person is faster than the new text.
  const edited = await api<{ status: string }>(page, 'patch', `/content/items/${first.id}`, { version: first.version, parts: [{ body: `Pricing ${stamp}: rewritten since.` }] });
  expect(edited.status).toBe('in_review');
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const reload = /\/api\/v1\/content\/items\?status=in_review/;
  await page.route(reload, async (route) => { await held; await route.continue(); });
  await queue.getByRole('button', { name: 'Approve selected (1)' }).click();
  await expect(page.getByTestId('review-result')).toContainText(`Changed while you were reading, so left in review: Pricing ${stamp}`);
  // The tick is gone, and so is the right to tick it unread.
  await expect(pricing.getByTestId('review-moved')).toBeVisible();
  await expect(tick).not.toBeChecked();
  await expect(tick).toBeDisabled();
  await expect(queue.getByRole('button', { name: 'Approve selected (0)' })).toBeDisabled();
  // What the page still holds is the old text. Pressing the row does not show it as read, and the mark stays.
  await expect(pricing.getByTestId('review-refreshing')).toBeVisible();
  await pricing.getByRole('button', { name: new RegExp(`Pricing ${stamp}`), expanded: false }).click();
  await expect(pricing.getByRole('button', { name: new RegExp(`Pricing ${stamp}`) })).toHaveAttribute('aria-expanded', 'false');
  await expect(queue.getByText(`Pricing ${stamp}: the text as it was sent.`)).toHaveCount(0);
  await expect(pricing.getByTestId('review-moved')).toBeVisible();
  await expect(tick).toBeDisabled();

  // The new text arrives: the row can be opened, at the text as it is now, and then ticked and approved.
  release();
  await expect(pricing.getByTestId('review-refreshing')).toHaveCount(0);
  await page.unroute(reload);
  await expect(pricing.getByTestId('review-moved')).toBeVisible();
  await expect(tick).toBeDisabled();
  await pricing.getByRole('button', { name: new RegExp(`Pricing ${stamp}`), expanded: false }).click();
  await expect(pricing.getByText(`Pricing ${stamp}: rewritten since.`)).toBeVisible();
  await expect(pricing.getByTestId('review-moved')).toHaveCount(0);
  await pricing.getByRole('checkbox', { name: `Add "Pricing ${stamp}" to the selection` }).click();
  await expect(tick).toBeChecked();
  await queue.getByRole('button', { name: 'Approve selected (1)' }).click();
  await expect(page.getByTestId('review-result')).toContainText(`Approved: Pricing ${stamp}`);
  await expect(pricing).toHaveCount(0);

  // The other order: the new text is there before the person comes back to the row.
  const hiring = row(page, `Hiring ${stamp}`);
  const hiringTick = hiring.getByRole('checkbox', { name: `Select "Hiring ${stamp}"` });
  await hiring.getByRole('button', { name: new RegExp(`Hiring ${stamp}`), expanded: false }).click();
  await hiringTick.click();
  await api(page, 'patch', `/content/items/${second.id}`, { version: second.version, parts: [{ body: `Hiring ${stamp}, rewritten.` }] });
  await queue.getByRole('button', { name: 'Approve selected (1)' }).click();
  await expect(page.getByTestId('review-result')).toContainText(`Changed while you were reading, so left in review: Hiring ${stamp}`);
  await expect(hiring.getByTestId('review-moved')).toBeVisible();
  await expect(hiring.getByTestId('review-refreshing')).toHaveCount(0);
  await expect(hiring.getByRole('button', { name: new RegExp(`Hiring ${stamp}`) })).toHaveAttribute('aria-expanded', 'false');
  await expect(hiringTick).toBeDisabled();
  await hiring.getByRole('button', { name: new RegExp(`Hiring ${stamp}`), expanded: false }).click();
  await expect(hiring.getByText(`Hiring ${stamp}, rewritten.`)).toBeVisible();
  await expect(hiring.getByText(`Hiring ${stamp}, in full.`)).toHaveCount(0);
  await expect(hiring.getByTestId('review-moved')).toHaveCount(0);
  await expect(hiringTick).toBeEnabled();
});

test('a ticked post that changes closes and loses its tick as soon as the queue is refreshed', async ({ page }) => {
  await login(page);
  const stamp = stampOf('R');
  const account = await brandAccount(page, `Refresh ${stamp}`, `R${stamp}`);
  const post = await inReview(page, account, `Hiring ${stamp}`, inDays(3), [`Hiring ${stamp}, in full.`]);

  await page.goto('/inbox');
  await wholeReviewQueue(page);
  const queue = page.getByTestId('review-queue');
  const hiring = row(page, `Hiring ${stamp}`);
  const tick = hiring.getByRole('checkbox', { name: `Select "Hiring ${stamp}"` });
  await hiring.getByRole('button', { name: new RegExp(`Hiring ${stamp}`), expanded: false }).click();
  await tick.click();
  await expect(queue.getByRole('button', { name: 'Approve selected (1)' })).toBeEnabled();

  // It changes, and the page hears of it (another post is submitted, which refreshes the queue):
  // the row closes and loses its tick before anything is sent.
  await api(page, 'patch', `/content/items/${post.id}`, { version: post.version, parts: [{ body: `Hiring ${stamp}, rewritten.` }] });
  await inReview(page, account, `Later ${stamp}`, inDays(4), [`Later ${stamp}, in full.`]);
  await expect(hiring.getByTestId('review-moved')).toBeVisible();
  await expect(hiring.getByText(`Hiring ${stamp}, rewritten.`)).toHaveCount(0);
  await expect(tick).not.toBeChecked();
  await expect(tick).toBeDisabled();
  await expect(queue.getByRole('button', { name: 'Approve selected (0)' })).toBeDisabled();
});

test('one opened post is approved on its own, and the answer stays when the section is folded', async ({ page }) => {
  await login(page);
  const stamp = stampOf('O');
  const account = await brandAccount(page, `Single ${stamp}`, `O${stamp}`);
  const item = await inReview(page, account, `Roadmap ${stamp}`, inDays(2), [`Roadmap ${stamp}, in full.`]);

  await page.goto('/inbox');
  await wholeReviewQueue(page);
  const queue = page.getByTestId('review-queue');
  const post = row(page, `Roadmap ${stamp}`);
  await post.getByRole('button', { name: new RegExp(`Roadmap ${stamp}`) }).click();
  await expect(post.getByText(`Roadmap ${stamp}, in full.`)).toBeVisible();
  await post.getByRole('button', { name: 'Approve', exact: true }).click();

  await expect(page.getByTestId('review-result')).toContainText(`Approved: Roadmap ${stamp}`);
  await expect(post).toHaveCount(0);
  expect((await api<{ status: string }>(page, 'get', `/content/items/${item.id}`)).status).toBe('approved');

  // Folding the section hides its rows and keeps the answer.
  const heading = queue.getByRole('button', { name: /^In review/ });
  if (await heading.getAttribute('aria-expanded') === 'true') await heading.click();
  await expect(heading).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByTestId('review-result')).toContainText(`Approved: Roadmap ${stamp}`);
});

test('the strip jumps to a section, and a folded section stays folded after a reload', async ({ page }) => {
  await login(page);
  const stamp = stampOf('S');
  const account = await brandAccount(page, `Strip ${stamp}`, `S${stamp}`);
  await inReview(page, account, `Waiting ${stamp}`, inDays(2), [`Waiting ${stamp}, in full.`]);
  // Approved and due an hour ago: it waits in "To publish".
  const due = await inReview(page, account, `Due ${stamp}`, new Date(Date.now() - 3_600_000), [`Due ${stamp}, in full.`]);
  await api(page, 'post', `/content/items/${due.id}/approve`, { version: due.version });

  // A low window, so "To publish" starts below the fold.
  await page.setViewportSize({ width: 1100, height: 420 });
  await page.goto('/inbox');
  const strip = page.getByTestId('inbox-strip');
  const publish = page.getByRole('button', { name: /^To publish/, expanded: true });
  await expect(strip.getByRole('button', { name: /^In review/ })).toBeVisible();
  await strip.getByRole('button', { name: /^To publish/ }).click();
  await expect(publish).toBeFocused();
  await expect(publish).toBeInViewport();
  await expect(page.getByRole('link', { name: new RegExp(`Due ${stamp}`) })).toBeInViewport();
  // The strip is still there to go back with.
  await expect(strip).toBeInViewport();

  // Folded, a section keeps its heading and its count, and stays so on this device.
  const review = page.getByTestId('review-queue').getByRole('button', { name: /^In review/ });
  await strip.getByRole('button', { name: /^In review/ }).click();
  await expect(review).toBeFocused();
  await review.click();
  await expect(review).toHaveAttribute('aria-expanded', 'false');
  await expect(row(page, `Waiting ${stamp}`)).toBeHidden();
  await page.reload();
  await expect(review).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('link', { name: new RegExp(`Due ${stamp}`) })).toBeVisible();
  await expect(row(page, `Waiting ${stamp}`)).toBeHidden();

  // Its chip opens it again on the way there.
  await strip.getByRole('button', { name: /^In review/ }).click();
  await expect(review).toHaveAttribute('aria-expanded', 'true');
  await expect(review).toBeFocused();
  await wholeReviewQueue(page);
  await expect(row(page, `Waiting ${stamp}`)).toBeVisible();
});

test('a section of seven rows or more shows five and the rest on request', async ({ page }) => {
  await login(page);
  const stamp = stampOf('L');
  const account = await brandAccount(page, `Long ${stamp}`, `L${stamp}`);
  // Far ahead, so these are the last of the queue whatever else waits in it.
  for (let i = 0; i < 7; i++) await inReview(page, account, `Batch ${stamp} ${i + 1}`, inDays(300 + i), [`Batch ${stamp} ${i + 1}, in full.`]);
  const waiting = (await api<{ data: { access: { review: boolean } }[] }>(page, 'get', '/content/items?status=in_review&undated=1&limit=500')).data.filter((i) => i.access.review).length;

  // A low window: the last rows are a scroll away.
  await page.setViewportSize({ width: 1100, height: 420 });
  await page.goto('/inbox');
  const queue = page.getByTestId('review-queue');
  const rows = queue.getByTestId('review-row');
  await expect(queue.getByRole('button', { name: /^In review/ })).toContainText(String(waiting));
  await expect(rows).toHaveCount(5);
  await expect(row(page, `Batch ${stamp} 7`)).toHaveCount(0);

  await queue.getByRole('button', { name: `Show ${waiting - 5} more` }).click();
  await expect(rows).toHaveCount(waiting);
  await expect(row(page, `Batch ${stamp} 7`)).toBeVisible();
  // The rows came in above the button: the keyboard is on the first of them, not left behind under them.
  await expect(rows.nth(5).getByRole('button', { expanded: false })).toBeFocused();
  // Down at the last row, "Approve selected" is still in reach: the section's header stays under the strip.
  await row(page, `Batch ${stamp} 7`).scrollIntoViewIfNeeded();
  await expect(row(page, `Batch ${stamp} 7`)).toBeInViewport();
  await expect(queue.getByRole('button', { name: 'Approve selected (0)' })).toBeInViewport();

  await queue.getByRole('button', { name: 'Show fewer' }).click();
  await expect(row(page, `Batch ${stamp} 7`)).toBeHidden();
  await expect(queue.getByRole('button', { name: `Show ${waiting - 5} more` })).toBeFocused();
});

test('on a phone the strip scrolls sideways, a post opens in place and "Approve selected" stays in reach', async ({ page }) => {
  await login(page);
  const stamp = stampOf('M');
  const account = await brandAccount(page, `Phone ${stamp}`, `M${stamp}`);
  const paragraphs = Array.from({ length: 12 }, (_, i) => `Paragraph ${i + 1} of ${stamp}: long enough to wrap onto a second line on a phone.`);
  await inReview(page, account, `Field notes ${stamp}`, inDays(2), [paragraphs.join('\n\n')]);
  const due = await inReview(page, account, `Due ${stamp}`, new Date(Date.now() - 3_600_000), [`Due ${stamp}, in full.`]);
  await api(page, 'post', `/content/items/${due.id}/approve`, { version: due.version });
  // A third section, so the strip is wider than the phone: today's suggestions are decided, older ones wait.
  await page.route('**/api/v1/suggestions', (route) => (route.request().method() === 'GET'
    ? route.fulfill({ json: { enabled: true, today: [], more: [], moreTotal: 43, unseen: 0 } })
    : route.continue()));

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/inbox');
  await wholeReviewQueue(page);
  const strip = page.getByTestId('inbox-strip');
  const queue = page.getByTestId('review-queue');

  // The strip scrolls sideways; the page does not.
  expect(await strip.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  // Its last chip is reached, and counts what waits behind "N more", not a zero.
  const noticed = strip.getByRole('button', { name: /^ordi noticed/ });
  await expect(noticed).toContainText('43');
  await noticed.click();
  await expect(noticed).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole('button', { name: /^ordi noticed\s*43/, expanded: true })).toBeFocused();

  // A post opens in place, inside the width of the phone.
  await strip.getByRole('button', { name: /^In review/ }).click();
  const post = row(page, `Field notes ${stamp}`);
  await post.getByRole('button', { name: new RegExp(`Field notes ${stamp}`), expanded: false }).click();
  await expect(post.getByText(`Paragraph 1 of ${stamp}`)).toBeVisible();
  const box = (await post.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  // At the end of a long text, "Approve selected" is still on screen, and takes the post ticked there.
  await post.getByRole('button', { name: 'Approve', exact: true }).scrollIntoViewIfNeeded();
  await expect(post.getByText(`Paragraph 12 of ${stamp}`)).toBeInViewport();
  await post.getByRole('checkbox', { name: `Add "Field notes ${stamp}" to the selection` }).click();
  await expect(queue.getByRole('button', { name: 'Approve selected (1)' })).toBeInViewport({ ratio: 1 });
  await expect(queue.getByRole('button', { name: 'Approve selected (1)' })).toBeEnabled();
});
