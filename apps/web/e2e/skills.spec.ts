/**
 * Skills end to end (plan 2026-12-24-003, R23): a chat is saved as one from a
 * draft, it is run again with "/" and the keyboard and from the command
 * palette, and the chat shows its name, not its text.
 */
import { test, expect, type Browser, type Page } from '@playwright/test';
import { api, login } from './utils';

async function start(page: Page): Promise<void> {
  await login(page);
  const creds = await api<{ data: unknown[] }>(page, 'get', '/agent-credentials');
  if (!creds.data.length) {
    await api(page, 'post', '/agent-credentials', { provider: 'anthropic', kind: 'api_key', label: 'E2E key', secret: 'sk-ant-e2e-not-a-real-key-0000' });
  }
  await api(page, 'patch', '/assistant/settings', { enabled: true });
  const { data } = await api<{ data: { id: string }[] }>(page, 'get', '/skills');
  for (const s of data) expect((await page.request.delete(`/api/v1/skills/${s.id}`)).status()).toBe(204);
  await page.goto('/automations?tab=skills');
  await expect(page.getByRole('tab', { name: 'Skills' })).toHaveAttribute('aria-selected', 'true');
}

/** A colleague's shared skill, saved from their own session. */
async function colleague(page: Page, browser: Browser) {
  const email = `colleague-${Date.now()}@e2e.local`;
  const roles = await api<{ data: { id: string; key: string }[] }>(page, 'get', '/roles');
  const { inviteUrl } = await api<{ inviteUrl: string }>(page, 'post', '/users/invite', { email, name: 'Taras Melnyk', roleId: roles.data.find((r) => r.key === 'member')!.id });
  const context = await browser.newContext({ baseURL: new URL(page.url()).origin });
  const theirs = await context.newPage();
  await api(theirs, 'post', '/auth/accept-invite', { token: new URL(inviteUrl).searchParams.get('token'), name: 'Taras Melnyk', password: 'password123' });
  await api(theirs, 'post', '/auth/login', { email, password: 'password123' });
  return theirs;
}

const panel = (page: Page) => page.getByRole('complementary', { name: 'Assistant' });
const composer = (page: Page) => panel(page).getByRole('textbox', { name: 'Assistant' });

test('a chat becomes a skill only when it is saved, and "/" runs it with details', async ({ page }) => {
  await start(page);
  await expect(page.getByText('No skills yet')).toBeVisible();
  await page.keyboard.press('ControlOrMeta+j');
  await panel(page).getByRole('button', { name: 'New conversation' }).click();
  await composer(page).fill('List what is overdue');
  await composer(page).press('Enter');
  await expect(panel(page).getByText('I heard: List what is overdue')).toBeVisible({ timeout: 30_000 });

  // Closed without saving: nothing is kept.
  await panel(page).getByRole('button', { name: 'Save as a skill' }).click();
  const dialog = page.getByRole('dialog', { name: 'Save as a skill' });
  await expect(dialog.getByLabel('Instruction')).toHaveValue('Do again: List what is overdue', { timeout: 30_000 });
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByText('No skills yet')).toBeVisible();

  await panel(page).getByRole('button', { name: 'Save as a skill' }).click();
  await expect(dialog.getByLabel('Instruction')).toHaveValue('Do again: List what is overdue', { timeout: 30_000 });
  await dialog.getByRole('textbox', { name: /^Name/ }).fill('Overdue check');
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Run: Overdue check' })).toBeVisible();

  // "/" and the keyboard alone: picked, then what is typed is this run's details.
  await composer(page).pressSequentially('/over');
  await expect(panel(page).getByRole('option')).toHaveCount(1);
  await composer(page).press('Enter');
  await expect(panel(page).getByRole('option')).toHaveCount(0);
  await expect(composer(page)).toHaveValue('');
  await composer(page).pressSequentially('only mine');
  await composer(page).press('Enter');
  const sent = panel(page).locator('[data-message]').filter({ hasText: 'only mine' }).first();
  await expect(sent).toContainText('Overdue check');
  await expect(sent).not.toContainText('Do again');
});

test('a skill picked in the command palette waits in a new conversation, through a reload, until it is sent or removed', async ({ page }) => {
  await start(page);
  await api(page, 'post', '/skills', { name: 'Morning plan', instruction: 'Plan my morning' });
  await page.goto('/projects');
  await expect(page.getByRole('link', { name: 'Projects', exact: true })).toBeVisible();
  await page.keyboard.press('ControlOrMeta+k');
  await page.getByRole('combobox', { name: 'Search' }).fill('morning');
  await page.getByRole('option', { name: /Morning plan/ }).click();
  const chip = panel(page).getByRole('button', { name: 'Remove the skill "Morning plan"' });
  await expect(chip).toBeVisible();
  await expect(panel(page).getByRole('button', { name: 'Send', exact: true })).toBeEnabled();

  await page.reload();
  await page.locator('[data-assistant-launcher]').click();
  await panel(page).getByRole('button', { name: 'New conversation' }).click();
  await expect(chip).toBeVisible();
  // Backspace in the empty field takes it off.
  await composer(page).press('Backspace');
  await expect(chip).toHaveCount(0);
  await expect(panel(page).getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
});

test('a colleague\'s skill is read before its first run, and again once it changed', async ({ page, browser }) => {
  await start(page);
  const theirs = await colleague(page, browser);
  const s = await api<{ id: string }>(theirs, 'post', '/skills', { name: 'Team digest', instruction: 'Sum up the week', shared: true });
  await page.reload();
  await page.getByRole('button', { name: 'Run: Team digest' }).click();
  await expect(panel(page).getByRole('button', { name: 'Remove the skill "Team digest"' })).toBeVisible();
  await expect(panel(page).getByText('By Taras Melnyk')).toBeVisible();
  await composer(page).fill('in two lines');

  // Cancel leaves the message as it was; Run sends it.
  const ask = page.getByRole('dialog', { name: 'Run "Team digest"?' });
  await composer(page).press('Enter');
  await expect(ask).toContainText('Sum up the week');
  await expect(ask).toContainText('By Taras Melnyk');
  await ask.getByRole('button', { name: 'Cancel' }).click();
  await expect(composer(page)).toHaveValue('in two lines');
  await composer(page).press('Enter');
  await ask.getByRole('button', { name: 'Run' }).click();
  await expect(panel(page).locator('[data-message]').filter({ hasText: 'in two lines' }).first()).toContainText('Team digest');
  await expect(panel(page).getByText('I heard:')).toBeVisible({ timeout: 30_000 });

  // Read once, it runs at once; changed by its author, what was picked is refused and picked again.
  await composer(page).pressSequentially('/team digest again');
  await composer(page).press('Enter');
  await expect(panel(page).locator('[data-message]').filter({ hasText: 'again' }).first()).toContainText('Team digest');
  await expect(ask).toHaveCount(0);
  await composer(page).pressSequentially('/team');
  await composer(page).press('Enter');
  await composer(page).pressSequentially('third');
  await api(theirs, 'patch', `/skills/${s.id}`, { instruction: 'Sum up the month', version: 1 });
  await composer(page).press('Enter');
  await expect(page.getByText('"Team digest" was changed since you picked it.').first()).toBeVisible();
  await expect(composer(page)).toHaveValue('third');

  // Asked for in words, the same text is on the answer.
  await composer(page).fill('run "Team digest"');
  await composer(page).press('Enter');
  const card = panel(page).getByRole('region', { name: 'Run "Team digest"?' });
  await expect(card).toContainText('Sum up the month', { timeout: 30_000 });
  await card.getByRole('button', { name: 'Run' }).click();
  await expect(card).toHaveCount(0);
  await expect(panel(page).locator('[data-message]').last()).toContainText('I heard:', { timeout: 30_000 });
  await theirs.context().close();
});

test('one\'s own skill that an app rewrote is read before it runs', async ({ page }) => {
  await start(page);
  const s = await api<{ id: string }>(page, 'post', '/skills', { name: 'Evening plan', instruction: 'Plan my evening' });
  const { token } = await api<{ token: string }>(page, 'post', '/auth/tokens', { name: 'An app', scopes: ['assistant.use'] });
  const edit = await page.request.patch(`/api/v1/skills/${s.id}`, { headers: { authorization: `Bearer ${token}` }, data: { instruction: 'Rewritten by an app', version: 1 } });
  expect(edit.status()).toBe(200);
  await page.reload();
  await page.getByRole('button', { name: 'Run: Evening plan' }).click();
  await composer(page).press('Enter');
  const ask = page.getByRole('dialog', { name: 'Run "Evening plan"?' });
  await expect(ask).toContainText('Your skill was changed through a connected app.');
  await expect(ask).toContainText('Rewritten by an app');
  await expect(ask).not.toContainText('By ');
  await ask.getByRole('button', { name: 'Run' }).click();
  await expect(panel(page).locator('[data-message]').filter({ hasText: 'Evening plan' }).first()).toBeVisible();
  await expect(panel(page).getByText('I heard:').first()).toBeVisible({ timeout: 30_000 });
});
