import fs from 'fs';

import { expect, test } from '@playwright/test';

import { NavPage } from './pages/nav-page';
import {
  closeWindow, createSnapshotError, isCI, openWindow, resetData, seedSnapshot, settingsFile, snapshotCard,
} from './utils/SpecUtils';
import { createDefaultSettings, startRancherDesktop, teardown, tool } from './utils/TestUtils';

import type { ElectronApplication, Locator, Page } from '@playwright/test';

/**
 * Replaces the manual QASE cases RD-47, RD-48, RD-70 and RD-186.  The mock
 * backend can't create a snapshot, so the tests for RD-186 use prepared ones.  For
 * a new snapshot, they check only the dialog.
 */

const htmlName = '</body><img src="invalid:url" onerror="alert(0)">';
const quotesName = '""';
// The dialog for creating a snapshot truncates names longer than 32 characters,
// which would cut the onerror handler off htmlName.
const shortHtmlName = '<img src=x onerror=alert(0)>';

let electronApp: ElectronApplication;
let page: Page;
let navPage: NavPage;
const alerts: string[] = [];

test.skip(!isCI, 'These tests delete all Rancher Desktop data, so they only run in CI.');

test.beforeAll(async({ colorScheme }, testInfo) => {
  await resetData();
  seedSnapshot('00000000-0000-4000-8000-000000000001', htmlName, htmlName);
  seedSnapshot('00000000-0000-4000-8000-000000000002', quotesName, quotesName);
  createDefaultSettings({ diagnostics: { connectivity: { interval: 1_000 } } });
  electronApp = await startRancherDesktop(testInfo);
  electronApp.context().on('dialog', async(dialog) => {
    alerts.push(`${ dialog.type() } in ${ dialog.page()?.url() }: ${ dialog.message() }`);
    await dialog.dismiss();
  });
  page = await electronApp.firstWindow();
  navPage = new NavPage(page);
  await navPage.progressBecomesReady();
});

test.afterEach(() => expect(alerts).toEqual([]));

test.afterAll(({ colorScheme }, testInfo) => teardown(electronApp, testInfo));

test.describe('Network status', () => {
  async function setProxy(config: { mode?: 'system', proxyRules?: string }) {
    await electronApp.evaluate(async({ session }, config) => {
      await session.defaultSession.setProxy(config);
      await session.defaultSession.closeAllConnections();
    }, config);
  }

  async function expectStatus(status: 'online' | 'offline') {
    await expect.poll(async() => {
      const { checks } = JSON.parse(await tool('rdctl', 'api', '/v1/diagnostic_checks?id=CONNECTED_TO_INTERNET'));

      return checks[0]?.passed;
    }, { timeout: 60_000 }).toBe(status === 'online');
    await expect(page.locator('.networkStatusInfo .item-value')).toHaveText(status, { timeout: 60_000 });
  }

  // https://app.qase.io/case/RD-47
  // https://app.qase.io/case/RD-48
  test('the status bar shows whether the internet is reachable', async() => {
    await expectStatus('online');
    // The dead proxy makes Rancher Desktop's own connectivity check fail.  The
    // host stays connected, so the browser's offline event never fires.
    await setProxy({ proxyRules: '127.0.0.1:1' });
    await expectStatus('offline');
    await setProxy({ mode: 'system' });
    await expectStatus('online');
  });
});

test.describe('Preferences help', () => {
  const platformPages = {
    darwin: [
      ['Virtual Machine', 'hardware', 'virtual-machine/hardware'],
      ['Virtual Machine', 'volumes', 'virtual-machine/volumes'],
      ['Virtual Machine', 'emulation', 'virtual-machine/emulation'],
    ],
    linux: [
      ['Virtual Machine', 'hardware', 'virtual-machine/hardware'],
      ['Virtual Machine', 'volumes', 'virtual-machine/volumes'],
    ],
    win32: [
      ['WSL', 'integrations', 'wsl/integrations'],
      ['WSL', 'proxy', 'wsl/proxy'],
    ],
  }[process.platform as 'darwin' | 'linux' | 'win32'];
  const helpPages = [
    ['Application', 'general', 'application/general'],
    ['Application', 'behavior', 'application/behavior'],
    ...process.platform === 'win32' ? [] : [['Application', 'environment', 'application/environment']],
    ...platformPages,
    ['Container Engine', 'general', 'container-engine/general'],
    ['Container Engine', 'allowed-images', 'container-engine/allowed-images'],
    ['Kubernetes', '', 'kubernetes'],
  ];

  // https://app.qase.io/case/RD-70
  test('the help button opens the documentation of the current tab', async() => {
    const getOpenedUrls = () => electronApp.evaluate(() => (globalThis as any).openedUrls);
    const expectedUrls: unknown[] = [];

    await electronApp.evaluate(({ shell }) => {
      const urls: string[] = (globalThis as any).openedUrls = [];

      shell.openExternal = (url) => {
        urls.push(url);

        return Promise.resolve();
      };
    });

    const preferences = await openWindow(electronApp, 'preferences', navPage.preferencesButton);
    const helpButton = preferences.locator('.help-button .icon-question-mark');

    for (const [navItem, tab, docsPage] of helpPages) {
      const nav = preferences.locator('.preferences-nav-item').filter({ hasText: navItem });

      await nav.click();
      await expect(nav).toHaveClass(/\bactive\b/);
      if (tab) {
        await preferences.getByTestId(`btn-${ tab }`).click();
      }
      // The help button uses the main process's copy of the current tab, which
      // the window updates some time after the tab changes.
      await expect.poll(async() => {
        const { current, currentTabs } = JSON.parse(await tool('rdctl', 'api', '/v1/transient_settings')).preferences.navItem;

        return [current, currentTabs[current] ?? ''];
      }).toEqual([navItem, tab]);

      await expect(helpButton).toBeVisible();
      await helpButton.click();
      // The build adds the version of the documentation, such as 1.24 or next.
      expectedUrls.push(expect.stringMatching(
        new RegExp(`^https://docs\\.rancherdesktop\\.io/[^/]+/ui/preferences/${ docsPage }$`)));
      await expect.poll(getOpenedUrls).toEqual(expectedUrls);
    }
    await closeWindow(preferences, 'Cancel');
  });
});

test.describe('HTML in snapshot names', () => {
  const deletedBanner = () => page.locator('.snapshots .event');

  async function expectNoInjectedImage(window: Page) {
    await expect(window.locator('img[src="invalid:url"], img[src="x"]')).toHaveCount(0);
  }

  /** Check that a card or a dialog shows the HTML name and description as text. */
  async function expectLiteralHtml(snapshot: Locator) {
    await expect(snapshot.getByRole('heading')).toHaveText(htmlName);
    await expect(snapshot.locator('.description')).toHaveText(htmlName);
    await expectNoInjectedImage(snapshot.page());
  }

  /** Try to create a snapshot, and check that the dialog shows its name as text. */
  async function expectNameInCreateDialog(name: string) {
    const { createSnapshotButton, createSnapshotNameInput } = await navPage.navigateTo('Snapshots');

    await createSnapshotButton.click();
    await createSnapshotNameInput.fill(name);
    // Creating a snapshot fails without the settings file.  The dialog then stays
    // open, so the test has time to check it.
    fs.rmSync(settingsFile, { force: true });

    const dialog = await openWindow(electronApp, 'SnapshotsDialog', page.locator('button.create'));

    await expect(dialog.locator('.banner.error')).toContainText(createSnapshotError, { timeout: 60_000 });
    await expect(dialog.locator('.message b')).toHaveText(name);
    await expectNoInjectedImage(dialog);
    await closeWindow(dialog, 'Close');
    await navPage.progressBecomesReady();
  }

  // https://app.qase.io/case/RD-186
  test('the page and its dialogs show HTML as text', async() => {
    const card = snapshotCard(page, htmlName);

    await navPage.navigateTo('Snapshots');
    await expectLiteralHtml(card);

    const restoreDialog = await openWindow(electronApp, 'SnapshotsDialog', card.getByRole('button', { name: 'Restore' }));

    await expectLiteralHtml(restoreDialog.locator('.snapshot'));
    await closeWindow(restoreDialog, 'Cancel');

    const deleteDialog = await openWindow(electronApp, 'SnapshotsDialog', card.getByRole('button', { name: 'Delete' }));

    await expectLiteralHtml(deleteDialog.locator('.snapshot'));
    await closeWindow(deleteDialog, 'Delete');
    await expect(deletedBanner()).toContainText(`Deleted ${ htmlName }`);
    await expectNoInjectedImage(page);
    await expect(card).toHaveCount(0);
  });

  // https://app.qase.io/case/RD-186
  test('the page and the dialog for creating a snapshot show a name made of quotes', async() => {
    const card = snapshotCard(page, quotesName);

    await navPage.navigateTo('Snapshots');
    await expect(card.getByRole('heading')).toHaveText(quotesName);
    await closeWindow(await openWindow(electronApp, 'SnapshotsDialog', card.getByRole('button', { name: 'Delete' })), 'Delete');
    await expect(deletedBanner()).toContainText(`Deleted ${ quotesName }`);
    await expect(card).toHaveCount(0);
    await expectNameInCreateDialog(quotesName);
  });

  // https://app.qase.io/case/RD-186
  test('the dialog for creating a snapshot does not run HTML in the name',
    () => expectNameInCreateDialog(shortHtmlName));
});
