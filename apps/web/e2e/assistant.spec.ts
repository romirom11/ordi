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

  await expect(panel.getByText('Hello from the e2e suite', { exact: true })).toBeVisible();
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

test('the launcher says the assistant is working, then that it answered', async ({ page }) => {
  await assistantOn(page);
  await page.goto('/');
  await launcher(page).click();
  await composer(page).fill('Take your time');
  await composer(page).press('Enter');
  await expect(sidebar(page).getByText('Take your time', { exact: true })).toBeVisible();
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
