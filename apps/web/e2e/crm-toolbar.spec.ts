/**
 * CRM's one-line toolbar: the tabs lead, the open tab's own search and actions
 * trail on the same line, and the filters sit behind the floating Filter
 * button with the active ones as chips – the layout the Tasks list and
 * Content use. Guards against the second full-width filter row coming back,
 * and against the line overflowing at a narrow width.
 */
import { test, expect, type Page } from '@playwright/test';
import { api, login } from './utils';

const WIDE = { width: 1440, height: 900 };
const NARROW = { width: 900, height: 900 };
const TABLET = { width: 640, height: 900 };
const PHONE = { width: 420, height: 900 };

/**
 * No horizontal overflow: not of the page, and not of the tab line either,
 * whose controls must wrap under the tabs rather than run past its edge.
 */
async function expectNoOverflow(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  // Polled: right after a resize the strip re-measures before it settles.
  const slot = page.getByTestId('tab-toolbar-slot');
  await expect.poll(() => slot.evaluate((el) => {
    const bar = el.parentElement!.getBoundingClientRect();
    const right = Math.max(bar.left, ...[...el.querySelectorAll('*')].map((c) => c.getBoundingClientRect().right));
    return right <= bar.right + 0.5 && el.scrollWidth <= el.clientWidth;
  }), { message: 'the tab line\'s controls stay inside it' }).toBe(true);
}

/** The vertical centre of an element, to tell whether two controls share a line. */
async function midY(page: Page, locator: ReturnType<Page['locator']>) {
  const box = await locator.boundingBox();
  expect(box).not.toBeNull();
  return box!.y + box!.height / 2;
}

interface Records { stamp: string; me: { user: { id: string; name: string } }; projectCount: number }
let records: Records | undefined;

/** Signed in, with the companies, leads and deal every test here looks at: made once. */
async function start(page: Page): Promise<Records> {
  await login(page);
  if (records) return records;
  const me = await api<{ user: { id: string; name: string } }>(page, 'get', '/me');
  const stamp = Date.now().toString(36);
  const acme = await api<{ id: string }>(page, 'post', '/companies', { name: `Acme ${stamp}`, status: 'active' });
  const globex = await api<{ id: string }>(page, 'post', '/companies', { name: `Globex ${stamp}`, status: 'lead' });
  await api(page, 'post', '/leads', { companyId: acme.id, title: `Engaged lead ${stamp}`, status: 'engaged', ownerId: me.user.id });
  await api(page, 'post', '/leads', { companyId: acme.id, title: `New lead ${stamp}`, status: 'new' });
  await api(page, 'post', '/leads', { companyId: globex.id, title: `Waiting lead ${stamp}`, status: 'waiting_reply', ownerId: me.user.id });
  // A deal linked to a project, so the pipeline offers its project filter.
  const stages = await api<{ id: string }[] | { data: { id: string }[] }>(page, 'get', '/deal-stages');
  const stageList = Array.isArray(stages) ? stages : stages.data;
  const projects = await api<{ data: { id: string }[] }>(page, 'get', '/projects');
  await api(page, 'post', '/deals', {
    companyId: acme.id, title: `Retainer ${stamp}`, stageId: stageList[0]!.id, projectId: projects.data[0]?.id ?? null, amount: 4000,
  });
  records = { stamp, me, projectCount: projects.data.length };
  return records;
}

test('CRM tabs and their search, filters and actions share one compact line', async ({ page }, info) => {
  const { stamp, me } = await start(page);
  await page.setViewportSize(WIDE);
  await page.goto('/crm/leads');
  // The CRM's own tabs, not the app's strip of open tabs above them.
  const tabs = page.getByRole('tablist').filter({ hasText: 'Pipeline' });
  const search = page.getByRole('searchbox', { name: 'Search leads…' });
  const exportButton = page.getByRole('button', { name: 'Export leads to CSV – the current filters apply' });
  await expect(page.getByText(`Engaged lead ${stamp}`)).toBeVisible();
  await expect(search).toBeVisible();
  await expect(exportButton).toBeVisible();
  // One line: the search and Export sit beside the tabs, not on a row of their own.
  expect(Math.abs(await midY(page, search) - await midY(page, tabs))).toBeLessThan(6);
  expect(Math.abs(await midY(page, exportButton) - await midY(page, tabs))).toBeLessThan(6);
  // The old filter selects are gone from the page; no filter means no chips row.
  await expect(page.getByText('All statuses', { exact: true })).toHaveCount(0);
  await expect(page.getByTestId('filter-chips')).toHaveCount(0);
  // Keyboard order: from the tabs, Tab reaches the toolbar's search next.
  await tabs.getByRole('tab', { name: /Leads/ }).focus();
  await page.keyboard.press('Tab');
  await expect(search).toBeFocused();
  // Hit targets of the icon-only controls are at least 28px.
  for (const target of [exportButton, page.getByRole('button', { name: 'Filter', exact: true })]) {
    const box = await target.boundingBox();
    expect(box!.width).toBeGreaterThanOrEqual(27.5);
    expect(box!.height).toBeGreaterThanOrEqual(27.5);
  }
  await page.screenshot({ path: info.outputPath('leads-1440.png'), animations: 'disabled' });

  // Search narrows the rows; Esc clears it.
  await search.fill('Waiting');
  await expect(page.getByText(`Waiting lead ${stamp}`)).toBeVisible();
  await expect(page.getByText(`Engaged lead ${stamp}`)).toHaveCount(0);
  await search.press('Escape');
  await expect(search).toHaveValue('');
  await expect(page.getByText(`Engaged lead ${stamp}`)).toBeVisible();

  // Filters: through the floating Filter button, shown as chips once set.
  const filterButton = page.getByRole('button', { name: 'Filter', exact: true });
  await filterButton.click();
  const panel = page.getByRole('menu');
  await panel.getByRole('button', { name: /^Status/ }).click();
  await panel.getByRole('button', { name: 'Engaged', exact: true }).click();
  // Stepped into the longer status list, the panel opened upwards still ends above the button.
  const panelBox = (await panel.boundingBox())!;
  const fabBox = (await filterButton.boundingBox())!;
  expect(panelBox.y + panelBox.height).toBeLessThanOrEqual(fabBox.y);
  // Back to the filter kinds (the panel's chevron).
  await panel.getByRole('button', { name: 'Close', exact: true }).click();
  await panel.getByRole('button', { name: /^Owner/ }).click();
  await panel.getByRole('button', { name: me.user.name }).click();
  await panel.getByRole('button', { name: 'Close', exact: true }).click();
  await page.screenshot({ path: info.outputPath('leads-filter-open-1440.png'), animations: 'disabled' });
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(filterButton).toBeFocused();
  const chips = page.getByTestId('filter-chips');
  await expect(chips.getByText('Engaged', { exact: true })).toBeVisible();
  await expect(chips.getByText(me.user.name, { exact: true })).toBeVisible();
  await expect(page.getByText(`Engaged lead ${stamp}`)).toBeVisible();
  await expect(page.getByText(`Waiting lead ${stamp}`)).toHaveCount(0);
  await expect(page.getByText(`New lead ${stamp}`)).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('leads-chips-1440.png'), animations: 'disabled' });

  // The filters persist like before: a reload keeps them.
  await page.reload();
  await expect(page.getByTestId('filter-chips').getByText('Engaged', { exact: true })).toBeVisible();
  await page.setViewportSize(NARROW);
  await expectNoOverflow(page);
  await page.screenshot({ path: info.outputPath('leads-chips-900.png'), animations: 'disabled' });
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await expect(page.getByTestId('filter-chips')).toHaveCount(0);
  await expect(page.getByText(`New lead ${stamp}`)).toBeVisible();
});

// Every CRM tab at each width: one line of tabs and controls where they fit,
// the controls on a row of their own under the tabs where they do not, never overflowing.
for (const size of [WIDE, NARROW, TABLET, PHONE]) {
  test(`every CRM tab fits a window ${size.width} px wide`, async ({ page }, info) => {
    const { stamp } = await start(page);
    await page.setViewportSize(size);
    for (const tab of ['work', 'leads', 'deals', 'companies', 'playbooks', 'analytics']) {
      await page.goto(`/crm/${tab}`);
      await expect(page.getByRole('tablist').filter({ hasText: 'Pipeline' }).getByRole('tab', { selected: true })).toBeVisible();
      if (tab === 'work') {
        const team = page.getByRole('button', { name: 'Team', exact: true });
        await expect(team).toBeVisible();
        expect((await team.boundingBox())!.height).toBeGreaterThanOrEqual(27.5);
      }
      if (tab === 'companies') await expect(page.getByRole('searchbox', { name: 'Search companies…' })).toBeVisible();
      if (tab === 'deals') await expect(page.getByText(`Retainer ${stamp}`)).toBeVisible();
      await expectNoOverflow(page);
      const strip = page.locator('.tab-strip');
      if (size === WIDE) await expect(strip).not.toHaveAttribute('data-stacked');
      if (size === PHONE && ['work', 'leads', 'companies'].includes(tab)) {
        // Stacked: the controls sit below the tabs, starting at the same left edge.
        await expect(strip).toHaveAttribute('data-stacked', 'true');
        const tabsBox = (await page.getByRole('tablist').filter({ hasText: 'Pipeline' }).boundingBox())!;
        const toolsBox = (await page.getByTestId('tab-toolbar-slot').boundingBox())!;
        expect(toolsBox.y).toBeGreaterThanOrEqual(tabsBox.y + tabsBox.height - 1);
      }
      await page.screenshot({ path: info.outputPath(`${tab}-${size.width}.png`), animations: 'disabled' });
    }
  });
}

test('the pipeline filters by project', async ({ page }) => {
  const { stamp, projectCount } = await start(page);
  // Pipeline: the project filter, offered once a deal is linked to a project.
  expect(projectCount, 'the seed has a project to link the deal to').toBeGreaterThan(0);
  await page.setViewportSize(PHONE);
  await page.goto('/crm/deals');
  await expect(page.getByText(`Retainer ${stamp}`)).toBeVisible();
  await page.getByRole('button', { name: 'Filter', exact: true }).click();
  await page.getByRole('menu').getByRole('button', { name: /^Project/ }).click();
  await page.getByRole('menu').getByRole('button', { name: 'No project', exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('filter-chips').getByText('No project', { exact: true })).toBeVisible();
  await expect(page.getByText(`Retainer ${stamp}`)).toHaveCount(0);
  await page.getByRole('button', { name: 'No project ×' }).click();
  await expect(page.getByText(`Retainer ${stamp}`)).toBeVisible();
});

test('companies filter by status', async ({ page }) => {
  const { stamp } = await start(page);
  // Companies: the status filter moved behind the Filter button, as a chip once set (a company in status "lead" reads Prospect).
  await page.setViewportSize(WIDE);
  await page.goto('/crm/companies');
  await page.getByRole('button', { name: 'Filter', exact: true }).click();
  await page.getByRole('menu').getByRole('button', { name: /^Status/ }).click();
  await page.getByRole('menu').getByRole('button', { name: 'Prospect', exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('filter-chips').getByText('Prospect', { exact: true })).toBeVisible();
  await expect(page.getByText(`Globex ${stamp}`)).toBeVisible();
  await expect(page.getByText(`Acme ${stamp}`)).toHaveCount(0);
  await page.getByRole('button', { name: 'Prospect ×' }).click();
  await expect(page.getByText(`Acme ${stamp}`)).toBeVisible();
});
