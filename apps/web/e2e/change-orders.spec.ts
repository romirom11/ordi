/** An extra to a running project, from the client's request to its tasks: priced, accepted, applied, invoiced. */
import { test, expect } from '@playwright/test';
import { login, api } from './utils';

test('a request outside the scope becomes a change order the client accepts, and the project follows', async ({ page, browser }) => {
  await login(page);
  // Always ahead: a new end that is already past is not shown.
  const year = new Date().getFullYear() + 1;
  const company = await api<{ id: string }>(page, 'post', '/companies', { name: `Change client ${Date.now()}`, status: 'active', defaultCurrency: 'EUR' });
  const type = (await api<{ data: { id: string; requiresClient: boolean }[] }>(page, 'get', '/project-types')).data.find((ty) => ty.requiresClient)!.id;
  const letter = () => String.fromCharCode(65 + Math.floor(Math.random() * 26));
  const project = await api<{ id: string }>(page, 'post', '/projects', { name: 'Clinic site', key: `C${letter()}${letter()}${letter()}`, projectTypeId: type, companyId: company.id, targetDate: `${year}-01-15` });
  await api(page, 'post', '/time/rates', { projectId: project.id, userId: null, hourlyRate: 80, currency: 'EUR' });
  await api(page, 'put', `/projects/${project.id}/budget`, { amount: 8000, currency: 'EUR', hours: 100, period: 'total', rev: null });
  await api(page, 'post', `/projects/${project.id}/client-requests`, { text: 'Could you add our prices?', requester: 'Olena' });

  await page.goto(`/projects/${project.id}?section=scope`);
  await page.getByRole('button', { name: /Could you add our prices/ }).click();
  const request = page.getByRole('dialog', { name: 'Client request' });
  // What is said next appears without moving the button that was just pressed.
  const outside = request.getByRole('button', { name: 'Outside', exact: true });
  // Once the dialog has finished opening.
  await outside.click({ trial: true });
  const at = await outside.boundingBox();
  await outside.click();
  await expect(request.getByRole('button', { name: 'Decline' })).toBeVisible();
  expect(await outside.boundingBox()).toEqual(at);
  await request.getByRole('button', { name: 'Prepare a change order' }).click();

  // The client's own words are beside the text they will be sent, not in it.
  const dialog = page.getByRole('dialog', { name: 'New change order' });
  await expect(dialog.getByText('Could you add our prices?')).toBeVisible();
  await expect(dialog.getByLabel('What will be done')).toHaveValue('');
  await dialog.getByLabel('What will be done').fill('Price page\nOne page with your prices.');
  await dialog.getByRole('textbox', { name: 'Task 1' }).fill('Price page');
  await dialog.getByLabel('Hours', { exact: true }).fill('12');
  await expect(dialog.getByLabel('Price', { exact: true })).toHaveValue('960');
  await dialog.getByLabel('Days added to the end').fill('5');
  // A colleague declines the request meanwhile: they are told, and what they typed stays.
  const [asked] = (await api<{ data: { id: string; version: number }[] }>(page, 'get', `/projects/${project.id}/client-requests`)).data;
  await api(page, 'patch', `/client-requests/${asked!.id}`, { status: 'declined', version: asked!.version });
  await dialog.getByRole('button', { name: 'Create draft' }).click();
  await expect(dialog.getByRole('alert')).toHaveText('Meanwhile this request was declined. To offer it all the same, press again.');
  await expect(dialog.getByLabel('Price', { exact: true })).toHaveValue('960');
  await dialog.getByRole('button', { name: 'Create draft' }).click();

  await expect(page.getByText(`5 days later, on 20 January ${year}`)).toBeVisible();
  await expect(page.getByText('12h, the client does not see them')).toBeVisible();
  const id = new URL(page.url()).pathname.split('/').at(-1)!;
  await page.getByRole('button', { name: 'Mark as sent' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Mark as sent' }).click();
  await expect(page.getByText('Public link')).toBeVisible();
  const { publicToken } = await api<{ publicToken: string }>(page, 'get', `/quotes/${id}`);

  const client = await (await browser.newContext()).newPage();
  await client.goto(`/q/${publicToken}`);
  await expect(client.getByRole('heading', { name: 'Change to the project “Clinic site”' })).toBeVisible();
  await expect(client.getByText(`5 days later, on 20 January ${year}`)).toBeVisible();
  await expect(client.getByText(/12h|Could you add/)).toHaveCount(0);
  await client.getByRole('button', { name: 'Accept' }).click();
  await expect(client.getByText('You have accepted this change. Thank you!')).toBeVisible();
  await client.context().close();

  await page.goto(`/projects/${project.id}?budget=details`);
  const budget = page.getByRole('dialog', { name: 'Budget' });
  await expect(budget.getByText('+€960.00')).toBeVisible();
  await expect(budget.getByText('112h')).toBeVisible();
  await page.goto(`/projects/${project.id}?section=tasks`);
  await expect(page.getByText('Price page').first()).toBeVisible();
  await page.goto(`/projects/${project.id}`);
  await expect(page.getByText(/The client accepted change order CO-/)).toBeVisible();

  await page.goto(`/projects/${project.id}?section=scope`);
  await page.getByRole('link', { name: /Price page/ }).click();
  await page.getByRole('button', { name: 'Create invoice' }).click();
  await expect(page.getByRole('link', { name: /from change order CO-/ })).toBeVisible();
});

test('in the queue, a request outside the scope is offered before it is taken on, and accepting it says what it is', async ({ page }) => {
  await login(page);
  const company = await api<{ id: string }>(page, 'post', '/companies', { name: `Queue client ${Date.now()}`, status: 'active', defaultCurrency: 'EUR' });
  const type = (await api<{ data: { id: string; requiresClient: boolean }[] }>(page, 'get', '/project-types')).data.find((ty) => ty.requiresClient)!.id;
  const letter = () => String.fromCharCode(65 + Math.floor(Math.random() * 26));
  const project = await api<{ id: string }>(page, 'post', '/projects', { name: 'Queue site', key: `Q${letter()}${letter()}${letter()}`, projectTypeId: type, companyId: company.id });
  await api(page, 'patch', `/projects/${project.id}/scope`, { lines: [{ kind: 'excluded', text: 'Other languages' }], autoCheck: false });
  await api(page, 'patch', `/projects/${project.id}/intake-settings`, { formEnabled: true });
  const { formToken } = await api<{ formToken: string }>(page, 'get', `/projects/${project.id}/intake-settings`);
  await api(page, 'post', `/intake/${formToken}`, { title: 'English version', description: 'All pages, please', requesterName: 'Olena', requesterEmail: 'olena@smile.test' });

  await page.goto(`/projects/${project.id}?section=intake`);
  await expect(page.getByRole('button', { name: 'Accept' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Prepare a change order' })).toHaveCount(0);
  const [request] = (await api<{ data: { id: string; version: number }[] }>(page, 'get', `/projects/${project.id}/client-requests`)).data;
  await api(page, 'patch', `/client-requests/${request!.id}`, { answer: 'outside', version: request!.version });
  await page.reload();

  await page.getByRole('button', { name: 'Accept' }).click();
  await expect(page.getByRole('dialog').getByText('This is outside what was agreed with the client.')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Prepare a change order' }).click();
  await expect(page.getByRole('dialog', { name: 'New change order' }).getByText('All pages, please')).toBeVisible();
});
