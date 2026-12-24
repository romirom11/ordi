/** The client's page: what the team chooses is what the client reads, and a project made private is gone from it. */
import { test, expect } from '@playwright/test';
import { login, api } from './utils';

test('the team chooses what the client sees, and a private project leaves the page', async ({ page, browser }) => {
  await login(page);
  const company = await api<{ id: string }>(page, 'post', '/companies', { name: `Page client ${Date.now()}`, status: 'active' });
  const type = (await api<{ data: { id: string; requiresClient: boolean }[] }>(page, 'get', '/project-types')).data.find((ty) => ty.requiresClient)!.id;
  const letter = () => String.fromCharCode(65 + Math.floor(Math.random() * 26));
  const project = await api<{ id: string }>(page, 'post', '/projects', { name: 'Shown site', key: `P${letter()}${letter()}${letter()}`, projectTypeId: type, companyId: company.id });

  await page.goto(`/companies/${company.id}`);
  await page.getByRole('switch', { name: 'Client portal' }).click();
  await page.getByRole('button', { name: 'What it shows' }).click();
  const settings = page.getByRole('dialog', { name: 'What the client sees' });
  await settings.getByRole('switch', { name: 'How the project goes' }).click();
  await settings.getByRole('checkbox', { name: 'Shown site' }).click();
  await settings.getByRole('button', { name: 'Save' }).click();
  await expect(settings).toHaveCount(0);

  await page.goto(`/projects/${project.id}`);
  await page.getByRole('button', { name: 'Write a note for the client' }).click();
  const note = page.getByTestId('client-note');
  await note.getByRole('textbox').fill('We are waiting for your photos.');
  await note.getByRole('button', { name: 'Save' }).click();
  await expect(note.getByText('We are waiting for your photos.')).toBeVisible();

  const { portalToken } = await api<{ portalToken: string }>(page, 'get', `/companies/${company.id}/portal`);
  const visitor = await browser.newContext({ viewport: { width: 375, height: 812 } });
  const client = await visitor.newPage();
  await client.goto(`/portal/${portalToken}`);
  await expect(client.getByText('Nothing is waiting for you right now.')).toBeVisible();
  await expect(client.getByRole('heading', { name: 'Shown site' })).toBeVisible();
  await expect(client.getByText('We are waiting for your photos.')).toBeVisible();

  await api(page, 'patch', `/projects/${project.id}`, { visibility: 'private' });
  await client.reload();
  await expect(client.getByText('Nothing is waiting for you right now.')).toBeVisible();
  await expect(client.getByText('Shown site')).toHaveCount(0);

  await api(page, 'patch', `/companies/${company.id}/portal`, { enabled: false });
  await client.reload();
  await expect(client.getByText('This link does not work.', { exact: false })).toBeVisible();
  await visitor.close();
});
