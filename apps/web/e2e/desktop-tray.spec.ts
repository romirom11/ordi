/**
 * The desktop tray menu, seen from the web layer: what it reports to the shell
 * and how it acts on the commands the shell sends back. The native half is
 * apps/desktop/src-tauri/src/tray.rs.
 */
import { expect, test, type Page } from '@playwright/test';
import { api, login } from './utils';

interface Tray { locale: string; signedIn: boolean; assistant?: boolean; inbox?: number; timerStartedAt?: number | null }

/** Stands in for the shell: keeps what was reported and can send a command. */
async function asDesktop(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as any;
    w.trayStates = [];
    w.menuListeners = [];
    localStorage.setItem('ordi:apiUrl', location.origin);
    w.__TAURI__ = {
      core: {
        invoke: async (cmd: string, args: any) => {
          if (cmd === 'set_tray_state') w.trayStates.push(args.state);
          if (cmd === 'close_behaviour') return { quitOnClose: false, canStay: true };
          if (cmd === 'set_quit_on_close') w.quitOnClose = args.quit;
          if (cmd === 'hide_window' || cmd === 'quit_on_close_now') w.firstClose = cmd;
          return null;
        },
      },
      event: {
        listen: async (name: string, cb: (e: { payload: unknown }) => void) => {
          if (name !== 'ordi://menu') return () => {};
          w.menuListeners.push(cb);
          return () => { w.menuListeners = w.menuListeners.filter((l: unknown) => l !== cb); };
        },
      },
    };
  });
}

const tray = (page: Page) => page.evaluate(() => (window as any).trayStates.at(-1) as Tray);
const command = (page: Page, name: string) =>
  page.evaluate((payload) => (window as any).menuListeners.forEach((l: any) => l({ payload })), name);

test('nobody signed in: the tray is told the language and nothing else', async ({ page }) => {
  await asDesktop(page);
  await page.goto('/login');
  await expect(page.locator('input[type=email]')).toBeVisible();
  expect(await tray(page)).toEqual({ locale: 'en', signedIn: false });
});

test('tray commands open their pages and stop the running timer', async ({ page }) => {
  await login(page);
  const projects = await api<{ data: { id: string }[] }>(page, 'get', '/projects');
  const task = await api<{ id: string }>(page, 'post', '/tasks', { projectId: projects.data[0]!.id, title: `Timed from the tray ${Date.now()}` });
  await api(page, 'post', '/time/timer/start', { taskId: task.id });
  await asDesktop(page);
  await page.goto('/');

  await expect.poll(async () => (await tray(page)).timerStartedAt).toBeGreaterThan(Date.now() - 60_000);
  expect((await tray(page)).signedIn).toBe(true);

  await command(page, 'inbox');
  await expect(page).toHaveURL(/\/inbox$/);
  await command(page, 'my-tasks');
  await expect(page).toHaveURL(/\/my-tasks$/);
  await command(page, 'preferences');
  await expect(page).toHaveURL(/\/profile$/);

  await command(page, 'stop-timer');
  await expect.poll(async () => (await tray(page)).timerStartedAt).toBeNull();
  expect(await api(page, 'get', '/time/timer')).toBeNull();

  await command(page, 'new-task');
  await expect(page.getByRole('dialog')).toBeVisible();
});

test('Preferences can make closing the window quit the app, in the desktop app only', async ({ page }) => {
  await login(page);
  await page.goto('/profile');
  await expect(page.getByText('Preferences', { exact: true })).toBeVisible();
  const quit = page.getByRole('switch', { name: 'Quit ordi when I close the window' });
  await expect(quit).toHaveCount(0);

  await asDesktop(page);
  await page.goto('/profile');
  await expect(quit).not.toBeChecked();
  await quit.click();
  await expect(quit).toBeChecked();
  expect(await page.evaluate(() => (window as any).quitOnClose)).toBe(true);
});

test('the first close says that ordi stays in the tray and how to quit', async ({ page }) => {
  await login(page);
  await asDesktop(page);
  await page.goto('/');
  await expect.poll(() => page.evaluate(() => (window as any).menuListeners.length)).toBeGreaterThan(0);
  const answered = () => page.evaluate(() => (window as any).firstClose);

  await command(page, 'first-close');
  const dialog = page.getByRole('dialog', { name: /^ordi stays in the (tray|menu bar)$/ });
  await expect(dialog.getByText(/Quit ordi/)).toBeVisible();
  // Closing the window again hides it: the message is over, without an answer.
  await command(page, 'window-hidden');
  await expect(dialog).toHaveCount(0);
  expect(await answered()).toBeUndefined();

  // Enter keeps ordi running. It must never quit by accident.
  await command(page, 'first-close');
  await expect(dialog.locator('[data-dialog-close]')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(dialog).toHaveCount(0);
  expect(await answered()).toBe('hide_window');

  await command(page, 'first-close');
  await dialog.getByRole('button', { name: 'Got it' }).click();
  await expect(dialog).toHaveCount(0);

  await command(page, 'first-close');
  await dialog.getByRole('button', { name: 'Quit when I close the window' }).click();
  expect(await answered()).toBe('quit_on_close_now');
});
