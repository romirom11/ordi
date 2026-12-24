/**
 * Client approval by link (plan 2026-12-24-004, U6): the team makes a link,
 * a visitor without an account approves one post and returns another, the
 * cards say it was through the link, and a link turned off stops opening.
 */
import { test, expect, type Locator, type Page } from '@playwright/test';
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
  // It stays where it was, answered and with nothing left to press.
  const approved = posts.filter({ hasText: 'We open on Saturday.' });
  await expect(approved.getByTestId('review-answer')).toHaveText('You approved this post');
  await expect(approved.getByRole('button', { name: 'Approve' })).toHaveCount(0);
  await expect(visitor.getByText('Waiting for you: 1')).toBeVisible();

  // The team corrects the other one meanwhile: the old text cannot be decided on.
  const now = await api<{ version: number }>(page, 'get', `/content/items/${long}`);
  const back = await api<{ version: number }>(page, 'post', `/content/items/${long}/return`, { version: now.version, comment: 'A typo' });
  const edited = await api<{ version: number }>(page, 'patch', `/content/items/${long}`, { version: back.version, parts: [{ body: 'A corrected text.' }] });
  await api(page, 'post', `/content/items/${long}/submit`, { version: edited.version });
  const open = posts.filter({ has: visitor.getByRole('button', { name: 'Ask for changes' }) });
  await open.getByRole('button', { name: 'Approve' }).click();
  await expect(open.getByText('This post changed while the page was open')).toBeVisible();
  await expect(open).toContainText('A corrected text.');
  await expect(open.getByRole('button', { name: 'Approve' })).toBeDisabled();
  await open.getByRole('button', { name: 'I have read it' }).click();
  await open.getByRole('button', { name: 'Ask for changes' }).click();
  await visitor.getByLabel('What to change').fill('Shorter, please');
  await visitor.getByRole('button', { name: 'Send' }).click();
  const returned = posts.filter({ hasText: 'A corrected text.' });
  await expect(returned.getByTestId('review-answer')).toContainText('You sent it back with a comment');
  await expect(returned.getByTestId('review-answer')).toContainText('Shorter, please');
  await expect(visitor.getByText('Nothing waits for you')).toBeVisible();
  // After a reload only what waits is there.
  await visitor.reload();
  await expect(visitor.getByText('Nothing waits for you')).toBeVisible();
  await expect(posts).toHaveCount(0);

  await page.goto(`/content?item=${good}`);
  await expect(page.getByText(/Approved by Olha \(via client link\)/)).toBeVisible();
  await page.goto(`/content?item=${long}`);
  // Above the text to correct: who asked, and their words.
  const note = page.getByTestId('returned-note');
  await expect(note).toContainText('Olha (via client link) asked for a correction.');
  await expect(note).toContainText('Shorter, please');

  await page.goto('/content');
  await page.getByRole('button', { name: 'Client approval' }).click();
  await dialog.getByRole('combobox', { name: /^Brand/ }).selectOption(brand.id);
  await row.getByRole('button', { name: 'Turn off' }).click();
  await page.getByRole('dialog', { name: 'Turn off this link?' }).getByRole('button', { name: 'Turn off' }).click();
  await expect(row).toHaveAttribute('data-state', 'revoked');
  await visitor.reload();
  await expect(visitor.getByText(/This link does not work/)).toBeVisible();
});

/** Posts of one height, in review behind one link: were one to leave, the button of the next would come right under the finger. */
async function shortPosts(page: Page, count: number) {
  await login(page);
  const key = `T${Array.from({ length: 4 }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join('')}`;
  const types = await api<{ data: { id: string; requiresClient: boolean }[] }>(page, 'get', '/project-types');
  const project = await api<{ id: string }>(page, 'post', '/projects', { name: `Taps ${key}`, key, projectTypeId: types.data.find((ty) => !ty.requiresClient)!.id });
  const brand = await api<{ id: string; accounts: { id: string }[] }>(page, 'post', '/content/brands', { projectId: project.id, name: `Taps ${key}`, accounts: [{ networkId: 'cnet_linkedin', handle: 'Acme' }] });
  const ids: string[] = [];
  for (let n = 1; n <= count; n += 1) {
    const item = await api<{ id: string; version: number }>(page, 'post', '/content/items', { accountId: brand.accounts[0]!.id, topic: `Tap ${n}`, publishAt: new Date(Date.now() + n * 86_400_000).toISOString(), parts: [{ body: `Post number ${n}.` }] });
    await api(page, 'post', `/content/items/${item.id}/submit`, { version: item.version });
    ids.push(item.id);
  }
  const link = await api<{ url: string }>(page, 'post', '/content/review-links', { brandId: brand.id, itemIds: ids });
  return {
    ids, path: new URL(link.url).pathname,
    statuses: () => Promise.all(ids.map((id) => api<{ status: string }>(page, 'get', `/content/items/${id}`).then((i) => i.status))),
  };
}

/** The team corrects a post and puts it in review again. */
async function correct(page: Page, id: string, text: string) {
  const now = await api<{ version: number }>(page, 'get', `/content/items/${id}`);
  const back = await api<{ version: number }>(page, 'post', `/content/items/${id}/return`, { version: now.version, comment: 'A typo' });
  const edited = await api<{ version: number }>(page, 'patch', `/content/items/${id}`, { version: back.version, parts: [{ body: text }] });
  await api(page, 'post', `/content/items/${id}/submit`, { version: edited.version });
}

const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };

/** Two taps of one finger at one point, which is where the button is before the first. */
async function doubleTap(phone: Page, button: Locator) {
  await expect(button).toBeEnabled();
  await button.scrollIntoViewIfNeeded();
  const box = (await button.boundingBox())!;
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  await phone.touchscreen.tap(x, y);
  await phone.waitForTimeout(250);
  await phone.touchscreen.tap(x, y);
}

test('a double tap on a phone answers one post, and a failed answer leaves it open', async ({ page, browser }) => {
  const { path, statuses } = await shortPosts(page, 4);
  const phone = await (await browser.newContext(PHONE)).newPage();
  await phone.goto(path);
  const posts = phone.getByTestId('review-post');
  await expect(posts).toHaveCount(4);
  await doubleTap(phone, posts.nth(0).getByRole('button', { name: 'Approve' }));
  await expect(phone.getByText('You approved this post')).toHaveCount(1);
  await phone.waitForTimeout(500);
  expect(await statuses()).toEqual(['approved', 'in_review', 'in_review', 'in_review']);
  await expect(posts).toHaveCount(4);
  await expect(posts.first()).toContainText('Post number 1.');
  await expect(phone.getByText('Waiting for you: 3')).toBeVisible();

  // On a slow line the second tap comes while the first answer is on its way.
  let sent = 0;
  let fail = false;
  await phone.route('**/decision', async (route) => {
    sent += 1;
    if (fail) return route.abort();
    await new Promise((done) => { setTimeout(done, 800); });
    return route.continue();
  });
  await doubleTap(phone, posts.nth(1).getByRole('button', { name: 'Approve' }));
  await expect(posts.nth(1).getByTestId('review-answer')).toBeVisible();
  expect(sent).toBe(1);
  expect(await statuses()).toEqual(['approved', 'approved', 'in_review', 'in_review']);

  fail = true;
  await posts.nth(2).getByRole('button', { name: 'Approve' }).tap();
  await expect(posts.nth(2).getByRole('alert')).toHaveText('Your answer was not saved. Try again.');
  await expect(posts.nth(2).getByRole('button', { name: 'Approve' })).toBeEnabled();
  expect((await statuses())[2]).toBe('in_review');
});

test('a double tap on a post answered in another tab leaves the next one waiting', async ({ page, browser }) => {
  // Enough of them for the page to stay scrolled where it is when one leaves.
  const { ids, path, statuses } = await shortPosts(page, 7);
  const context = await browser.newContext(PHONE);
  const [one, two] = [await context.newPage(), await context.newPage()];
  await one.goto(path);
  await two.goto(path);
  const posts = two.getByTestId('review-post');
  await expect(posts).toHaveCount(7);
  await one.getByTestId('review-post').first().getByRole('button', { name: 'Approve' }).tap();
  await expect(one.getByText('You approved this post')).toBeVisible();

  // Read from its top: there the next post would come up exactly in its place.
  await posts.first().evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await doubleTap(two, posts.first().getByRole('button', { name: 'Approve' }));
  await two.waitForTimeout(500);
  expect(await statuses()).toEqual(['approved', ...Array(6).fill('in_review')]);
  await expect(posts.first().getByTestId('review-gone')).toHaveText('This post no longer waits for an answer');
  await expect(posts).toHaveCount(7);
  await expect(posts.first().getByRole('button')).toHaveCount(0);
  await expect(two.getByText('Waiting for you: 6')).toBeVisible();

  // Corrected and in review again, it is open for an answer in its old place.
  await correct(page, ids[0]!, 'Corrected number 1.');
  await posts.nth(1).getByRole('button', { name: 'Approve' }).tap(); // the list is read again after an answer
  await expect(posts.first()).toContainText('Corrected number 1.');
  await posts.first().getByRole('button', { name: 'I have read it' }).tap();
  await expect(posts.first().getByRole('button', { name: 'Approve' })).toBeEnabled();
  await expect(two.getByText('Waiting for you: 6')).toBeVisible();
});

test('a double tap on a post whose text changed approves neither the new text nor the next post', async ({ page, browser }) => {
  const { ids, path, statuses } = await shortPosts(page, 7);
  const phone = await (await browser.newContext(PHONE)).newPage();
  await phone.goto(path);
  const posts = phone.getByTestId('review-post');
  await expect(posts).toHaveCount(7);
  const approve = (n: number) => posts.nth(n).getByRole('button', { name: 'Approve' });
  const middle = async (button: Locator) => { const b = (await button.boundingBox())!; return b.y + b.height / 2; };
  await correct(page, ids[0]!, 'Corrected.');
  // The page scrolls to the changed post. The first one shows where the next button ends up...
  await approve(0).tap();
  await expect(posts.nth(0).getByRole('button', { name: 'I have read it' })).toBeInViewport();
  await phone.waitForTimeout(300);
  const lands = await middle(approve(1));
  // ...and the second is tapped there, so the third one's comes under the same finger.
  await correct(page, ids[1]!, 'Corrected.');
  await doubleTap(phone, approve(1));
  await expect(posts.nth(1).getByText('This post changed while the page was open')).toBeVisible();
  await phone.waitForTimeout(500);
  expect(new Set(await statuses())).toEqual(new Set(['in_review']));
  expect(await middle(approve(2))).toBeCloseTo(lands, -1);
  await expect(approve(1)).toBeDisabled();
});
