/** A client's request against the scope of its project: compared by itself, answered by a person, counted. */
import { test, expect } from '@playwright/test';
import { login, api } from './utils';

test('a request from the form is compared with the scope, and the person has the last word', async ({ page }) => {
  await login(page);
  const creds = await api<{ data: unknown[] }>(page, 'get', '/agent-credentials');
  if (!creds.data.length) {
    await api(page, 'post', '/agent-credentials', { provider: 'anthropic', kind: 'api_key', label: 'E2E key', secret: 'sk-ant-e2e-not-a-real-key-0000' });
  }
  await api(page, 'patch', '/assistant/settings', { enabled: true });
  const me = (await api<{ user: { id: string } }>(page, 'get', '/me')).user.id;
  const company = await api<{ id: string }>(page, 'post', '/companies', { name: `Scope client ${Date.now()}`, status: 'active' });
  const type = (await api<{ data: { id: string; requiresClient: boolean }[] }>(page, 'get', '/project-types')).data.find((ty) => ty.requiresClient)!.id;
  const letter = () => String.fromCharCode(65 + Math.floor(Math.random() * 26));
  const project = await api<{ id: string }>(page, 'post', '/projects', { name: 'Scoped site', key: `W${letter()}${letter()}${letter()}`, projectTypeId: type, companyId: company.id, leadId: me });

  // One quiet line, until something is agreed.
  await page.goto(`/projects/${project.id}`);
  await page.getByRole('button', { name: 'Add what was agreed with the client' }).click();
  const form = page.getByRole('dialog', { name: 'What was agreed' });
  await form.getByLabel('Included 1', { exact: true }).fill('Up to 5 pages');
  await form.getByLabel('Included 1', { exact: true }).press('Enter');
  await form.getByLabel('Included 2', { exact: true }).fill('Contact form');
  await form.getByLabel('Not included 1', { exact: true }).fill('Copywriting');
  await form.getByLabel('Rounds of revisions').fill('1');
  await form.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('0 of 1 rounds of revisions used')).toBeVisible();
  await expect(page.getByText('Counts towards your monthly assistant limit.')).toBeVisible();

  await api(page, 'patch', `/projects/${project.id}/intake-settings`, { formEnabled: true });
  const { formToken } = await api<{ formToken: string }>(page, 'get', `/projects/${project.id}/intake-settings`);
  await api(page, 'post', `/intake/${formToken}`, { values: { title: 'About us', description: 'We need copywriting for this page', requesterName: 'Olena', requesterEmail: 'olena@example.com' } });
  await api(page, 'post', `/projects/${project.id}/client-requests`, { text: 'The first colour after all' });

  // Both arrive on the open page, the verdict with its line.
  const about = page.getByRole('button', { name: /We need copywriting/ });
  await expect(about).toContainText('Looks outside', { timeout: 30_000 });
  await about.click();
  const request = page.getByRole('dialog', { name: 'Client request' });
  await expect(request.getByRole('radio', { name: 'Copywriting' })).toBeChecked();
  await request.getByRole('button', { name: 'Round of revisions' }).click();
  await expect(request).toHaveCount(0);
  await expect(page.getByText('1 of 1 rounds of revisions used')).toBeVisible();

  // One round more than agreed: outside, by the count.
  await page.getByRole('button', { name: /The first colour/ }).click();
  await request.getByRole('button', { name: 'Round of revisions' }).click();
  await expect(request.getByText('Round 2, beyond the 1 agreed')).toBeVisible();
  await request.getByRole('button', { name: 'Do it anyway' }).click();
  await expect(request).toHaveCount(0);
  await expect(page.getByText('2 of 1 rounds of revisions used')).toBeVisible();

  // The first one taken back, the second is within the number again.
  await about.click();
  await request.getByRole('button', { name: 'In the scope' }).click();
  await expect(request).toHaveCount(0);
  await expect(page.getByText('1 of 1 rounds of revisions used')).toBeVisible();
  await expect(page.getByRole('button', { name: /The first colour/ })).toContainText('Round 1');

  // A long list comes a page at a time; an old request opens by its link all the same.
  const { data } = await api<{ data: { id: string; title: string }[] }>(page, 'get', `/projects/${project.id}/client-requests`);
  for (let i = 0; i < 50; i++) await api(page, 'post', `/projects/${project.id}/client-requests`, { text: `Small thing ${i}` });
  await page.goto(`/projects/${project.id}?section=scope&request=${data.find((r) => r.title === 'About us')!.id}`);
  await expect(request.getByText('We need copywriting for this page')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(request).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Small thing 49/ })).toBeVisible();
  await expect(about).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'To decide' })).toContainText('50');
  await page.getByRole('button', { name: 'Show more' }).click();
  await expect(about).toBeVisible();
  await expect(page.getByRole('button', { name: 'Show more' })).toHaveCount(0);
});
