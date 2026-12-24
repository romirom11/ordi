/**
 * Writing to the assistant from Telegram (plan 2026-12-24-006, U2, U3): an
 * admin connects the bot, a person links their account with a code, a message
 * gets its answer there and in the panel, ordi's suggestions are switched on in
 * the profile, and what waits for approval is approved there with a button.
 * Telegram is a stand-in (fake-telegram.ts), the model a scripted runtime
 * (fake-runtime.ts).
 */
import { test, expect, type Page } from '@playwright/test';
import { api, login } from './utils';
import { ASSISTANT_BOT_TOKEN } from './fake-telegram';

const TELEGRAM = process.env.E2E_TELEGRAM_URL ?? 'http://127.0.0.1:4569';
const write = async (page: Page, message: Record<string, unknown>) => { expect((await page.request.post(`${TELEGRAM}/e2e/write`, { data: message })).ok()).toBe(true); };
const answers = async (page: Page): Promise<string> => ((await (await page.request.get(`${TELEGRAM}/e2e/sent`)).json()) as { result: string[] }).result.join('\n');
const press = async (page: Page, text: string) => ((await (await page.request.post(`${TELEGRAM}/e2e/press`, { data: { text } })).json()) as { result: boolean }).result;

type Conversations = { data: Array<{ id: string; channel: { provider: string } | null }> };
const fromTelegram = async (page: Page) => (await api<Conversations>(page, 'get', '/assistant/conversations')).data.filter((c) => c.channel);

test.afterEach(async ({ page }) => {
  for (const { id } of await fromTelegram(page)) await api(page, 'patch', `/assistant/conversations/${id}`, { archived: true });
  await page.request.delete('/api/v1/messengers/telegram/link');
  await page.request.delete('/api/v1/messengers/telegram');
});

test('the bot is connected, an account is linked, and a message from Telegram gets its answer', async ({ page }) => {
  await login(page);
  if (!(await api<{ data: unknown[] }>(page, 'get', '/agent-credentials')).data.length) {
    await api(page, 'post', '/agent-credentials', { provider: 'anthropic', kind: 'api_key', label: 'E2E key', secret: 'sk-ant-e2e-not-a-real-key-0000' });
  }
  await api(page, 'patch', '/assistant/settings', { enabled: true });

  // Without a bot the profile has nothing to link.
  await page.goto('/profile');
  await expect(page.getByText('Assistant button on this device')).toBeVisible();
  await expect(page.getByText('Assistant in messengers')).toHaveCount(0);

  await page.goto('/settings/agents');
  const card = page.getByRole('region', { name: 'Messengers' });
  await card.getByLabel('Bot token').fill(ASSISTANT_BOT_TOKEN);
  await card.getByRole('button', { name: 'Check and connect' }).click();
  await expect(card.getByRole('link', { name: '@e2e_assistant_bot' })).toBeVisible();
  await expect(card.getByText('Nobody has linked an account yet')).toBeVisible();
  await expect(card.getByRole('switch', { name: 'Show amounts in messengers' })).not.toBeChecked();
  expect(await page.content()).not.toContain(ASSISTANT_BOT_TOKEN);

  await page.goto('/profile');
  await page.getByRole('button', { name: 'Connect Telegram' }).click();
  const code = (await page.getByTestId('messenger-code').textContent())!.replace(/\s/g, '');
  await expect(page.getByRole('link', { name: 'Open Telegram' })).toHaveAttribute('href', `https://t.me/e2e_assistant_bot?start=${code}`);
  await write(page, { text: `/start ${code}` });
  await expect(page.getByText(/@olena_e2e is connected since/)).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => answers(page), { timeout: 15_000 }).toContain('Connected,');

  // The person is told in the Inbox, once.
  await page.goto('/inbox');
  await page.getByRole('link', { name: /Telegram account @olena_e2e is connected/ }).click();
  await expect(page).toHaveURL(/\/profile$/);

  // Suggestions come there only once the person asks for them, here or in the chat.
  await page.goto('/profile');
  const suggestions = page.getByRole('switch', { name: 'Send suggestions there' });
  await expect(suggestions).not.toBeChecked();
  await expect(page.getByText('Those about invoices and money stay in ordi')).toBeVisible();
  await suggestions.click();
  await expect(suggestions).toBeChecked();
  await write(page, { text: '/suggestions_off' });
  await expect.poll(async () => (await api<{ data: Array<{ link: { suggestions: boolean } | null }> }>(page, 'get', '/messengers/mine')).data[0]!.link!.suggestions, { timeout: 15_000 }).toBe(false);

  await write(page, { text: 'What is on my list today?' });
  await expect.poll(() => answers(page), { timeout: 30_000 }).toContain('I heard: What is on my list today?');

  // The same conversation in the panel, named for where it is held.
  const [conversation] = await fromTelegram(page);
  await page.goto(`/inbox?assistant=${conversation!.id}`);
  const panel = page.getByRole('complementary', { name: 'Assistant' });
  await expect(panel.getByText('I heard: What is on my list today?')).toBeVisible();
  await expect(page).toHaveURL(/\/inbox$/);
  await expect(panel.getByText('From Telegram: here the assistant sees neither amounts of money nor project secrets.')).toBeVisible();

  // What was forwarded is shown as somebody else's.
  await write(page, { text: 'Can you send the invoice again?', forward_origin: { type: 'hidden_user', sender_user_name: 'Client' } });
  await expect(panel.locator('blockquote')).toContainText('Forwarded from Client');
  await panel.getByRole('button', { name: /^Conversations/ }).click();
  await expect(panel.getByRole('listitem').filter({ hasText: 'What is on my list today?' }).getByText('Telegram')).toBeVisible();
  await page.keyboard.press('Escape');

  // What cannot be undone waits, says what it would do, and runs on the press.
  const key = `TG${Date.now().toString(36).toUpperCase().replace(/[^A-Z]/g, '').slice(-3).padEnd(3, 'W')}`;
  const types = await api<{ data: Array<{ id: string; requiresClient: boolean }> }>(page, 'get', '/project-types');
  const { id: projectId } = await api<{ id: string }>(page, 'post', '/projects', { name: `Approvals ${key}`, key, projectTypeId: types.data.find((ty) => !ty.requiresClient)!.id });
  const statuses = async () => (await api<{ data: Array<{ name: string }> }>(page, 'get', `/projects/${projectId}/task-statuses`)).data.map((s) => s.name);
  const [first, second] = await statuses();
  await write(page, { text: `Delete the ${first} status of ${key}, tasks go to ${second}` });
  await expect.poll(() => press(page, 'Approve'), { timeout: 30_000 }).toBe(true);
  await expect.poll(statuses, { timeout: 15_000 }).not.toContain(first);
  await expect.poll(() => answers(page), { timeout: 15_000 }).toContain('Approved and done');
  expect(await press(page, 'Approve')).toBe(false);

  await page.goto('/profile');
  await page.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Disconnect', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Connect Telegram' })).toBeVisible();
  await expect.poll(() => answers(page), { timeout: 15_000 }).toContain('This chat is disconnected from ordi.');
});
