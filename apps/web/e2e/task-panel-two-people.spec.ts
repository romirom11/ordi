/**
 * Two people have the same task open and change it from pages that have not
 * seen each other's change: what the first one did stays.
 */
import { test, expect, type Browser, type Page } from '@playwright/test';
import { OWNER, api, login } from './utils';

/** A colleague on the project, in a browser of their own. */
async function colleague(page: Page, browser: Browser, projectId: string, name: string): Promise<Page> {
  const email = `panel-${Date.now()}@e2e.local`;
  const roles = await api<{ data: { id: string; key: string }[] }>(page, 'get', '/roles');
  const { inviteUrl } = await api<{ inviteUrl: string }>(page, 'post', '/users/invite', { email, name, roleId: roles.data.find((r) => r.key === 'member')!.id });
  const context = await browser.newContext({ baseURL: new URL(page.url()).origin, locale: 'en-US' });
  const theirs = await context.newPage();
  await api(theirs, 'post', '/auth/accept-invite', { token: new URL(inviteUrl).searchParams.get('token'), name, password: 'password123' });
  await api(theirs, 'post', '/auth/login', { email, password: 'password123' });
  const { data } = await api<{ data: { id: string; email: string }[] }>(page, 'get', '/users');
  await api(page, 'post', `/projects/${projectId}/members`, { userId: data.find((u) => u.email === email)!.id, role: 'member', canWriteTasks: true });
  return theirs;
}

const row = (page: Page, name: string) => page.getByRole('group', { name, exact: true });
/** A person is a checkbox of the menu, a label a button. */
const option = (page: Page, name: string) => page.getByRole('menuitemcheckbox', { name }).or(page.getByRole('menu').getByRole('button', { name: new RegExp(`^${name}`) }));

/** Opens the row's menu, clicks one option and waits for it to be saved. */
async function tick(page: Page, inRow: string, name: string) {
  await row(page, inRow).getByRole('button').click();
  const saved = page.waitForResponse((r) => r.request().method() === 'PATCH' && /\/tasks\/[^/]+$/.test(r.url()));
  await option(page, name).click();
  expect((await saved).status()).toBe(200);
  await page.keyboard.press('Escape');
}

test('a person and a label added on another page stay when this one, still showing the old task, adds its own', async ({ page, browser }) => {
  await login(page);
  const types = await api<{ data: { id: string; requiresClient: boolean }[] }>(page, 'get', '/project-types');
  const key = `P${Date.now().toString(36).slice(-3).toUpperCase().replace(/[^A-Z]/g, 'X')}`;
  const project = await api<{ id: string }>(page, 'post', '/projects', { name: `Panel ${key}`, key, projectTypeId: types.data.find((t) => !t.requiresClient)!.id });
  const taras = `Taras ${key}`;
  const theirs = await colleague(page, browser, project.id, taras);
  const users = await api<{ data: { name: string; email: string }[] }>(page, 'get', '/users');
  const owner = users.data.find((u) => u.email === OWNER.email)!.name;
  const labels = [`Red ${key}`, `Blue ${key}`];
  for (const name of labels) await api(page, 'post', '/labels', { name, color: '#6366f1', scope: 'task' });
  const task = await api<{ id: string }>(page, 'post', '/tasks', { projectId: project.id, title: 'Shared task' });
  const url = `/projects/${project.id}/tasks/${task.id}`;
  const state = async () => {
    const t = await api<{ assignees: { name: string }[]; labels: { name: string }[] }>(page, 'get', `/tasks/${task.id}?include=assignees,labels`);
    return [...t.assignees, ...t.labels].map((x) => x.name).sort();
  };

  // The colleague's page hears of nothing: it stays as it was opened.
  await theirs.route('**/api/v1/stream**', (r) => r.abort());
  for (const p of [page, theirs]) {
    await p.goto(url);
    await expect(row(p, 'Assignees')).toContainText('Unassigned');
  }

  await tick(page, 'Assignees', owner);
  await expect(row(theirs, 'Assignees')).toContainText('Unassigned');
  await tick(theirs, 'Assignees', taras);
  await expect.poll(state).toEqual([owner, taras].sort());

  await theirs.goto(url);
  await expect(row(theirs, 'Labels')).toContainText('Add label');
  await tick(page, 'Labels', labels[0]!);
  await expect(row(theirs, 'Labels')).toContainText('Add label');
  await tick(theirs, 'Labels', labels[1]!);
  await expect.poll(state).toEqual([owner, taras, ...labels].sort());

  // After a reload both pages show all of it; taking one off leaves the other.
  for (const p of [page, theirs]) {
    await p.reload();
    for (const l of labels) await expect(row(p, 'Labels')).toContainText(l);
    await row(p, 'Assignees').getByRole('button').click();
    for (const n of [owner, taras]) await expect(option(p, n)).toHaveAttribute('aria-checked', 'true');
    await p.keyboard.press('Escape');
  }
  await tick(page, 'Assignees', owner);
  await tick(theirs, 'Labels', labels[1]!);
  await expect.poll(state).toEqual([taras, labels[0]!].sort());
  await page.reload();
  await expect(row(page, 'Assignees')).toContainText(taras);
  await expect(row(page, 'Labels')).toContainText(labels[0]!);
  await expect(row(page, 'Labels')).not.toContainText(labels[1]!);

  await theirs.context().close();
  await api(page, 'delete', `/projects/${project.id}`);
});
