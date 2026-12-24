/**
 * The ordi assistant end to end (plan 2026-11-28-001, U5): the shortcut or
 * the launcher opens the sidebar, a message becomes a turn the in-process
 * worker runs on a scripted runtime (fake-runtime.ts), and the answer shows
 * in it; the page makes room for it instead of being covered.
 */
import { test, expect, type Page } from '@playwright/test';
import { api, login } from './utils';

type Conversations = { data: Array<{ id: string; title: string }> };
/** The conversations there were before the test; unset while it has not looked. */
let earlier: Set<string> | undefined;

/** Claude access and the assistant on, as someone who manages agents sets them up. */
async function assistantOn(page: Page): Promise<void> {
  await login(page);
  const creds = await api<{ data: unknown[] }>(page, 'get', '/agent-credentials');
  if (!creds.data.length) {
    await api(page, 'post', '/agent-credentials', { provider: 'anthropic', kind: 'api_key', label: 'E2E key', secret: 'sk-ant-e2e-not-a-real-key-0000' });
  }
  await api(page, 'patch', '/assistant/settings', { enabled: true });
  earlier = new Set((await api<Conversations>(page, 'get', '/assistant/conversations')).data.map((c) => c.id));
}

// What a test started is put away, also when it failed: the assistant opens on
// an unread answer, which would take the next test to another conversation.
test.afterEach(async ({ page }) => {
  const kept = earlier;
  earlier = undefined;
  if (!kept) return;
  for (const { id } of (await api<Conversations>(page, 'get', '/assistant/conversations')).data) {
    if (!kept.has(id)) await api(page, 'patch', `/assistant/conversations/${id}`, { archived: true });
  }
});

const sidebar = (page: Page) => page.getByRole('complementary', { name: 'Assistant' });
const launcher = (page: Page) => page.locator('[data-assistant-launcher]');
const composer = (page: Page) => sidebar(page).getByRole('textbox', { name: 'Assistant' });

test('the shortcut opens the assistant, and a message gets its answer', async ({ page }) => {
  await assistantOn(page);

  await page.goto('/');
  // The shell's shortcuts listen once it is up.
  await expect(page.getByRole('link', { name: 'Projects', exact: true })).toBeVisible();
  await page.keyboard.press('ControlOrMeta+j');
  const panel = sidebar(page);
  await expect(panel).toBeVisible();
  await composer(page).fill('Hello from the e2e suite');
  await composer(page).press('Enter');

  await expect(panel.locator('[data-message]').getByText('Hello from the e2e suite', { exact: true })).toBeVisible();
  await expect(panel.getByText('I heard: Hello from the e2e suite')).toBeVisible({ timeout: 30_000 });
  // The first exchange names the conversation.
  await expect(panel.getByRole('heading', { name: 'About Hello from the e2e suite' })).toBeVisible({ timeout: 15_000 });

  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  // The launcher is back in its corner, with focus.
  await expect(launcher(page)).toBeFocused();
});

test('a change that lands while a conversation is still opening is shown', async ({ page }) => {
  await assistantOn(page);
  await page.goto('/');
  // The first read of the new conversation is taken between the end of its turn
  // and the answer, and arrives after the page has heard of the answer.
  let held = false;
  await page.route(/\/assistant\/conversations\/[^/]+$/, async (route) => {
    if (held || route.request().method() !== 'GET') return route.continue();
    held = true;
    const path = `/assistant/conversations/${route.request().url().split('/').pop()!}`;
    type Detail = { conversation: { activeRun: unknown; unread: boolean }; messages: Array<{ role: string }> };
    await expect.poll(async () => (await api<Detail>(page, 'get', path)).messages.some((m) => m.role === 'assistant'), { timeout: 30_000 }).toBe(true);
    // One more change now, so that an event surely comes during this read; the list is read again on it too.
    const heard = page.waitForResponse(async (r) => r.url().endsWith('/assistant/conversations') && r.request().method() === 'GET'
      && (await r.json() as Conversations).data.some((c) => c.title === 'Named meanwhile'));
    await api(page, 'patch', path, { title: 'Named meanwhile' });
    await heard;
    // An event just before may have caused that read: after the release, the last one would hide the fault.
    await page.waitForTimeout(500);
    const now = await api<Detail>(page, 'get', path);
    await route.fulfill({ json: { ...now, conversation: { ...now.conversation, title: '', activeRun: null, unread: false }, messages: now.messages.filter((m) => m.role === 'user') } });
  });
  await launcher(page).click();
  await composer(page).fill('Quick one');
  await composer(page).press('Enter');
  await expect(sidebar(page).getByText('I heard: Quick one')).toBeVisible({ timeout: 40_000 });
  await expect(sidebar(page).getByRole('heading', { name: 'Named meanwhile' })).toBeVisible();
  expect(held).toBe(true);
});

test('the page makes room for the sidebar, which stays through navigation with its draft and its width', async ({ page }) => {
  await assistantOn(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/projects');
  await launcher(page).click();
  const panel = sidebar(page);
  await expect(panel).toBeVisible();
  await expect(launcher(page)).toHaveCount(0);
  // Settled side by side: the page ends where the sidebar starts, and the left menu stays.
  await expect.poll(async () => {
    const main = (await page.locator('main').boundingBox())!;
    return Math.round((await panel.boundingBox())!.x - (main.x + main.width));
  }).toBe(0);
  await expect(page.getByRole('link', { name: 'Projects', exact: true })).toBeVisible();

  await composer(page).fill('Not sent yet');
  const handle = panel.getByRole('separator', { name: 'Resize the assistant' });
  const before = (await panel.boundingBox())!.width;
  await handle.press('ArrowLeft');
  await handle.press('ArrowLeft');
  await expect.poll(async () => (await panel.boundingBox())!.width).toBe(before + 48);

  await page.getByRole('link', { name: 'My tasks', exact: true }).click();
  await expect(page).toHaveURL(/\/my-tasks$/);
  await expect(composer(page)).toHaveValue('Not sent yet');
  await page.keyboard.press('ControlOrMeta+j');
  await expect(panel).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+j');
  await expect(composer(page)).toHaveValue('Not sent yet');
  // Closed again after a reload: it never opens by itself. Its width and the draft are kept.
  await page.reload();
  await expect(launcher(page)).toBeVisible();
  await expect(panel).toHaveCount(0);
  await launcher(page).click();
  await expect(composer(page)).toHaveValue('Not sent yet');
  await expect.poll(async () => (await panel.boundingBox())!.width).toBe(before + 48);
  await composer(page).fill('');
});

test('beside the assistant the left menu is a rail its button hides and shows; it is whole again once the assistant closes', async ({ page }) => {
  await assistantOn(page);
  // Docked, the assistant leaves the app under 900px: room for icons only.
  await page.setViewportSize({ width: 1100, height: 800 });
  await page.goto('/projects');
  const menu = page.locator('#app-sidebar');
  const width = async () => (await menu.boundingBox())?.width;
  await expect.poll(width).toBe(224);
  await launcher(page).click();
  await expect(sidebar(page)).toBeVisible();
  await expect.poll(width).toBe(48);

  // Nothing to expand into, so the button puts the rail away and brings it back.
  const hide = page.getByRole('button', { name: 'Hide menu', exact: true });
  await expect(hide).toHaveAttribute('aria-expanded', 'true');
  await hide.click();
  await expect(menu).toBeHidden();
  await page.getByRole('button', { name: 'Show menu', exact: true }).click();
  await expect.poll(width).toBe(48);
  await page.keyboard.press('ControlOrMeta+Backslash');
  await expect(menu).toBeHidden();
  await page.keyboard.press('ControlOrMeta+Backslash');
  await expect.poll(width).toBe(48);

  // The person never asked for a rail: without the assistant the names are back.
  await page.keyboard.press('ControlOrMeta+j');
  await expect(sidebar(page)).toHaveCount(0);
  await expect.poll(width).toBe(224);
  await expect(page.getByRole('button', { name: 'Collapse menu', exact: true })).toBeVisible();
});

test('the launcher says the assistant is working, then that it answered', async ({ page }) => {
  await assistantOn(page);
  await page.goto('/');
  await launcher(page).click();
  await composer(page).fill('Take your time');
  await composer(page).press('Enter');
  await expect(sidebar(page).locator('[data-message]').getByText('Take your time', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(launcher(page)).toHaveAccessibleName('The assistant is working');
  await expect(launcher(page)).toHaveAccessibleName('The assistant has a new answer', { timeout: 30_000 });
  await launcher(page).click();
  await expect(sidebar(page).getByText('I heard: Take your time')).toBeVisible();
  // Read: closing it again leaves nothing to announce.
  await expect.poll(async () => (await api<{ data: Array<{ unread: boolean }> }>(page, 'get', '/assistant/conversations')).data.some((c) => c.unread)).toBe(false);
  await page.keyboard.press('Escape');
  await expect(launcher(page)).toHaveAccessibleName('Ask the assistant');
});

test('one conversation works while another is started: each keeps its draft, and the header says when the other answered', async ({ page }) => {
  await assistantOn(page);
  await page.goto('/');
  await page.evaluate(() => localStorage.removeItem('ordi:assistant:conversation'));
  await page.reload();
  await launcher(page).click();
  const panel = sidebar(page);
  const history = panel.getByRole('button', { name: /^Conversations/ });
  const say = async (text: string) => { await composer(page).fill(text); await composer(page).press('Enter'); };
  await panel.getByRole('button', { name: 'New conversation' }).click();
  await say('Take your time with the walrus report');
  await expect(panel.getByText('Working…')).toBeVisible();
  await composer(page).fill('Walrus draft');

  // The first one is still at work.
  await panel.getByRole('button', { name: 'New conversation' }).click();
  await expect(composer(page)).toHaveValue('');
  await expect(history).toHaveAccessibleName('Conversations. Working in another conversation');
  // Sent and left at once: the next message does not land in it.
  await say('Take your time with the seal report');
  await panel.getByRole('button', { name: 'New conversation' }).click();
  await say('A quick question');
  await expect(panel.getByText('Take your time with the seal report')).toHaveCount(0);
  await expect(panel.getByText('I heard: A quick question')).toBeVisible({ timeout: 30_000 });
  await expect(history).toHaveAccessibleName('Conversations. New answer in another conversation', { timeout: 30_000 });
  // Nothing switched by itself.
  await expect(panel.getByText('I heard: A quick question')).toBeVisible();
  // On screen while it is still being written; only a finished answer counts as read.
  await expect.poll(async () => (await api<{ data: Array<{ preview: string; unread: boolean; activeRun: unknown }> }>(page, 'get', '/assistant/conversations')).data
    .filter((c) => c.preview.includes('quick question')).map((c) => c.unread || !!c.activeRun)[0], { timeout: 30_000 }).toBe(false);

  await history.click();
  const rows = panel.getByRole('listitem');
  const walrus = rows.filter({ hasText: 'walrus' }).first();
  await expect(walrus).toContainText('New answer');
  await expect(rows.filter({ hasText: 'seal' }).first()).toContainText('New answer', { timeout: 30_000 });
  // Those with news stand above the one that was read.
  await expect(rows.nth(2)).toContainText('quick question');
  await walrus.getByRole('button').first().click();
  await expect(panel.getByText('I heard: Take your time with the walrus report')).toBeVisible();
  await expect(composer(page)).toHaveValue('Walrus draft');
  await composer(page).fill('');
  await expect(history).toHaveAccessibleName('Conversations. New answer in another conversation');
  await history.click();
  await rows.filter({ hasText: 'seal' }).first().getByRole('button').first().click();
  await expect(history).toHaveAccessibleName('Conversations');
});

test('a conversation is found where it was left, and an own message goes to its end', async ({ page }) => {
  await assistantOn(page);
  const long = Array.from({ length: 60 }, (_, i) => `Line ${i + 1}`).join('\n');
  const { conversation: { id } } = await api<{ conversation: { id: string } }>(page, 'post', '/assistant/conversations', { text: long });
  await expect.poll(async () => (await api<{ messages: unknown[] }>(page, 'get', `/assistant/conversations/${id}`)).messages.length, { timeout: 30_000 }).toBe(2);
  await page.goto('/');
  await launcher(page).click();
  const panel = sidebar(page);
  const row = panel.getByRole('listitem').filter({ hasText: 'Line 1' }).first();
  const openRow = async () => {
    await panel.getByRole('button', { name: /^Conversations/ }).click();
    // Seen once, it opens where it was left and not at its new answer.
    await expect(row).not.toContainText('New answer');
    await row.getByRole('button').first().click();
  };
  await expect(panel.locator('[data-message]').last()).toBeInViewport();
  await openRow();
  const scroller = panel.locator('[data-message]').first().locator('xpath=../..');
  const at = () => scroller.evaluate((el) => Math.round(el.scrollTop));
  const fromEnd = () => scroller.evaluate((el) => Math.round(el.scrollHeight - el.clientHeight - el.scrollTop));
  await expect.poll(fromEnd).toBe(0);

  await scroller.evaluate((el) => { el.scrollTop = 200; });
  await expect.poll(at).toBe(200);
  await panel.getByRole('button', { name: 'New conversation' }).click();
  await openRow();
  await expect.poll(at).toBe(200);
  await composer(page).fill('And one more');
  await composer(page).press('Enter');
  await expect(panel.getByText('I heard: And one more')).toBeVisible({ timeout: 30_000 });
  await expect.poll(fromEnd).toBe(0);
});

test('the search reads titles and messages, the archive too, opens at the message, and an archived one is restored', async ({ page }) => {
  await assistantOn(page);
  const made = await api<{ conversation: { id: string } }>(page, 'post', '/assistant/conversations', { text: 'Де договір із Narwhal Studio?' });
  const { id } = made.conversation;
  await expect.poll(async () => (await api<{ messages: unknown[] }>(page, 'get', `/assistant/conversations/${id}`)).messages.length, { timeout: 30_000 }).toBe(2);
  await api(page, 'patch', `/assistant/conversations/${id}`, { title: 'Папери', archived: true });

  await page.goto('/');
  await launcher(page).click();
  const panel = sidebar(page);
  await panel.getByRole('button', { name: /^Conversations/ }).click();
  const box = panel.getByRole('searchbox', { name: 'Search conversations' });
  await expect(box).toBeFocused();
  await box.fill('narwhal');
  const row = panel.getByRole('listitem').filter({ hasText: 'Папери' });
  await expect(row).toContainText('Archived');
  await expect(row.locator('mark').first()).toHaveText('Narwhal');
  await row.getByRole('button').first().click();
  await expect(panel.locator('[data-message]').filter({ hasText: 'I heard: Де договір' })).toBeInViewport();

  // Back to the results as they were; Escape clears the search before it closes the assistant.
  await panel.getByRole('button', { name: /^Conversations/ }).click();
  await expect(box).toHaveValue('narwhal');
  await row.getByRole('button', { name: 'Restore' }).click();
  await expect(row).not.toContainText('Archived');
  await box.press('Escape');
  await expect(box).toHaveValue('');
  await expect(panel.getByRole('listitem').filter({ hasText: 'Папери' })).toBeVisible();
  await box.fill('nothing says this');
  await expect(panel.getByText('Nothing found')).toBeVisible();
});

/** Holds the creation of a conversation until the test lets it go, or makes it fail. */
async function holdCreation(page: Page): Promise<(how: 'ok' | 'fail') => Promise<void>> {
  let go!: (how: 'ok' | 'fail') => void;
  const how = new Promise<'ok' | 'fail'>((resolve) => { go = resolve; });
  await page.route('**/api/v1/assistant/conversations', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    if (await how === 'fail') return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: { code: 'internal', message: 'No luck' } }) });
    return route.continue();
  }, { times: 1 });
  return async (result) => {
    const answered = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/assistant/conversations'));
    go(result);
    await answered;
  };
}

test('a new conversation whose first message failed keeps its text apart from the next one', async ({ page }) => {
  await assistantOn(page);
  await page.goto('/');
  await launcher(page).click();
  const panel = sidebar(page);
  const startNew = panel.getByRole('button', { name: 'New conversation' });
  await startNew.click();
  const answerWith = await holdCreation(page);
  await composer(page).fill('The first, which fails');
  await composer(page).press('Enter');
  await composer(page).fill('typed after it');
  await startNew.click();
  await expect(composer(page)).toHaveValue('');
  await composer(page).fill('The second one');
  await answerWith('fail');
  await expect(page.getByText('No luck').first()).toBeVisible();
  await expect(composer(page)).toHaveValue('The second one');
  await page.getByRole('button', { name: 'Open it' }).click();
  await expect(composer(page)).toHaveValue('The first, which fails\ntyped after it');
  await composer(page).fill('');
  // Empty, it gives way to the one that is still being written.
  await startNew.click();
  await expect(composer(page)).toHaveValue('The second one');
  await composer(page).fill('');
});

test('a conversation created late switches nothing: the list stays, and what was typed goes with it', async ({ page }) => {
  await assistantOn(page);
  await page.goto('/');
  await launcher(page).click();
  const panel = sidebar(page);
  const history = panel.getByRole('button', { name: /^Conversations/ });
  await panel.getByRole('button', { name: 'New conversation' }).click();
  const answerWith = await holdCreation(page);
  await composer(page).fill('Ocelot question');
  await composer(page).press('Enter');
  await composer(page).fill('and a follow-up');
  await history.click();
  const box = panel.getByRole('searchbox', { name: 'Search conversations' });
  await box.fill('ocelot');
  await answerWith('ok');
  const row = panel.getByRole('listitem').filter({ hasText: 'Ocelot question' }).first();
  await expect(row).toContainText('New answer', { timeout: 30_000 });
  await expect(box).toHaveValue('ocelot');
  await row.getByRole('button').first().click();
  await expect(composer(page)).toHaveValue('and a follow-up');
  await composer(page).fill('');
  // Read, so the launcher below speaks of the next one.
  await expect.poll(async () => (await api<{ data: Array<{ unread: boolean }> }>(page, 'get', '/assistant/conversations')).data.some((c) => c.unread)).toBe(false);

  // Closed before it was created: it is not what opens next.
  await panel.getByRole('button', { name: 'New conversation' }).click();
  const answerAgain = await holdCreation(page);
  await composer(page).fill('Take your time, ocelot');
  await composer(page).press('Enter');
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await answerAgain('ok');
  await expect(launcher(page)).toHaveAccessibleName('The assistant is working');
  await launcher(page).click();
  await expect(panel.locator('[data-message]')).toHaveCount(0);
  await expect(composer(page)).toHaveValue('');
});

test('opened with the keyboard at a hit far above, the focus is on it, and the new answer stays news until it is seen', async ({ page }) => {
  await assistantOn(page);
  const long = Array.from({ length: 70 }, (_, i) => `Line ${i + 1}`).join('\n');
  const { conversation: { id } } = await api<{ conversation: { id: string } }>(page, 'post', '/assistant/conversations', { text: 'Find the axolotl here' });
  const count = async () => (await api<{ messages: unknown[]; conversation: { unread: boolean } }>(page, 'get', `/assistant/conversations/${id}`));
  await expect.poll(async () => (await count()).messages.length, { timeout: 30_000 }).toBe(2);
  await api(page, 'post', `/assistant/conversations/${id}/messages`, { text: long });
  await expect.poll(async () => (await count()).messages.length, { timeout: 30_000 }).toBe(4);

  await page.goto('/');
  await launcher(page).click();
  const panel = sidebar(page);
  await panel.getByRole('button', { name: 'New conversation' }).click();
  // Opening it by the launcher showed the answer: another one comes while it is not on screen.
  await api(page, 'post', `/assistant/conversations/${id}/messages`, { text: 'And the last word' });
  await expect.poll(async () => (await count()).messages.length, { timeout: 30_000 }).toBe(6);
  await expect.poll(async () => (await count()).conversation.unread).toBe(true);

  const searches: string[] = [];
  page.on('request', (r) => { if (r.url().includes('/conversations/search')) searches.push(r.url()); });
  await panel.getByRole('button', { name: /^Conversations/ }).click();
  await panel.getByRole('searchbox', { name: 'Search conversations' }).fill('axolotl');
  const row = panel.getByRole('listitem').filter({ hasText: 'axolotl' }).first();
  await expect(row).toContainText('New answer');
  await row.getByRole('button').first().focus();
  await page.keyboard.press('Enter');
  const focused = panel.locator('[data-message]:focus');
  await expect(focused).toContainText('axolotl');
  await expect(focused).toBeInViewport();
  await page.waitForTimeout(500);
  expect((await count()).conversation.unread).toBe(true);
  await panel.locator('[data-message]').last().locator('xpath=../..').evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await expect.poll(async () => (await count()).conversation.unread).toBe(false);
  expect(searches.length).toBe(1);
});

test('an open search follows a turn from the list, and runs again only for what was written', async ({ page }) => {
  await assistantOn(page);
  const { conversation: { id } } = await api<{ conversation: { id: string } }>(page, 'post', '/assistant/conversations', { text: 'A capybara' });
  await expect.poll(async () => (await api<{ messages: unknown[] }>(page, 'get', `/assistant/conversations/${id}`)).messages.length, { timeout: 30_000 }).toBe(2);
  await page.goto('/');
  await launcher(page).click();
  const panel = sidebar(page);
  await panel.getByRole('button', { name: /^Conversations/ }).click();
  await panel.getByRole('searchbox', { name: 'Search conversations' }).fill('capybara');
  const row = panel.getByRole('listitem').filter({ hasText: 'capybara' }).first();
  await expect(row).toBeVisible();
  let searches = 0;
  page.on('request', (r) => { if (r.url().includes('/conversations/search')) searches += 1; });
  await api(page, 'post', `/assistant/conversations/${id}/messages`, { text: 'Take your time' });
  await expect(row).toContainText('Working');
  await expect(row).toContainText('New answer', { timeout: 30_000 });
  await page.waitForTimeout(500);
  // The message, and its answer with the end of the turn; the turn's own steps ask for nothing.
  expect(searches).toBeGreaterThan(0);
  expect(searches).toBeLessThanOrEqual(2);
});

test('a list tells the assistant what it shows, with its filters', async ({ page }) => {
  await assistantOn(page);
  await page.goto('/crm/companies');
  await page.getByRole('button', { name: 'Filter' }).click();
  // The column header sorts by the same name; the filter menu floats outside the page.
  await page.getByRole('button', { name: 'Status' }).last().click();
  await page.getByRole('button', { name: 'Active', exact: true }).click();
  await page.keyboard.press('Escape');
  await page.keyboard.press('ControlOrMeta+j');
  await expect(sidebar(page).getByText('On Companies · Active')).toBeVisible();
  const sent = page.waitForRequest((r) => r.method() === 'POST' && /\/assistant\/conversations/.test(r.url()) && !r.url().endsWith('/read'));
  await composer(page).fill('How many of these are there?');
  await composer(page).press('Enter');
  expect((await sent).postDataJSON().page).toEqual({ view: 'companies', filters: [{ name: 'status', value: 'Active', key: 'active' }] });
  await expect(sidebar(page).getByText('I heard: How many of these are there?')).toBeVisible({ timeout: 30_000 });
});

test('on a phone the assistant is the whole screen, and the launcher can be put away in Profile', async ({ page }) => {
  await assistantOn(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/projects');
  await launcher(page).click();
  await expect.poll(async () => sidebar(page).boundingBox()).toEqual({ x: 0, y: 0, width: 390, height: 844 });
  await sidebar(page).getByRole('button', { name: 'Close the assistant' }).click();
  await expect(sidebar(page)).toHaveCount(0);

  await page.goto('/profile');
  const wanted = page.getByRole('switch', { name: 'Assistant button on this device' });
  await wanted.click();
  await expect(launcher(page)).toHaveCount(0);
  await page.goto('/projects');
  await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible();
  await expect(launcher(page)).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+j');
  await expect(sidebar(page)).toBeVisible();
});

test('while it is off, someone who manages agents is shown where to set it up', async ({ page }) => {
  await assistantOn(page);
  await api(page, 'patch', '/assistant/settings', { enabled: false });
  try {
    await page.goto('/');
    await expect(launcher(page)).toHaveAccessibleName('Set up the assistant');
    await page.evaluate(() => localStorage.removeItem('ordi:assistant:conversation'));
    await page.reload();
    await launcher(page).click();
    await sidebar(page).getByRole('link', { name: 'Open Settings → Agents' }).click();
    await expect(page).toHaveURL(/\/settings\/agents$/);
  } finally {
    await api(page, 'patch', '/assistant/settings', { enabled: true });
  }
});

test('in the command palette, Enter still opens the best match; asking the assistant is the last row', async ({ page }) => {
  await login(page);
  await api(page, 'patch', '/assistant/settings', { enabled: true });
  await page.goto('/');
  await expect(page.getByRole('link', { name: 'Projects', exact: true })).toBeVisible();
  await page.keyboard.press('ControlOrMeta+k');
  const box = page.getByRole('combobox', { name: 'Search' });
  await box.fill('Projects');
  const options = page.getByRole('option');
  await expect(options.last()).toContainText('Ask the assistant');
  await expect(options.first()).toHaveAttribute('aria-selected', 'true');
  await expect(options.first()).toContainText('Projects');
  await box.press('Enter');
  await expect(page).toHaveURL(/\/projects$/);
  await expect(page.getByRole('complementary', { name: 'Assistant' })).toHaveCount(0);

  // With nothing else matching, the Ask row is the one Enter takes.
  await page.keyboard.press('ControlOrMeta+k');
  await page.getByRole('combobox', { name: 'Search' }).fill('zz');
  await expect(page.getByRole('option')).toHaveCount(1);
  await page.getByRole('combobox', { name: 'Search' }).press('Enter');
  await expect(page.getByRole('complementary', { name: 'Assistant' })).toBeVisible();
  await expect(page.getByRole('complementary', { name: 'Assistant' }).getByRole('textbox', { name: 'Assistant' })).toHaveValue('zz');
});
