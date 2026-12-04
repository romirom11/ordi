/**
 * What changed is read before an update. The desktop app used to restart the
 * moment its "Update" row was clicked; now it lists the changes and asks. A
 * release newer than the server is offered to people who manage settings,
 * with its changes and the command that installs it.
 */
import { test, expect, type Page } from '@playwright/test';
import { login } from './utils';

const CHANGELOG = `# Changelog

## [99.1.0](https://github.com/romirom11/ordi/compare/v99.0.0...v99.1.0) (2099-02-01)

### Features

* Newest change ([#2](https://github.com/romirom11/ordi/issues/2))

## [99.0.0](https://github.com/romirom11/ordi/compare/v1.0.0...v99.0.0) (2099-01-01)

### ⚠ BREAKING CHANGES

* Set a variable first

## [1.0.0](https://github.com/romirom11/ordi/compare/v0.9.0...v1.0.0) (2020-01-01)

### Features

* A change this version already has
`;

async function notes(page: Page, ok = true) {
  await page.route('https://raw.githubusercontent.com/romirom11/ordi/v99.1.0/CHANGELOG.md', (r) =>
    ok ? r.fulfill({ body: CHANGELOG, headers: { 'access-control-allow-origin': '*' } }) : r.abort());
}

async function serverUpdate(page: Page, latest: string | null) {
  await page.route('**/api/v1/settings/server-update', (r) => r.fulfill({
    json: { current: '1.0.0', latest, releaseUrl: latest && `https://github.com/romirom11/ordi/releases/tag/v${latest}` },
  }));
}

test('the desktop app shows what changed and asks before it restarts', async ({ page }) => {
  await login(page);
  await notes(page);
  await serverUpdate(page, null);
  await page.addInitScript(() => {
    const w = window as any;
    w.installs = 0;
    localStorage.setItem('ordi:apiUrl', location.origin);
    w.__TAURI__ = {
      core: {
        invoke: async (cmd: string) => {
          if (cmd === 'update_status') return '99.1.0';
          if (cmd === 'install_update') { w.installs += 1; throw new Error('no installer here'); }
          return null;
        },
      },
      event: { listen: async () => () => {} },
    };
  });
  await page.reload();

  await page.getByRole('button', { name: 'Update to v99.1.0' }).click();
  const dialog = page.getByRole('dialog', { name: 'Update the app to v99.1.0' });
  await expect(dialog.getByText('Newest change')).toBeVisible();
  await expect(dialog.getByText('Set a variable first')).toBeVisible();
  await expect(dialog.getByText('A change this version already has')).toHaveCount(0);

  await dialog.getByRole('button', { name: 'Later' }).click();
  await expect(dialog).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).installs)).toBe(0);

  await page.getByRole('button', { name: 'Update to v99.1.0' }).click();
  await dialog.getByRole('button', { name: 'Restart and update' }).click();
  await expect(dialog.getByRole('alert')).toHaveText('Could not update. Try again.');
  expect(await page.evaluate(() => (window as any).installs)).toBe(1);
});

test('a newer release is offered with its changes and the update command', async ({ page }) => {
  await login(page);
  await notes(page);
  await serverUpdate(page, '99.1.0');
  await page.reload();

  const row = page.getByRole('button', { name: 'Server update', exact: true });
  await row.click();
  const dialog = page.getByRole('dialog', { name: 'ordi v99.1.0 is available' });
  await expect(dialog.getByText('Newest change')).toBeVisible();
  await expect(dialog.getByText('Read "Before you upgrade" first: v99.0.0')).toBeVisible();
  await expect(dialog.getByText('docker compose pull && docker compose up -d', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');

  // Dismissed in the sidebar, it stays reachable from Settings.
  await row.hover();
  await row.locator('..').getByRole('button', { name: 'Dismiss', exact: true }).click();
  await expect(row).toHaveCount(0);
  await page.goto('/settings/workspace');
  await page.getByRole('button', { name: 'v99.1.0 is available' }).click();
  await expect(dialog).toBeVisible();
});

test('without the notes the update is still offered', async ({ page }) => {
  await login(page);
  await notes(page, false);
  await serverUpdate(page, '99.1.0');
  await page.reload();
  await page.getByRole('button', { name: 'Server update', exact: true }).click();
  await expect(page.getByText('Could not load the list of changes.')).toBeVisible();
  await expect(page.getByText('docker compose pull && docker compose up -d', { exact: true })).toBeVisible();
});
