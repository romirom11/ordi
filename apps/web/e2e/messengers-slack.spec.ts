/**
 * The assistant in Slack direct messages (plan 2026-12-24-006, U5): an app
 * connected earlier is told what it lacks, is brought up to date and switched
 * on, and a person links their account with a code and gets an answer. Slack
 * is a stand-in (fake-slack.ts), the model a scripted runtime (fake-runtime.ts).
 */
import { test, expect, type Page } from '@playwright/test';
import { api, login } from './utils';

const SLACK = process.env.E2E_SLACK_URL ?? 'http://127.0.0.1:4570';
const OLD = ['channels:read', 'groups:read', 'chat:write', 'commands'];
const post = async (page: Page, path: string, data: object) => { expect((await page.request.post(`${SLACK}/e2e/${path}`, { data })).ok()).toBe(true); };
const answers = async (page: Page): Promise<string> => ((await (await page.request.get(`${SLACK}/e2e/sent`)).json()) as { result: string[] }).result.join('\n');
/** The admin allows the app at Slack; the browser comes back to ordi. */
const approve = async (page: Page, scope: string[]) => {
  await post(page, 'begin', { scope });
  const { url } = await api<{ url: string }>(page, 'get', '/integrations/slack/oauth/start?back=agents');
  await page.goto(`/api/v1/integrations/slack/oauth/callback?code=ok&state=${new URL(url).searchParams.get('state')}`);
};

test.afterEach(async ({ page }) => {
  for (const { id, channel } of (await api<{ data: Array<{ id: string; channel: object | null }> }>(page, 'get', '/assistant/conversations')).data) if (channel) await api(page, 'patch', `/assistant/conversations/${id}`, { archived: true });
  await page.request.delete('/api/v1/messengers/slack/link');
  await page.request.delete('/api/v1/integrations/slack');
  await post(page, 'begin', { scope: null });
});

test('an app connected earlier is brought up to date, the assistant is switched on, and an account is linked', async ({ page }) => {
  await login(page);
  if (!(await api<{ data: unknown[] }>(page, 'get', '/agent-credentials')).data.length) {
    await api(page, 'post', '/agent-credentials', { provider: 'anthropic', kind: 'api_key', label: 'E2E key', secret: 'sk-ant-e2e-not-a-real-key-0000' });
  }
  await api(page, 'patch', '/assistant/settings', { enabled: true });
  await api(page, 'patch', '/settings/integrations-config', { slack: { clientId: 'cid', clientSecret: 'cs' } });

  await approve(page, OLD);
  await expect(page).toHaveURL(/\/settings\/agents$/);
  const card = page.getByRole('region', { name: 'Messengers' });
  const on = card.getByRole('switch', { name: 'Assistant in Slack' });
  await expect(on).toBeDisabled();
  await expect(card.getByText('The app may not read direct messages yet (im:history)')).toBeVisible();
  await expect(card.getByRole('link', { name: 'the app’s settings at Slack' })).toHaveAttribute('href', 'https://api.slack.com/apps/A0ORDI/app-manifest');
  await card.getByRole('button', { name: 'See the manifest' }).click();
  await expect(card.getByText('"message.im"')).toBeVisible();

  await approve(page, [...OLD, 'im:history', 'files:read']);
  // Connected before ordi asked for a signing secret: it is entered beside the app that works already.
  await expect(on).toBeDisabled();
  await card.getByRole('link', { name: 'Settings → Integrations → Slack' }).click();
  await page.getByLabel('Signing secret').fill('slack-signing-secret');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByLabel('Signing secret')).toHaveAttribute('placeholder', /•+/);
  await approve(page, [...OLD, 'im:history', 'files:read']);
  await expect(page.getByRole('status').getByText('Slack is connected again')).toBeVisible();
  await expect(card.getByText('No message has come from Slack yet.')).toBeVisible();
  await on.click();
  await expect(card.getByText('Works. Slack sends the messages to ordi')).toBeVisible();
  await expect(card.getByRole('switch', { name: 'Show amounts in messengers' })).not.toBeChecked();

  await page.goto('/profile');
  await page.getByRole('button', { name: 'Connect Slack' }).click();
  await expect(page.getByRole('link', { name: 'Open Slack' })).toHaveAttribute('href', 'https://slack.com/app_redirect?app=A0ORDI&team=T0ORDI');
  await post(page, 'write', { text: (await page.getByTestId('messenger-code').textContent())! });
  await expect(page.getByText(/^Connected since .* member ID U0OLENA$/)).toBeVisible({ timeout: 15_000 });
  await post(page, 'write', { text: 'What is on my list today?' });
  await expect.poll(() => answers(page), { timeout: 30_000 }).toContain('I heard: What is on my list today?');

  await page.goto('/settings/agents');
  await expect(card.getByText('Accounts linked: 1')).toBeVisible();
  await expect(card.getByText('No message has come from Slack yet.')).toHaveCount(0);
  await on.click();
  await page.getByRole('dialog').getByRole('button', { name: 'Switch off' }).click();
  await expect(on).not.toBeChecked();
  await expect(card.getByText('Off. People could write')).toBeVisible();
});
