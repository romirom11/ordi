/**
 * The content plan end to end (plan 2026-11-30-001, U3): a brand with an
 * account and a rubric, a thread drafted in the publication's card with the
 * brand's checks live as it is typed, submitted for review, opened and
 * approved in bulk from the Inbox queue, its approved snapshot on the card, and marked
 * published against that snapshot. Then the media library (U6): an image
 * uploaded to a brand's library, attached on a card, and pinned into the
 * approved snapshot.
 */
import { deflateSync } from 'node:zlib';
import { test, expect, type Locator, type Page } from '@playwright/test';
import { login, api, wholeReviewQueue } from './utils';

/** Tomorrow, typed into a date field as yyyy-MM-dd. */
function tomorrow(): string {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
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

  // Written in the composer, it is saved as a draft and opens in its card.
  await page.goto('/content');
  await expect(page.getByTestId('content-month')).toBeVisible();
  await page.getByRole('button', { name: 'New publication' }).click();
  const dialog = page.getByRole('dialog', { name: 'New publication' });
  await dialog.getByRole('button', { name: 'Account', exact: true }).click();
  await page.getByRole('menuitemradio', { name: `Ordi ${stamp} · @ordi_${stamp.toLowerCase()}` }).click();
  await dialog.getByLabel('Part 1', { exact: true }).fill('We are launching ordi content planning today.');
  await dialog.getByRole('button', { name: /^Details/ }).click();
  await dialog.getByPlaceholder('What it is about, in a few words').fill('Launch thread');
  await dialog.getByRole('button', { name: 'Save draft' }).click();

  const card = page.getByRole('dialog', { name: 'Launch thread' });
  await expect(card).toBeVisible();
  await expect(page).toHaveURL(/[?&]item=/);

  // A second part makes the post a thread; the brand's ban shows under the part as it is typed.
  await card.getByRole('button', { name: 'Add part' }).click();
  await card.getByLabel('Part 2', { exact: true }).fill('Approval is by a person — always.');
  await expect(card.getByText('Uses "—", which the brand bans.')).toBeVisible();
  await expect(card.getByTestId('part-counter-1')).toHaveText('33 / 280');
  // Fixing it clears the warning before anything is saved.
  await card.getByLabel('Part 2', { exact: true }).fill('Approval is by a person, always.');
  await expect(card.getByText('Uses "—", which the brand bans.')).toHaveCount(0);

  // Tomorrow at 10:00, on the app's own date and time fields.
  await card.getByLabel('Publish at', { exact: true }).fill(tomorrow());
  await card.getByLabel('Publish at', { exact: true }).press('Enter');
  await card.getByLabel('Time', { exact: true }).fill('10:00');
  // The brand's rubric came with the composer; the fold says what it holds.
  await expect(card.getByRole('button', { name: /^Details/ })).toContainText('Thread · Product · Launch thread');
  await card.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Saved', { exact: true }).first()).toBeVisible();

  await card.getByRole('button', { name: 'Submit for review' }).click();
  await expect(card.getByText('In review', { exact: true })).toBeVisible();
  const itemId = new URL(page.url()).searchParams.get('item')!;

  // The Inbox queue lists it as one row, which says it is a thread of two parts and cannot be ticked unread.
  // The count next to Inbox holds it too: what the app is told on the way in.
  const counted = page.waitForResponse((r) => r.url().endsWith('/inbox/count') && r.ok());
  await page.goto('/inbox');
  const inReview = ((await (await counted).json()) as { review: number }).review;
  expect(inReview).toBeGreaterThan(0);
  await wholeReviewQueue(page);
  const queue = page.getByTestId('review-queue');
  const row = queue.getByTestId('review-row').filter({ hasText: 'Launch thread' });
  await expect(row).toContainText('2 parts');
  await expect(queue.getByText('Approval is by a person, always.')).toHaveCount(0);
  await expect(row.getByRole('checkbox', { name: 'Select "Launch thread"' })).toBeDisabled();
  // Opened, it shows every part of the thread; then it is ticked and approved in bulk.
  await row.getByRole('button', { name: /Launch thread/, expanded: false }).click();
  await expect(row.getByText('We are launching ordi content planning today.')).toBeVisible();
  await expect(row.getByText('Approval is by a person, always.')).toBeVisible();
  await row.getByRole('checkbox', { name: 'Select "Launch thread"' }).click();
  // Approved, it leaves the count without waiting for the next minute's poll.
  const recounted = page.waitForResponse(
    async (r) => r.url().endsWith('/inbox/count') && r.ok() && ((await r.json()) as { review: number }).review === inReview - 1,
    { timeout: 10_000 },
  );
  await queue.getByRole('button', { name: 'Approve selected (1)' }).click();
  await expect(page.getByTestId('review-result')).toContainText('Approved: Launch thread');
  await recounted;
  // The answer stays after the approved item has left the queue, until it is dismissed.
  await expect(row).toHaveCount(0);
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
  // It says what happens next: nobody posts it but a person, at its time.
  await expect(approved.getByTestId('next-step')).toContainText('That day the text waits in "To publish"');

  // Marking it published sends the snapshot hash the dialog was opened on.
  await approved.getByRole('button', { name: 'Mark published' }).click();
  const publish = page.getByRole('dialog', { name: 'Mark published' });
  await publish.getByLabel('Link to the post').fill('https://x.com/ordi/status/1');
  await publish.getByRole('button', { name: 'Mark published' }).click();
  await expect(approved.getByText('Published', { exact: true }).first()).toBeVisible();
});

/** A solid-colour PNG of this size, made here so the library shows a real thumbnail. */
function png(width: number, height: number, rgb: [number, number, number]): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // truecolour
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: width }, () => rgb).flat())]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Screenshots for the PR, only when asked for (E2E_SCREENSHOT_DIR). */
async function shot(target: Page | Locator, name: string): Promise<void> {
  const dir = process.env.E2E_SCREENSHOT_DIR;
  if (dir) await target.screenshot({ path: `${dir}/${name}.png` });
}

test('media from the library is attached to a publication and pinned into its approved snapshot', async ({ page }) => {
  await login(page);
  const stamp = Date.now().toString(36).toUpperCase().replace(/[^A-Z]/g, '').slice(-3).padEnd(3, 'M');
  const types = await api<{ data: { id: string; requiresClient: boolean }[] }>(page, 'get', '/project-types');
  const internal = types.data.find((ty) => !ty.requiresClient)!;
  const project = await api<{ id: string }>(page, 'post', '/projects', { name: `Media ${stamp}`, key: `M${stamp}`, projectTypeId: internal.id });
  const networks = await api<{ data: { id: string; kind: string }[] }>(page, 'get', '/content/networks');
  const x = networks.data.find((n) => n.kind === 'x')!;
  const brand = await api<{ id: string }>(page, 'post', '/content/brands', { projectId: project.id, name: `Solovei ${stamp}`, color: '#d9480f' });
  const account = await api<{ id: string }>(page, 'post', `/content/brands/${brand.id}/accounts`, { networkId: x.id, handle: `@solovei_${stamp.toLowerCase()}` });
  const rubric = await api<{ id: string }>(page, 'post', `/content/brands/${brand.id}/rubrics`, { name: 'Analytics' });
  const publishAt = new Date(Date.now() + 2 * 86_400_000).toISOString();
  const item = await api<{ id: string }>(page, 'post', '/content/items', {
    accountId: account.id, rubricId: rubric.id, publishAt, topic: 'Launch with a cover', parts: [{ body: 'Calls, analysed: the December report.' }],
  });

  // Upload into the brand's library from the Media tab.
  await page.goto('/content/media');
  // The brand filter, behind the floating Filter button; the upload goes to the brand filtered to.
  await page.getByRole('button', { name: 'Filter', exact: true }).click();
  await page.getByRole('button', { name: 'Brand', exact: true }).click();
  await page.getByRole('button', { name: `Solovei ${stamp}` }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('filter-chips')).toContainText(`Solovei ${stamp}`);
  await page.getByTestId('media-file-input').setInputFiles([
    { name: 'launch-cover.png', mimeType: 'image/png', buffer: png(1600, 900, [217, 72, 15]) },
    { name: 'december-banner.png', mimeType: 'image/png', buffer: png(1500, 500, [31, 111, 235]) },
    { name: 'report-card.png', mimeType: 'image/png', buffer: png(1080, 1080, [47, 158, 68]) },
  ]);
  await expect(page.getByText('Added 3 files to the library').first()).toBeVisible();
  const tile = page.getByTestId('media-grid').getByRole('button', { name: /launch-cover/ });
  await expect(tile).toBeVisible();
  await shot(page, 'media-grid');

  // In its panel: for X, at the Header size, approved. The image's real size does not match, and says so.
  await tile.click();
  const panel = page.getByRole('dialog', { name: 'launch-cover' });
  await panel.getByRole('button', { name: 'X', exact: true }).click();
  await panel.getByRole('button', { name: 'Use Header, 1500×500' }).click();
  await panel.getByRole('button', { name: 'Status', exact: true }).click();
  await page.getByRole('menuitemradio', { name: 'Approved', exact: true }).click();
  await panel.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Asset saved').first()).toBeVisible();
  await expect(panel.getByTestId('asset-size-warning')).toContainText('1600×900');
  await panel.getByRole('img', { name: 'launch-cover' }).scrollIntoViewIfNeeded();
  await shot(panel, 'asset-panel');

  // On the publication's card: attach it from the library, submit and approve.
  await page.goto(`/content?item=${item.id}`);
  const card = page.getByRole('dialog', { name: 'Launch with a cover' });
  await card.getByRole('button', { name: 'Attach from library' }).click();
  await page.getByTestId('media-picker').getByRole('button', { name: /launch-cover/ }).click();
  await expect(page.getByText('Media attached').first()).toBeVisible();
  await expect(card.getByTestId('item-media').getByText('launch-cover')).toBeVisible();
  // The banner is for no network in particular, and the picker shows it all the same.
  await card.getByRole('button', { name: 'Attach from library' }).click();
  await page.getByTestId('media-picker').getByRole('button', { name: /december-banner/ }).click();
  await expect(card.getByTestId('item-media').getByText('december-banner')).toBeVisible();

  // A thumbnail opens the file inside ordi, not in a new tab; ← and → step through the card's media.
  const tabs = page.context().pages().length;
  await card.getByTestId('item-media').getByRole('button', { name: 'Open file: launch-cover' }).click();
  const viewer = page.getByRole('dialog', { name: 'launch-cover' });
  const loaded = (img: Locator) => expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete ? el.naturalWidth : 0)).toBeGreaterThan(0);
  await expect(viewer.getByRole('img', { name: 'launch-cover.png' })).toBeVisible();
  await loaded(viewer.getByRole('img', { name: 'launch-cover.png' }));
  await expect(viewer.getByTestId('media-preview-position')).toHaveText('1 of 2');
  await shot(viewer, 'media-preview');
  await page.keyboard.press('ArrowRight');
  const next = page.getByRole('dialog', { name: 'december-banner' });
  await expect(next.getByRole('img', { name: 'december-banner.png' })).toBeVisible();
  await loaded(next.getByRole('img', { name: 'december-banner.png' }));
  await expect(next.getByTestId('media-preview-position')).toHaveText('2 of 2');
  await next.getByRole('button', { name: 'Previous file' }).click();
  await expect(viewer.getByRole('img', { name: 'launch-cover.png' })).toBeVisible();
  expect(page.context().pages()).toHaveLength(tabs);
  await page.keyboard.press('Escape');
  await expect(viewer).toBeHidden();
  await expect(card).toBeVisible();

  await card.getByRole('button', { name: 'Submit for review' }).click();
  await expect(card.getByText('In review', { exact: true })).toBeVisible();
  await card.getByRole('button', { name: 'Approve', exact: true }).click();

  // The approved snapshot pins the media, and the card warns that changing them withdraws it.
  const snapshot = card.getByRole('region', { name: 'Approved snapshot' });
  await expect(snapshot.getByTestId('snapshot-media')).toContainText('launch-cover');
  await expect(card.getByTestId('media-approved-warning')).toBeVisible();
  const read = await api<{ snapshot: { assets: string[] }; assets: { assetVersionId: string }[] }>(page, 'get', `/content/items/${item.id}`);
  expect(read.snapshot.assets).toEqual(read.assets.map((a) => a.assetVersionId));
  await card.getByRole('region', { name: 'Media' }).scrollIntoViewIfNeeded();
  await shot(card, 'card-with-media');
  await snapshot.getByTestId('snapshot-media').scrollIntoViewIfNeeded();
  await shot(card, 'card-snapshot-media');
});
