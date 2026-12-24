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

test('posts open in the language of the client\'s page, with a way back to it', async ({ page, browser }) => {
  await login(page);
  const company = await api<{ id: string }>(page, 'post', '/companies', { name: `Posts client ${Date.now()}`, status: 'active' });
  const type = (await api<{ data: { id: string; requiresClient: boolean }[] }>(page, 'get', '/project-types')).data.find((ty) => ty.requiresClient)!.id;
  const letter = () => String.fromCharCode(65 + Math.floor(Math.random() * 26));
  const project = await api<{ id: string }>(page, 'post', '/projects', { name: 'Posts', key: `L${letter()}${letter()}${letter()}`, projectTypeId: type, companyId: company.id });
  const brand = await api<{ id: string; accounts: { id: string }[] }>(page, 'post', '/content/brands', { projectId: project.id, name: 'Lumen', accounts: [{ networkId: 'cnet_linkedin', handle: 'Lumen' }] });
  const item = await api<{ id: string; version: number }>(page, 'post', '/content/items', { accountId: brand.accounts[0]!.id, topic: 'One', publishAt: '2031-01-15T12:00:00Z', parts: [{ body: 'We open on Saturday.' }] });
  await api(page, 'post', `/content/items/${item.id}/submit`, { version: item.version });
  const review = await api<{ url: string }>(page, 'post', '/content/review-links', { brandId: brand.id, itemIds: [item.id] });
  const { portalToken } = await api<{ portalToken: string }>(page, 'patch', `/companies/${company.id}/portal`, { enabled: true, language: 'uk', sections: ['content'], projectIds: [project.id] });

  // An English phone, a page set to Ukrainian.
  const visitor = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'en-US' });
  const client = await visitor.newPage();
  await client.goto(`/portal/${portalToken}`);
  await client.getByRole('link', { name: /Lumen: 1 допис/ }).click();
  await expect(client.getByRole('heading', { name: 'Дописи на ваше погодження' })).toBeVisible();
  await expect(client.getByText(/Вийде ср, 15 січ/)).toBeVisible();
  await expect(client.locator('html')).toHaveAttribute('lang', 'uk');
  expect(client.url()).not.toContain(portalToken);
  await client.getByRole('button', { name: 'Погодити' }).click();
  await expect(client.getByText('Ви погодили цей допис')).toBeVisible();
  await client.getByRole('button', { name: 'Назад до вашої сторінки' }).click();
  await expect(client).toHaveURL(new RegExp(`/portal/${portalToken}$`));
  await expect(client.getByText('Зараз від вас нічого не потрібно.', { exact: false })).toBeVisible();

  // A link sent by itself opens as before: in the browser's language, with nowhere to go back to.
  const direct = await visitor.newPage();
  await direct.goto(new URL(review.url).pathname);
  await expect(direct.getByRole('heading', { name: 'Posts for your approval' })).toBeVisible();
  await expect(direct.getByRole('button', { name: 'Back to your page' })).toHaveCount(0);
  // A language chosen in ordi stays above the one in the link, and another word there means nothing.
  await direct.goto(`${new URL(review.url).pathname}?lang=xx`);
  await expect(direct.getByRole('heading', { name: 'Posts for your approval' })).toBeVisible();
  await direct.evaluate(() => localStorage.setItem('ordi:locale', 'en'));
  await direct.goto(`${new URL(review.url).pathname}?lang=uk`);
  await expect(direct.getByRole('heading', { name: 'Posts for your approval' })).toBeVisible();
  await visitor.close();
});
