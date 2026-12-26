/**
 * Trying an automation end to end (plan 2026-12-24-003, R24): a skill opens
 * the form filled in, "Try it" shows what the run would do and the report it
 * would send, and the task it "commented on" has no comment. Saved, it is
 * tried again from its own page, and its history stays empty.
 */
import { test, expect, type Page } from '@playwright/test';
import { api, login } from './utils';

async function assistantOn(page: Page) {
  const creds = await api<{ data: unknown[] }>(page, 'get', '/agent-credentials');
  if (!creds.data.length) {
    await api(page, 'post', '/agent-credentials', { provider: 'anthropic', kind: 'api_key', label: 'E2E key', secret: 'sk-ant-e2e-not-a-real-key-0000' });
  }
  await api(page, 'patch', '/assistant/settings', { enabled: true });
}

test('a skill becomes an automation, tried before and after it is saved, and nothing changes', async ({ page }) => {
  await login(page);
  await assistantOn(page);
  const project = (await api<{ data: { id: string; key: string }[] }>(page, 'get', '/projects')).data[0]!;
  const task = await api<{ id: string; number: number }>(page, 'post', '/tasks', { projectId: project.id, title: 'Ship the release notes' });
  const ref = `${project.key}-${task.number}`;
  const name = `Nudge ${ref}`;
  await api(page, 'post', '/skills', { name, instruction: `Comment on ${ref}: is it ready?` });
  const comments = () => api<{ data: unknown[] }>(page, 'get', `/tasks/${task.id}/comments`);

  await page.goto('/automations?tab=skills');
  await page.getByRole('button', { name: `Actions for ${name}` }).click();
  await page.getByRole('menuitem', { name: 'Make it an automation' }).click();
  const form = page.getByRole('dialog', { name: 'New automation' });
  await expect(form.getByLabel('Name')).toHaveValue(name);
  await expect(form.getByLabel('Instruction')).toHaveValue(`Comment on ${ref}: is it ready?`);

  await form.getByRole('button', { name: 'Try it' }).click();
  await expect(form.getByText('nothing was changed')).toBeVisible({ timeout: 30_000 });
  const would = form.getByRole('listitem').filter({ hasText: 'Would comment on' });
  await expect(would).toContainText(`${ref} Ship the release notes`);
  await expect(would).toContainText('is it ready?');
  await expect(form.getByText(`Commented on ${ref}.`)).toBeVisible();
  expect((await comments()).data).toHaveLength(0);

  // The result is of that text alone: changed, it has not been tried; back as it was, it has.
  await form.getByLabel('Instruction').fill('Something else.');
  await expect(form.getByText('This version has not been tried yet.')).toBeVisible();
  await expect(would).toHaveCount(0);
  await form.getByLabel('Instruction').fill(`Comment on ${ref}: is it ready?`);
  await expect(would).toHaveCount(1);

  await form.getByRole('button', { name: 'Create', exact: true }).click();
  const saved = page.getByRole('dialog', { name });
  await saved.getByRole('button', { name: 'Try it' }).click();
  await expect(saved.getByRole('listitem').filter({ hasText: 'Would comment on' })).toHaveCount(1, { timeout: 30_000 });
  await expect(saved.getByText('No runs yet')).toBeVisible();

  // The last dry run is there to come back to.
  await page.reload();
  await expect(saved.getByText('Would comment on')).toBeVisible();
  expect((await comments()).data).toHaveLength(0);

  // A change that was tried and dropped is not shown as the saved automation's.
  await saved.getByRole('button', { name: 'Edit' }).click();
  const edit = page.getByRole('dialog', { name: 'Edit automation' });
  await edit.getByLabel('Instruction').fill(`Comment on ${ref}: a dropped draft`);
  await edit.getByRole('button', { name: 'Try it' }).click();
  await expect(edit.getByRole('listitem').filter({ hasText: 'a dropped draft' })).toHaveCount(1, { timeout: 30_000 });
  await edit.getByRole('button', { name: 'Close' }).click();
  await expect(saved.getByRole('listitem').filter({ hasText: 'is it ready?' })).toHaveCount(1);
  await expect(saved.getByText('a dropped draft')).toHaveCount(0);
});

test('an event automation is tried with the latest matching event unless one is picked', async ({ page }) => {
  await login(page);
  await assistantOn(page);
  const project = (await api<{ data: { id: string }[] }>(page, 'get', '/projects')).data[0]!;
  await api(page, 'post', '/tasks', { projectId: project.id, title: 'Written for the picker' });
  await page.goto('/automations');
  await page.getByRole('button', { name: 'New automation' }).first().click();
  const form = page.getByRole('dialog', { name: 'New automation' });
  await form.getByLabel('Instruction').fill('Look at it.');
  await form.getByLabel('Starts').selectOption('event');
  const picker = form.getByLabel('Try it with');
  await expect(picker).toHaveValue('');
  await expect(picker.locator('option').first()).toHaveText('The latest matching event');
  await expect(picker.locator('option').nth(1)).toBeAttached();

  const asked: string[] = [];
  page.on('request', (r) => { if (r.method() === 'POST' && r.url().endsWith('/automations/dry-runs')) asked.push(r.postData() ?? ''); });
  await form.getByRole('button', { name: 'Try it' }).click();
  await expect(form.getByText('nothing was changed')).toBeVisible({ timeout: 30_000 });
  expect(asked[0]).not.toContain('eventId');
  await picker.selectOption({ index: 1 });
  await expect(form.getByText('This version has not been tried yet.')).toBeVisible();
});

test('the time of a schedule is on the clock chosen in the profile, whatever the browser\'s language', async ({ page }) => {
  await login(page);
  await assistantOn(page);
  try {
    for (const [timeFormat, shown, typed, after] of [['24h', '09:00', '1630', '16:30'], ['12h', '9:00 AM', '4:30 pm', '4:30 PM']] as const) {
      await api(page, 'patch', '/me', { timeFormat });
      await page.goto('/automations');
      await page.reload();
      await page.getByRole('button', { name: 'New automation' }).first().click();
      const time = page.getByRole('dialog', { name: 'New automation' }).getByLabel('Time', { exact: true });
      await expect(time).toHaveValue(shown);
      await time.fill(typed);
      await time.blur();
      await expect(time).toHaveValue(after);
    }
  } finally { await api(page, 'patch', '/me', { timeFormat: 'auto' }); }
});
