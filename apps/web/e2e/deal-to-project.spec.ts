/** A won deal's project through the dialog: filled from the quote, edited, created once, linked both ways. */
import { test, expect } from '@playwright/test';
import { login, api } from './utils';

test('a won deal is set up as a project from its accepted quote', async ({ page }) => {
  await login(page);
  const name = `Deal client ${Date.now()}`;
  const company = await api<{ id: string }>(page, 'post', '/companies', { name, status: 'active' });
  const stages = await api<{ data: { id: string; isWon: boolean }[] }>(page, 'get', '/deal-stages');
  const deal = await api<{ id: string }>(page, 'post', '/deals', {
    title: 'Online shop', companyId: company.id, stageId: stages.data.find((s) => s.isWon)!.id, amount: 9000, currency: 'EUR',
  });
  const quote = await api<{ id: string }>(page, 'post', '/quotes', {
    companyId: company.id, dealId: deal.id, issueDate: '2026-12-01', currency: 'EUR',
    items: [{ description: 'Shop design', quantity: 1, unitPrice: 3000 }, { description: 'Shop build', quantity: 1, unitPrice: 5000 }],
  });
  await api(page, 'post', `/quotes/${quote.id}/mark-sent`);
  // The conversion marks it accepted; its invoice goes to the project too.
  const invoice = await api<{ id: string }>(page, 'post', `/quotes/${quote.id}/convert`);

  await page.goto(`/deals/${deal.id}`);
  await page.getByRole('button', { name: 'Set up the project' }).click();
  const dialog = page.getByRole('dialog', { name: 'Set up the project' });
  await expect(dialog.getByLabel('Budget before tax')).toHaveValue('8000');
  await expect(dialog.getByTestId('brief')).toContainText('Shop build');
  await dialog.getByLabel('Project name').fill('Shop for the client');
  await dialog.getByRole('checkbox', { name: 'Shop design' }).click();
  await dialog.getByRole('button', { name: 'Create project' }).click();

  await expect(page).toHaveURL(/\/projects\//);
  await expect(page.getByText('Shop for the client').first()).toBeVisible();
  const { project } = await api<{ project: { id: string } }>(page, 'get', `/deals/${deal.id}`);
  const milestones = await api<{ data: { name: string }[] }>(page, 'get', `/projects/${project.id}/milestones`);
  expect(milestones.data.map((m) => m.name)).toEqual(['Shop build']);
  expect(await api(page, 'get', `/invoices/${invoice.id}`)).toMatchObject({ projectId: project.id });

  // The old link leads to the project instead of a second one.
  await page.goto(`/deals/${deal.id}?setup=project`);
  await page.getByRole('dialog').getByRole('button', { name: 'Open the project' }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${project.id}`));
});

test('another quote refills the dialog and keeps what was typed, also when it was taken meanwhile', async ({ page }) => {
  await login(page);
  const creds = await api<{ data: unknown[] }>(page, 'get', '/agent-credentials');
  if (!creds.data.length) {
    await api(page, 'post', '/agent-credentials', { provider: 'anthropic', kind: 'api_key', label: 'E2E key', secret: 'sk-ant-e2e-not-a-real-key-0000' });
  }
  await api(page, 'patch', '/assistant/settings', { enabled: true });
  const company = await api<{ id: string }>(page, 'post', '/companies', { name: `Two quotes ${Date.now()}`, status: 'active' });
  const won = (await api<{ data: { id: string; isWon: boolean }[] }>(page, 'get', '/deal-stages')).data.find((s) => s.isWon)!.id;
  const deal = (title: string) => api<{ id: string }>(page, 'post', '/deals', { title, companyId: company.id, stageId: won, amount: 9000, currency: 'EUR' });
  const quote = async (line: string, currency: string, unitPrice: number) => {
    const { id } = await api<{ id: string }>(page, 'post', '/quotes', { companyId: company.id, issueDate: '2026-12-01', currency, items: [{ description: line, quantity: 1, unitPrice }] });
    await api(page, 'post', `/quotes/${id}/mark-sent`);
    await api(page, 'post', `/quotes/${id}/convert`);
    return id;
  };
  const { id } = await deal('Portal');
  const other = await deal('Another');
  const [design, build] = [await quote('Portal design', 'EUR', 3000), await quote('Portal build', 'USD', 5000)];

  await page.goto(`/deals/${id}?setup=project`);
  const dialog = page.getByRole('dialog', { name: 'Set up the project' });
  const [choice, amount, currency] = [dialog.getByLabel('Quote', { exact: true }), dialog.getByLabel('Budget before tax'), dialog.getByLabel('Currency')];
  await choice.selectOption(design);
  await expect(amount).toHaveValue('3000');
  await dialog.getByRole('button', { name: 'Write with AI' }).click();
  await expect(dialog.getByTestId('brief-suggestion')).toBeVisible({ timeout: 30_000 });
  await choice.selectOption(build);
  await expect(currency).toHaveValue('USD');
  await expect(amount).toHaveValue('5000');
  // AI wrote about the other quote.
  await expect(dialog.getByTestId('brief-suggestion')).toHaveCount(0);
  await expect(dialog.getByTestId('brief')).toContainText('Portal build');

  await dialog.getByLabel('Project name').fill('Portal, first part');
  await amount.fill('4500');
  await api(page, 'post', '/projects', { dealId: other.id, key: `Q${String.fromCharCode(65 + Math.floor(Math.random() * 26), 65 + Math.floor(Math.random() * 26), 65 + Math.floor(Math.random() * 26))}`, projectTypeId: (await api<{ data: { id: string; requiresClient: boolean }[] }>(page, 'get', '/project-types')).data.find((ty) => ty.requiresClient)!.id, quoteId: design });
  await choice.selectOption(design);
  await expect(dialog.getByRole('alert')).toContainText('can no longer be used');
  await expect(choice.locator('option')).toHaveCount(2);
  await expect(dialog.getByLabel('Project name')).toHaveValue('Portal, first part');
  // The number they wrote keeps the currency it was written in.
  await expect(amount).toHaveValue('4500');
  await expect(currency).toHaveValue('USD');
});
