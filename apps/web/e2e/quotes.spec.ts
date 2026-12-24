/**
 * A quote's whole way through the interface: a draft opens from the list, is
 * edited and marked as sent, and becomes one draft invoice; both pages link
 * to each other. On a phone every amount stays on the screen.
 */
import { test, expect } from '@playwright/test';
import { login, api } from './utils';

test('a draft quote is edited, marked as sent and turned into an invoice', async ({ page }) => {
  await login(page);
  const name = `Quote client ${Date.now()}`;
  const company = await api<{ id: string }>(page, 'post', '/companies', { name, status: 'active' });
  const { id } = await api<{ id: string }>(page, 'post', '/quotes', {
    companyId: company.id, issueDate: '2026-12-01', currency: 'EUR', items: [{ description: 'Design sprint', quantity: 2, unitPrice: 1000 }],
  });

  await page.goto('/finance');
  await page.getByRole('button', { name: 'Quotes', exact: true }).click();
  await page.getByRole('button', { name: new RegExp(name) }).press('Enter');
  await expect(page).toHaveURL(new RegExp(`/finance/quotes/${id}$`));
  await expect(page.getByText('Public link')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Create invoice' })).toHaveCount(0);

  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByLabel(/^Unit price/).fill('1500');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByText('€3,000.00').first()).toBeVisible();

  await page.getByRole('button', { name: 'Mark as sent' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Mark as sent' }).click();
  // Exact: the dialog that is closing also mentions the link.
  await expect(page.getByText('Public link', { exact: true })).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  // Polled: the shell takes a moment to fold its sidebar away.
  const amount = page.getByRole('cell', { name: '€3,000.00' });
  await expect.poll(async () => { const box = await amount.boundingBox(); return box!.x + box!.width; }).toBeLessThanOrEqual(390);
  await page.setViewportSize({ width: 1280, height: 800 });

  await page.getByRole('button', { name: 'Create invoice' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Create invoice' }).click();
  await expect(page).toHaveURL(/\/finance\/invoices\//);
  await page.getByRole('link', { name: /from quote/ }).click();
  await expect(page).toHaveURL(new RegExp(`/finance/quotes/${id}$`));
  await expect(page.getByText('Invoice from this quote')).toBeVisible();
  await expect(page.getByText('Marked as accepted')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Create invoice' })).toHaveCount(0);
});

test('with no mail server the client accepts from the link, and the team sees that the address was not confirmed', async ({ page, browser }) => {
  await login(page);
  const company = await api<{ id: string }>(page, 'post', '/companies', { name: `Link client ${Date.now()}`, status: 'active', billingEmail: 'client@example.test' });
  const { id } = await api<{ id: string }>(page, 'post', '/quotes', { companyId: company.id, issueDate: '2026-12-01', items: [{ description: 'Design sprint', quantity: 1, unitPrice: 1000 }] });
  await api(page, 'post', `/quotes/${id}/mark-sent`);
  const { publicToken } = await api<{ publicToken: string }>(page, 'get', `/quotes/${id}`);

  const client = await (await browser.newContext()).newPage();
  await client.goto(`/q/${publicToken}`);
  await client.getByRole('button', { name: 'Accept' }).click();
  await expect(client.getByText('Quote accepted – thank you!')).toBeVisible();
  await client.context().close();

  await page.goto(`/finance/quotes/${id}`);
  await expect(page.getByText('from the link, the address was not confirmed')).toBeVisible();
});

test('a client reads a quote and an invoice in the language they were written in, whatever their phone speaks', async ({ page, browser }) => {
  await login(page);
  const company = await api<{ id: string }>(page, 'post', '/companies', { name: `Клієнт ${Date.now()}`, status: 'active' });
  const phone = await (await browser.newContext({ locale: 'en-US', viewport: { width: 375, height: 812 } })).newPage();
  for (const [kind, path, until] of [['quotes', 'q', 'validUntil'], ['invoices', 'i', 'dueDate']] as const) {
    const { id } = await api<{ id: string }>(page, 'post', `/${kind}`, {
      companyId: company.id, issueDate: '2026-12-01', [until]: '2027-01-10', currency: 'UAH', language: 'uk',
      items: [{ description: 'Дизайн і верстка сайту клініки з онлайн-записом', quantity: 1.5, unitPrice: 833000 }],
    });
    await api(page, 'post', `/${kind}/${id}/mark-sent`);
    const { publicToken } = await api<{ publicToken: string }>(page, 'get', `/${kind}/${id}`);
    await phone.goto(`/${path}/${publicToken}`);
    const amount = phone.getByRole('cell', { name: '1 249 500,00 грн' });
    await expect(amount).toBeVisible();
    const box = await amount.boundingBox();
    expect(box!.x + box!.width).toBeLessThanOrEqual(375);
    await expect(phone.getByText('10 січня 2027 р.')).toBeVisible();
    await expect(phone.getByText(/UAH|January/)).toHaveCount(0);
  }
  await phone.context().close();
});
