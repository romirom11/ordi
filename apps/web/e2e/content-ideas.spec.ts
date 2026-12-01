/**
 * The idea bank and the rubric balance end to end (plan 2026-11-30-001, U5):
 * an idea added in the bank, given a rubric in its panel, made into a
 * publication whose card opens on the plan, and the rubric balance beside
 * the calendar moving with it.
 */
import { test, expect } from '@playwright/test';
import { login, api } from './utils';

const pad = (n: number) => String(n).padStart(2, '0');

/** The 15th of this month at `hour`, in the reader's zone: always inside "this month". */
function midMonth(hour: number): Date {
  const d = new Date();
  return new Date(d.getFullYear(), d.getMonth(), 15, hour, 0);
}
const dayValue = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const timeValue = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;

test('an idea becomes a publication, and the rubric balance moves with it', async ({ page }) => {
  await login(page);
  const stamp = Date.now().toString(36).toUpperCase().replace(/[^A-Z]/g, '').slice(-3).padEnd(3, 'Q');

  // A brand with one X account and two rubrics of 50% each; one Product draft planned this month.
  const types = await api<{ data: { id: string; requiresClient: boolean }[] }>(page, 'get', '/project-types');
  const internal = types.data.find((ty) => !ty.requiresClient)!;
  const project = await api<{ id: string }>(page, 'post', '/projects', { name: `Ideas ${stamp}`, key: `I${stamp}`, projectTypeId: internal.id });
  const networks = await api<{ data: { id: string; kind: string }[] }>(page, 'get', '/content/networks');
  const x = networks.data.find((n) => n.kind === 'x')!;
  const brand = await api<{ id: string }>(page, 'post', '/content/brands', { projectId: project.id, name: `Ideas ${stamp}`, color: '#1f6feb' });
  const account = await api<{ id: string }>(page, 'post', `/content/brands/${brand.id}/accounts`, { networkId: x.id, handle: `@ideas_${stamp.toLowerCase()}` });
  const product = await api<{ id: string }>(page, 'post', `/content/brands/${brand.id}/rubrics`, { name: 'Product', targetShare: 50 });
  await api(page, 'post', `/content/brands/${brand.id}/rubrics`, { name: 'Cases', targetShare: 50 });
  await api(page, 'post', '/content/items', {
    accountId: account.id, rubricId: product.id, topic: 'Release notes', publishAt: midMonth(10).toISOString(), parts: [{ body: 'What shipped.' }],
  });

  // The bank, filtered to the brand: its balance sits beside it, Cases under target.
  await page.goto(`/content/ideas?brand=${brand.id}`);
  const balance = page.getByTestId('rubric-balance');
  await expect(balance).toBeVisible();
  await expect(balance.getByTestId('rubric-balance-total')).toContainText('Publications in the period: 1');
  const cases = balance.getByTestId('rubric-balance-row').filter({ hasText: 'Cases' });
  await expect(cases).toHaveAttribute('data-drifting', 'true');
  await expect(cases.getByTestId('rubric-balance-drift')).toContainText('50 pp under target');
  await expect(balance.getByTestId('rubric-balance-target-sum')).toHaveText('100%');

  // Quick add, to the brand it names, then a rubric from the idea's panel.
  await expect(page.getByTestId('idea-quick-add-brand')).toContainText(`Ideas ${stamp}`);
  await page.getByTestId('idea-quick-add').getByRole('textbox').fill('A customer story');
  await page.keyboard.press('Enter');
  const row = page.getByTestId('idea-row').filter({ hasText: 'A customer story' });
  await expect(row).toBeVisible();
  await expect(row.getByText('No rubric')).toBeVisible();
  await row.getByText('A customer story').click();
  const panel = page.getByRole('dialog', { name: 'A customer story' });
  await panel.getByRole('button', { name: 'Rubric', exact: true }).click();
  await page.getByRole('menuitemradio', { name: 'Cases', exact: true }).click();
  await panel.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Idea saved').first()).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(row.getByText('Cases')).toBeVisible();

  // Make a publication of it: the brand's only account, planned mid-month; its card opens on the plan.
  await row.getByTestId('idea-make').click();
  const make = page.getByTestId('idea-make-dialog');
  const date = make.getByLabel(/^Publish at/);
  await date.fill(dayValue(midMonth(12)));
  await date.press('Enter');
  await make.getByLabel('Time', { exact: true }).fill(timeValue(midMonth(12)));
  await make.getByRole('button', { name: 'Make and open' }).click();
  await expect(page).toHaveURL(/\/content\?item=/);
  const card = page.getByRole('dialog', { name: 'A customer story' });
  await expect(card).toBeVisible();
  await page.keyboard.press('Escape');

  // The idea is taken, and names its publication.
  await page.goto(`/content/ideas?brand=${brand.id}&status=taken`);
  await expect(page.getByTestId('idea-row').filter({ hasText: 'A customer story' }).getByRole('button', { name: /Open publication/ })).toBeVisible();

  // Beside the calendar the balance now counts both, each rubric on its target.
  await page.goto(`/content?brand=${brand.id}`);
  // The balance is a display option of the plan, behind the floating Display button.
  await page.getByRole('button', { name: 'Display', exact: true }).click();
  await page.getByRole('switch', { name: 'Rubric balance' }).click();
  await page.keyboard.press('Escape');
  await expect(page).toHaveURL(/balance=1/);
  const planBalance = page.getByTestId('rubric-balance');
  await expect(planBalance.getByTestId('rubric-balance-total')).toContainText('Publications in the period: 2');
  await expect(planBalance.getByTestId('rubric-balance-total')).toContainText('on target');
  await expect(planBalance.getByTestId('rubric-balance-row').filter({ hasText: 'Cases' })).toHaveAttribute('data-drifting', 'false');
  await expect(planBalance.getByTestId('rubric-balance-row').filter({ hasText: 'Cases' })).toContainText('50%');
});
